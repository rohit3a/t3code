import { extractFile } from "@electron/asar";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  command,
  failure,
  fetchJson,
  formatJson,
  run,
  start,
  waitFor,
  writeJson,
} from "../r3-update/io.ts";
import { readRuntime, serverHealth } from "../r3-update/server.ts";
import { writeVerifiedManifest } from "./artifacts.ts";
import type { R3ReleasePlan } from "./model.ts";
import {
  R3_WINDOWS_BACKEND_PORT,
  R3_WINDOWS_NSIS_GUID,
  R3_WINDOWS_PACKAGE_NAME,
  R3_WINDOWS_PRODUCT_NAME,
  T3_WINDOWS_NSIS_GUID,
} from "./windowsIdentity.ts";

/** electron-builder's own config dumps; neither ships, and neither is an updater feed. */
const BUILDER_DEBUG_FILES = new Set(["builder-debug.yml", "builder-effective-config.yaml"]);

/** Why `entries` of a Windows build output cannot be the sealed set, or undefined. */
export function windowsOutputProblem(entries: ReadonlyArray<string>, plan: R3ReleasePlan) {
  if (!entries.includes(plan.windowsInstaller)) return `${plan.windowsInstaller} is missing`;
  const feed = entries.find((name) => /\.ya?ml$/i.test(name) && !BUILDER_DEBUG_FILES.has(name));
  if (feed) return `${feed} is an updater feed, and the Windows preview ships none`;
  const blockmap = entries.find((name) => name.endsWith(".blockmap"));
  if (blockmap)
    return `${blockmap} is differential-update data, and the Windows preview ships none`;
  const other = entries.find((name) => /\.exe$/i.test(name) && name !== plan.windowsInstaller);
  if (other) return `${other} is not the planned installer`;
  return undefined;
}

const Install = Schema.Struct({
  installLocation: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  displayVersion: Schema.NullOr(Schema.String),
  uninstallString: Schema.NullOr(Schema.String),
  exe: Schema.NullOr(Schema.String),
  sha256: Schema.NullOr(Schema.String),
  productName: Schema.NullOr(Schema.String),
  shortcuts: Schema.String,
});
type Install = typeof Install.Type;
const Facts = Schema.Struct({
  r3: Install,
  t3: Install,
  t3codeScheme: Schema.Boolean,
  r3codeScheme: Schema.Boolean,
  userPath: Schema.String,
});
type Facts = typeof Facts.Type;
const decodeFacts = Schema.decodeEffect(Schema.fromJsonString(Facts));
const PackagedApp = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  t3codeCommitHash: Schema.String,
  t3codeAppFlavor: Schema.optional(Schema.String),
});
const decodePackagedApp = Schema.decodeEffect(Schema.fromJsonString(PackagedApp));
const ProcessInfo = Schema.Struct({
  ProcessId: Schema.Int,
  ParentProcessId: Schema.Int,
  ExecutablePath: Schema.NullOr(Schema.String),
});
const decodeProcessInfo = Schema.decodeEffect(Schema.fromJsonString(ProcessInfo));
const NativeProbe = Schema.Struct({
  pty: Schema.Struct({ exitCode: Schema.NullOr(Schema.Int), sawMarker: Schema.Boolean }),
  monitor: Schema.Struct({
    arch: Schema.NullOr(Schema.String),
    sampledSelf: Schema.Boolean,
    exitCode: Schema.NullOr(Schema.Int),
  }),
});
const decodeNativeProbe = Schema.decodeEffect(Schema.fromJsonString(NativeProbe));

/**
 * Run by the installed R3 Code.exe as Node: opens a ConPTY through the server's own node-pty, and
 * has the resource monitor sample this process, as upstream's Windows verify job does.
 */
const NATIVE_PROBE = `
const path = require("node:path");
const { spawn } = require("node:child_process");
const [serverAsar, monitorPath] = process.argv.slice(2);
const fail = (reason) => { console.error(reason); process.exit(1); };
setTimeout(() => fail("native probe timed out"), 60000).unref();
const ptyProbe = () => new Promise((resolve) => {
  const pty = require(path.join(serverAsar, "node_modules", "node-pty"));
  const term = pty.spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", "echo r3-pty-ok"], { cols: 80, rows: 24 });
  let output = "";
  term.onData((data) => { output += data; });
  // ConPTY can deliver the last output just after the exit event.
  term.onExit(({ exitCode }) => setTimeout(() => resolve({ exitCode, sawMarker: output.includes("r3-pty-ok") }), 1000));
});
const monitorProbe = () => new Promise((resolve, reject) => {
  const monitor = spawn(monitorPath, { stdio: ["pipe", "pipe", "inherit"] });
  monitor.stdout.setEncoding("utf8");
  let output = "";
  let hello;
  monitor.on("error", reject);
  monitor.stdout.on("data", (chunk) => {
    output += chunk;
    if (hello !== undefined || !output.includes("\\n")) return;
    hello = JSON.parse(output.slice(0, output.indexOf("\\n")));
    const send = (message) => monitor.stdin.write(JSON.stringify({ version: hello.version, ...message }) + "\\n");
    send({ type: "configure", rootPid: process.pid, sampleIntervalMs: 1000 });
    send({ type: "sampleNow", requestId: "r3-smoke" });
    monitor.stdin.end();
  });
  monitor.on("close", (exitCode) => {
    const sample = output.split("\\n").filter((line) => line.trim()).map((line) => JSON.parse(line))
      .find((message) => message.requestId === "r3-smoke");
    resolve({
      arch: hello && hello.type === "hello" ? hello.arch : null,
      sampledSelf: Boolean(sample && sample.type === "snapshot" && sample.processes.some((entry) => entry.pid === process.pid)),
      exitCode,
    });
  });
});
Promise.all([ptyProbe(), monitorProbe()]).then(
  ([pty, monitor]) => { console.log(JSON.stringify({ pty, monitor })); process.exit(0); },
  (error) => fail(String(error && error.stack || error)),
);
`;

/** Inputs arrive as environment variables, so no path is ever quoted into the script. */
const FACTS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$programs = [Environment]::GetFolderPath('Programs')
function Read-Install([string]$guid) {
  $location = (Get-ItemProperty -LiteralPath "HKCU:\\Software\\$guid" -ErrorAction SilentlyContinue).InstallLocation
  $entry = Get-ItemProperty -LiteralPath "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\$guid" -ErrorAction SilentlyContinue
  $exe = $null; $sha256 = $null; $productName = $null; $shortcuts = @()
  if ($location -and (Test-Path -LiteralPath $location)) {
    $main = Get-ChildItem -LiteralPath $location -Filter '*.exe' -File | Where-Object { $_.Name -notlike 'Uninstall *' } | Select-Object -First 1
    if ($main) {
      $exe = $main.FullName
      $sha256 = (Get-FileHash -LiteralPath $main.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
      $productName = $main.VersionInfo.ProductName
    }
    foreach ($link in Get-ChildItem -LiteralPath $programs -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue) {
      $target = $shell.CreateShortcut($link.FullName).TargetPath
      if ($target -and $target.StartsWith($location, [StringComparison]::OrdinalIgnoreCase)) { $shortcuts += $link.Name }
    }
  }
  [ordered]@{
    installLocation = $location
    displayName = $entry.DisplayName
    displayVersion = $entry.DisplayVersion
    uninstallString = $entry.UninstallString
    exe = $exe
    sha256 = $sha256
    productName = $productName
    shortcuts = ($shortcuts -join '|')
  }
}
[ordered]@{
  r3 = Read-Install $env:R3_GUID
  t3 = Read-Install $env:T3_GUID
  t3codeScheme = (Test-Path -LiteralPath 'HKCU:\\Software\\Classes\\t3code')
  r3codeScheme = (Test-Path -LiteralPath 'HKCU:\\Software\\Classes\\r3code')
  userPath = [string](Get-Item -LiteralPath 'HKCU:\\Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames')
} | ConvertTo-Json -Depth 4 -Compress
`;

const PROCESS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$process = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$env:R3_PID)"
if ($process) { $process | Select-Object ProcessId, ParentProcessId, ExecutablePath | ConvertTo-Json -Compress }
`;

const RUNNING_FROM_SCRIPT = `
$ErrorActionPreference = 'Stop'
@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:R3_DIR, [StringComparison]::OrdinalIgnoreCase) }).Count
`;

const LISTENERS_SCRIPT = `
@(Get-NetTCPConnection -State Listen -LocalPort ([int]$env:R3_PORT) -ErrorAction SilentlyContinue).Count
`;

const powershell = Effect.fn("powershell")(function* (
  script: string,
  env: Readonly<Record<string, string>> = {},
) {
  const host = yield* HostProcess.Environment;
  const root = host.SystemRoot ?? host.WINDIR ?? "C:\\Windows";
  // PowerShell 7's PSModulePath, inherited from a pwsh step, hides Windows PowerShell's own modules.
  const inherited = Object.fromEntries(
    Object.entries(host).filter(([name]) => name.toLowerCase() !== "psmodulepath"),
  );
  return yield* command(
    `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { env: { ...inherited, ...env }, isolated: true },
  );
});

const readFacts = powershell(FACTS_SCRIPT, {
  R3_GUID: R3_WINDOWS_NSIS_GUID,
  T3_GUID: T3_WINDOWS_NSIS_GUID,
}).pipe(Effect.flatMap(decodeFacts));

const processInfo = (pid: number) =>
  powershell(PROCESS_SCRIPT, { R3_PID: String(pid) }).pipe(
    Effect.flatMap((raw) => (raw ? decodeProcessInfo(raw) : Effect.undefined)),
  );

const isAlive = (pid: number) => processInfo(pid).pipe(Effect.map((info) => info !== undefined));

const samePath = (left: string | null | undefined, right: string | null | undefined) =>
  typeof left === "string" &&
  typeof right === "string" &&
  left.replace(/[\\/]+$/, "").toLowerCase() === right.replace(/[\\/]+$/, "").toLowerCase();

/** The executable an NSIS `UninstallString` runs: `"C:\...\Uninstall R3 Code.exe" /currentuser`. */
export const uninstallerPath = (uninstallString: string) =>
  /^"([^"]+\.exe)"/i.exec(uninstallString.trim())?.[1];

/** A filesystem path and every entry in it, for the evidence. */
const listing = (directory: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readDirectory(directory).pipe(
      Effect.map((entries) => [...entries].sort()),
      Effect.orElseSucceed(() => undefined),
    ),
  );

export interface WindowsCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

/**
 * Installs R3 silently (after official T3 Code, if given) and checks its installed identity, then
 * runs it with a fresh profile and an inherited T3CODE_HOME spelling that profile's `.t3` oddly,
 * checks its port and data, quits and uninstalls it. T3 Code must stay untouched throughout, and
 * any failed check fails the verification.
 */
export const windowsInstallerSmokeTest = Effect.fn("r3Release.windowsInstallerSmokeTest")(
  function* (input: {
    readonly installer: string;
    readonly plan: R3ReleasePlan;
    readonly sourceCommit: string;
    readonly scratch: string;
    readonly officialInstaller: string | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* HostProcess.Environment;
    const realHome = yield* HostProcess.HomeDirectory;
    const checks: Array<WindowsCheck> = [];
    const check = (name: string, ok: boolean, detail: string) => {
      checks.push({ name, ok, detail });
      return Effect.logInfo(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
    };
    const evidence: Record<string, unknown> = { installer: input.installer, checks };
    const finish = (error?: string) => ({
      ...evidence,
      error,
      passed: !error && checks.every(({ ok }) => ok),
    });

    const body = Effect.gen(function* () {
      const realT3Before = yield* fs.exists(path.join(realHome, ".t3"));
      const realR3Before = yield* fs.exists(path.join(realHome, ".r3-code"));
      const before = yield* readFacts;
      evidence.before = before;
      if (before.r3.installLocation !== null)
        return yield* failure(
          "prepare Windows smoke test",
          "R3 Code is already installed on this host",
        );

      let official: Install | undefined;
      if (input.officialInstaller) {
        yield* Effect.logInfo(`Installing official T3 Code from ${input.officialInstaller}`);
        const result = yield* run(input.officialInstaller, ["/S"]);
        const facts = yield* readFacts;
        official = facts.t3;
        evidence.officialInstalled = official;
        yield* check(
          "official T3 Code installs",
          result.code === 0 && official.exe !== null,
          `exit ${result.code}, ${official.exe ?? "no executable"} in ${official.installLocation ?? "no install key"}`,
        );
        if (official.exe === null)
          return yield* failure(
            "install official T3 Code",
            "its installer left no app to compare against",
          );
      }

      yield* Effect.logInfo(`Installing ${input.installer} silently`);
      const installed = yield* run(input.installer, ["/S"]);
      const after = yield* readFacts;
      evidence.installed = after;
      const r3 = after.r3;
      yield* check("installer exits 0", installed.code === 0, `exit ${installed.code}`);
      if (r3.installLocation === null || r3.exe === null)
        return yield* failure(
          "install R3 Code",
          `no R3 install key ${R3_WINDOWS_NSIS_GUID} or app`,
        );
      const location = r3.installLocation;

      const expectedLocation = path.join(
        host.LOCALAPPDATA ?? path.join(realHome, "AppData", "Local"),
        "Programs",
        R3_WINDOWS_PACKAGE_NAME,
      );
      yield* check(
        "install folder is R3's own",
        samePath(r3.installLocation, expectedLocation),
        r3.installLocation,
      );
      yield* check(
        "executable is R3 Code",
        path.basename(r3.exe) === `${R3_WINDOWS_PRODUCT_NAME}.exe` &&
          r3.productName === R3_WINDOWS_PRODUCT_NAME,
        `${r3.exe} (ProductName ${r3.productName ?? "none"})`,
      );
      yield* check(
        "uninstall entry is R3's own",
        (r3.displayName ?? "").startsWith(R3_WINDOWS_PRODUCT_NAME) &&
          r3.displayVersion === input.plan.version &&
          uninstallerPath(r3.uninstallString ?? "")
            ?.toLowerCase()
            .startsWith(location.toLowerCase()) === true,
        `HKCU\\...\\Uninstall\\${R3_WINDOWS_NSIS_GUID}: ${r3.displayName ?? "none"} ${r3.displayVersion ?? ""}, ${r3.uninstallString ?? "no uninstaller"}`,
      );
      yield* check(
        "Start-menu entry is R3's own",
        r3.shortcuts.split("|").includes(`${R3_WINDOWS_PRODUCT_NAME}.lnk`),
        r3.shortcuts || "none",
      );
      yield* check(
        "t3code:// registration unchanged",
        after.t3codeScheme === before.t3codeScheme,
        `HKCU\\Software\\Classes\\t3code ${after.t3codeScheme ? "present" : "absent"} (was ${before.t3codeScheme ? "present" : "absent"})`,
      );
      evidence.r3codeSchemeRegistered = after.r3codeScheme;

      const resources = path.join(r3.installLocation, "resources");
      const packaged = yield* Effect.try({
        try: () => extractFile(path.join(resources, "app.asar"), "package.json").toString("utf8"),
        catch: (cause) => failure("read the installed app's package.json", cause),
      }).pipe(Effect.flatMap(decodePackagedApp));
      evidence.packaged = packaged;
      yield* check(
        "installed app is this R3 build",
        packaged.version === input.plan.version &&
          packaged.t3codeAppFlavor === "r3" &&
          packaged.name === R3_WINDOWS_PACKAGE_NAME &&
          /^[0-9a-f]{12,40}$/.test(packaged.t3codeCommitHash) &&
          input.sourceCommit.startsWith(packaged.t3codeCommitHash),
        `${packaged.name} ${packaged.version} (${packaged.t3codeAppFlavor ?? "standard"}) from ${packaged.t3codeCommitHash}`,
      );
      const feed = yield* fs.exists(path.join(resources, "app-update.yml"));
      yield* check(
        "no updater feed is packaged",
        !feed,
        feed ? "resources\\app-update.yml is present" : "no resources\\app-update.yml",
      );

      const probeFile = path.join(input.scratch, "r3-native-probe.cjs");
      yield* fs.writeFileString(probeFile, NATIVE_PROBE);
      const probeEnv: Record<string, string> = { ELECTRON_RUN_AS_NODE: "1" };
      for (const [name, value] of Object.entries(host)) {
        if (value !== undefined && !/^(?:T3CODE_|R3_|ELECTRON_|NODE_|PSModulePath$)/i.test(name))
          probeEnv[name] = value;
      }
      const native = yield* command(
        r3.exe,
        [
          probeFile,
          path.join(resources, "server.asar"),
          path.join(resources, "resource-monitor", "t3-resource-monitor.exe"),
        ],
        { cwd: input.scratch, env: probeEnv, isolated: true },
      ).pipe(
        Effect.map((stdout) => stdout.split(/\r?\n/).at(-1) ?? ""),
        Effect.flatMap(decodeNativeProbe),
      );
      evidence.native = native;
      yield* check(
        "node-pty opens a ConPTY",
        native.pty.exitCode === 0 && native.pty.sawMarker,
        `cmd.exe through the installed server.asar's node-pty exited ${native.pty.exitCode ?? "without a code"}${native.pty.sawMarker ? " and printed its marker" : " without its marker"}`,
      );
      yield* check(
        "resource monitor samples processes",
        native.monitor.arch === "x86_64" &&
          native.monitor.sampledSelf &&
          native.monitor.exitCode === 0,
        `resources\\resource-monitor\\t3-resource-monitor.exe: ${native.monitor.arch ?? "no hello"}, ${native.monitor.sampledSelf ? "sampled the probe" : "no snapshot of the probe"}, exit ${native.monitor.exitCode ?? "none"}`,
      );

      if (official) {
        const t3 = after.t3;
        yield* check(
          "official T3 Code is untouched by the R3 install",
          samePath(t3.installLocation, official.installLocation) &&
            t3.sha256 === official.sha256 &&
            t3.displayName === official.displayName &&
            t3.shortcuts === official.shortcuts &&
            !samePath(t3.installLocation, r3.installLocation),
          `${t3.exe ?? "missing"} sha256 ${t3.sha256 ?? "none"}, uninstall entry ${t3.displayName ?? "missing"}`,
        );
      }

      // The launch: a fresh profile, and the T3CODE_HOME official T3 Code would export into it.
      // The profile is kept, so a failed run's logs can be collected from it.
      const profile = yield* fs.makeTempDirectory({
        directory: input.scratch,
        prefix: "r3-smoke-profile-",
      });
      const roaming = path.join(profile, "AppData", "Roaming");
      const local = path.join(profile, "AppData", "Local");
      const temp = path.join(local, "Temp");
      for (const directory of [roaming, temp])
        yield* fs.makeDirectory(directory, { recursive: true });
      const inheritedT3Home = `${path.join(profile, ".T3")}\\`;
      const appEnv: Record<string, string> = {};
      for (const [name, value] of Object.entries(host)) {
        if (value !== undefined && !/^(?:T3CODE_|R3_|ELECTRON_|PSModulePath$)/i.test(name))
          appEnv[name] = value;
      }
      Object.assign(appEnv, {
        USERPROFILE: profile,
        HOME: profile,
        APPDATA: roaming,
        LOCALAPPDATA: local,
        TEMP: temp,
        TMP: temp,
        T3CODE_HOME: inheritedT3Home,
      });
      const state = path.join(profile, ".r3-code", "userdata");
      const exe = r3.exe;
      evidence.launch = { executable: exe, profile, inheritedT3Home, state };
      yield* Effect.logInfo(`Starting ${exe} with USERPROFILE=${profile}`);
      const health = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* start(exe, [], {
            cwd: profile,
            env: appEnv,
            isolated: true,
            inherit: true,
          });
          const main = Number(child.pid);
          yield* Effect.addFinalizer(() =>
            run("taskkill.exe", ["/PID", String(main), "/T", "/F"]).pipe(Effect.ignore),
          );
          const owns = (pid: number) =>
            processInfo(pid).pipe(Effect.map((info) => samePath(info?.ExecutablePath, exe)));
          // What the probe last saw, so a timeout says which condition never held.
          let observed: Record<string, unknown> = { runtime: "no server-runtime.json yet" };
          const probe = Effect.gen(function* () {
            const runtime = yield* readRuntime(state).pipe(
              Effect.catch((cause) => Effect.succeed(`unreadable: ${String(cause)}`)),
            );
            if (runtime !== undefined) {
              const serverProcess =
                typeof runtime === "string" ? undefined : yield* processInfo(runtime.pid);
              const descriptor =
                typeof runtime === "string"
                  ? undefined
                  : yield* fetchJson(
                      `http://127.0.0.1:${runtime.port}/.well-known/t3/environment`,
                    ).pipe(
                      Effect.catch((cause) => Effect.succeed(`unreachable: ${String(cause)}`)),
                    );
              observed = { runtime, process: serverProcess, descriptor };
            }
            return yield* serverHealth(state, input.plan.version, owns);
          }).pipe(Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.undefined }));
          const healthy = yield* Effect.raceFirst(
            waitFor(probe, "300 seconds", "R3 server health").pipe(
              Effect.mapError((error) =>
                failure(
                  "R3 server health",
                  `${String(error)}: no healthy ${input.plan.version} server owned by ${exe}; last saw ${formatJson(observed)}`,
                ),
              ),
            ),
            child.exitCode.pipe(
              Effect.flatMap((code) =>
                Effect.fail(failure("start R3 Code", `app exited with ${code}`)),
              ),
            ),
          );
          yield* check(
            "server answers",
            true,
            `${healthy.url}/.well-known/t3/environment reports ${input.plan.version} (server pid ${healthy.pid})`,
          );
          yield* check(
            "server listens on 3774",
            healthy.port === R3_WINDOWS_BACKEND_PORT,
            `port ${healthy.port}`,
          );
          const officialPort = yield* powershell(LISTENERS_SCRIPT, { R3_PORT: "3773" });
          yield* check(
            "nothing listens on official T3 Code's port",
            officialPort.trim() === "0",
            `${officialPort.trim()} listener(s) on 3773`,
          );
          const server = yield* processInfo(healthy.pid);
          evidence.server = server;
          yield* check(
            "server runs from the installed R3 app",
            samePath(server?.ExecutablePath, exe),
            `${server?.ExecutablePath ?? "unknown"} (parent ${server?.ParentProcessId ?? "unknown"}, app ${main})`,
          );
          const leakedT3 = yield* fs.exists(path.join(profile, ".t3"));
          yield* check(
            "inherited T3CODE_HOME is ignored",
            !leakedT3,
            leakedT3 ? `R3 created ${inheritedT3Home}` : `nothing at ${inheritedT3Home}`,
          );
          const stateEntries = yield* listing(state);
          evidence.stateEntries = stateEntries;
          yield* check(
            "data lives in the temporary profile's .r3-code",
            stateEntries !== undefined && stateEntries.includes("server-runtime.json"),
            `${state}: ${stateEntries?.join(", ") ?? "missing"}`,
          );
          const roamingEntries = (yield* listing(roaming)) ?? [];
          evidence.roamingEntries = roamingEntries;
          yield* check(
            "Electron profile is R3's own",
            roamingEntries.includes(R3_WINDOWS_PACKAGE_NAME) &&
              !roamingEntries.some((name) => /^(?:t3code|T3 Code)/i.test(name)),
            `${roaming}: ${roamingEntries.join(", ") || "empty"}`,
          );
          evidence.launcherEntries = yield* listing(path.join(profile, ".r3-code", "bin"));

          yield* Effect.logInfo(`Quitting R3 Code (pid ${main})`);
          const request = yield* run("taskkill.exe", ["/PID", String(main)]);
          const exited = Effect.all([isAlive(main), isAlive(healthy.pid)]).pipe(
            Effect.map((alive) => (alive.some(Boolean) ? undefined : true)),
          );
          const graceful = yield* waitFor(exited, "60 seconds", "R3 Code quit").pipe(
            Effect.as(true),
            Effect.catch(() =>
              run("taskkill.exe", ["/PID", String(main), "/T", "/F"]).pipe(
                Effect.andThen(waitFor(exited, "20 seconds", "R3 Code forced quit")),
                Effect.as(false),
              ),
            ),
          );
          evidence.quit = { taskkillExit: request.code, graceful };
          yield* Effect.logInfo(
            graceful ? "R3 Code quit on WM_CLOSE" : "R3 Code ignored WM_CLOSE and was stopped",
          );
          return healthy;
        }),
      );
      evidence.health = health;
      const leftRunning = yield* powershell(RUNNING_FROM_SCRIPT, { R3_DIR: location });
      yield* check(
        "no R3 process keeps running",
        leftRunning.trim() === "0",
        `${leftRunning.trim()} process(es) from ${location}`,
      );
      const afterLaunch = yield* readFacts;
      yield* check(
        "PATH is unchanged",
        afterLaunch.userPath === before.userPath,
        afterLaunch.userPath === before.userPath
          ? "HKCU\\Environment Path untouched"
          : afterLaunch.userPath,
      );
      const realT3After = yield* fs.exists(path.join(realHome, ".t3"));
      const realR3After = yield* fs.exists(path.join(realHome, ".r3-code"));
      yield* check(
        "the runner's own home is untouched",
        realT3After === realT3Before && realR3After === realR3Before,
        `${realHome}: .t3 ${realT3After ? "present" : "absent"}, .r3-code ${realR3After ? "present" : "absent"}`,
      );

      const uninstaller = uninstallerPath(r3.uninstallString ?? "");
      if (!uninstaller)
        return yield* failure("uninstall R3 Code", `no uninstaller in ${r3.uninstallString}`);
      yield* Effect.logInfo(`Uninstalling with ${uninstaller} /S`);
      yield* run(uninstaller, ["/currentuser", "/S"]);
      // The uninstaller hands off to a copy of itself in TEMP and exits, so wait for its result.
      const removed = yield* waitFor(
        Effect.gen(function* () {
          const facts = yield* readFacts;
          return facts.r3.installLocation === null &&
            facts.r3.displayName === null &&
            !(yield* fs.exists(location))
            ? facts
            : undefined;
        }),
        "180 seconds",
        "R3 Code uninstall",
      ).pipe(Effect.option);
      const uninstalled = removed._tag === "Some" ? removed.value : yield* readFacts;
      evidence.uninstalled = uninstalled;
      yield* check(
        "uninstall removes R3 Code",
        removed._tag === "Some",
        removed._tag === "Some"
          ? `install key, uninstall entry and ${location} are gone`
          : `still installed: ${formatJson(uninstalled.r3)}`,
      );
      if (official) {
        const t3 = uninstalled.t3;
        yield* check(
          "official T3 Code survives the R3 uninstall",
          samePath(t3.installLocation, official.installLocation) &&
            t3.sha256 === official.sha256 &&
            t3.displayName === official.displayName &&
            t3.shortcuts === official.shortcuts,
          `${t3.exe ?? "missing"} sha256 ${t3.sha256 ?? "none"}, uninstall entry ${t3.displayName ?? "missing"}, shortcuts ${t3.shortcuts || "none"}`,
        );
      }
      yield* check(
        "uninstall keeps the user's data",
        (yield* listing(state))?.includes("server-runtime.json") === true,
        state,
      );
    });

    const outcome = yield* Effect.exit(body);
    if (outcome._tag === "Failure") {
      const error = Cause.pretty(outcome.cause);
      return { report: finish(error), error };
    }
    const report = finish();
    return { report, error: report.passed ? undefined : "a smoke check failed" };
  },
);

/**
 * Verifies a Windows build output and smoke-tests its installer on this Windows host, then records
 * the set's manifest. The smoke report is written beside it, pass or fail, but is not an asset.
 */
export const verifyWindowsReleaseArtifacts = Effect.fn("r3Release.verifyWindowsArtifacts")(
  function* (input: {
    readonly output: string;
    readonly plan: R3ReleasePlan;
    readonly sourceCommit: string;
    readonly scratch: string;
    readonly officialInstaller: string | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const problem = windowsOutputProblem(yield* fs.readDirectory(input.output), input.plan);
    if (problem) return yield* failure("verify Windows release assets", problem);
    const installer = path.join(input.output, input.plan.windowsInstaller);
    const { report, error } = yield* windowsInstallerSmokeTest({ ...input, installer });
    yield* writeJson(path.join(input.output, "r3-windows-smoke.json"), report);
    if (error) return yield* failure("smoke test the R3 Windows installer", error);
    return yield* writeVerifiedManifest(input.output, input.plan, "windows", input.sourceCommit);
  },
);
