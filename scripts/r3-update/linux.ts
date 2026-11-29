import { systemdSessionArguments, isSystemdSafe } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { command, failure, run, start, waitFor } from "./io.ts";
import { descendantPids, readAsarFile, type Bundle } from "./macos.ts";
import { R3_BUNDLE_ID, R3_SCHEME } from "./model.ts";
import { readRuntime, serverHealth } from "./server.ts";

/** The app's `executableName`; electron-builder names the embedded desktop entry after it. */
const R3_EXECUTABLE = "r3code";
const EMBEDDED_DESKTOP_ENTRY = "r3code.desktop";
const EMBEDDED_ICON = "r3code.png";
/** Official T3 Code's default port; an R3 server must never take it. */
const OFFICIAL_T3_PORT = 3773; // r3-compat: allow
const LAUNCHER_MARKER = "X-R3-Code-Launcher=true";

const BundleManifest = Schema.Struct({
  version: Schema.String,
  t3codeAppFlavor: Schema.Literal("r3"),
  t3codeCommitHash: Schema.String,
});

/**
 * Where an R3 AppImage install lives. The installed name has no version, so electron-updater
 * replaces it in place and the launcher keeps pointing at it. Swap files sit beside it so each
 * swap is a rename on one filesystem.
 */
export function linuxInstallPaths(home: string, xdgDataHome?: string, xdgConfigHome?: string) {
  const data = xdgDataHome?.startsWith("/") ? xdgDataHome : `${home}/.local/share`;
  const config = xdgConfigHome?.startsWith("/") ? xdgConfigHome : `${home}/.config`;
  const dir = `${home}/Applications`;
  return {
    dir,
    /** R3's Electron profile; only one R3 runs per profile. */
    profile: `${config}/r3code`,
    app: `${dir}/R3-Code.AppImage`,
    staged: `${dir}/.R3-Code.AppImage.new`,
    previous: `${dir}/.R3-Code.AppImage.old`,
    failed: `${dir}/.R3-Code.AppImage.failed`,
    applications: `${data}/applications`,
    launcher: `${data}/applications/${EMBEDDED_DESKTOP_ENTRY}`,
    icon: `${data}/icons/${EMBEDDED_ICON}`,
  };
}
export type LinuxInstallPaths = ReturnType<typeof linuxInstallPaths>;

/** `[Desktop Entry]` keys of a desktop file. */
export function parseDesktopEntry(text: string) {
  const entry = new Map<string, string>();
  let inEntry = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inEntry = line.trim() === "[Desktop Entry]";
    else if (inEntry && !/^\s*#/.test(line) && line.includes("=")) {
      const index = line.indexOf("=");
      entry.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
    }
  }
  return entry;
}

/** The embedded entry must launch R3, own only the r3code scheme, and match R3's window class. */
export function isR3DesktopEntry(text: string) {
  const entry = parseDesktopEntry(text);
  const mimeTypes = (entry.get("MimeType") ?? "").split(";").filter(Boolean);
  return (
    entry.get("Name") === "R3 Code" &&
    /^AppRun(?:\s|$)/.test(entry.get("Exec") ?? "") &&
    entry.get("StartupWMClass") === R3_BUNDLE_ID &&
    mimeTypes.length === 1 &&
    mimeTypes[0] === `x-scheme-handler/${R3_SCHEME}`
  );
}

const extractMember = Effect.fn("r3Update.extractAppImageMember")(function* (
  appImage: string,
  dir: string,
  member: string,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  // The AppImage runtime extracts matching members into ./squashfs-root without running the app.
  const extract = (name: string) =>
    command(appImage, ["--appimage-extract", name], {
      cwd: dir,
      env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir },
      isolated: true,
    });
  yield* extract(member);
  const root = path.join(dir, "squashfs-root");
  let file = path.join(root, member);
  // electron-builder links the root icon to its hicolor copy, so follow one link inside the image.
  const link = yield* fs.readLink(file).pipe(Effect.option);
  if (Option.isSome(link)) {
    const target = path.resolve(path.dirname(file), link.value);
    if (!target.startsWith(`${root}/`)) {
      return yield* failure("extract AppImage member", `${member} links outside the AppImage`);
    }
    yield* extract(path.relative(root, target));
    file = target;
  }
  const real = yield* fs.realPath(file);
  if (real !== file) return yield* failure("extract AppImage member", `${member} is a link`);
  return file;
});

/** Reads an R3 AppImage's version, source commit, launcher entry and packaged update feed. */
export const inspectAppImage = Effect.fn("r3Update.inspectAppImage")(function* (appImage: string) {
  const fs = yield* FileSystem.FileSystem;
  if ((yield* fs.realPath(appImage)) !== appImage) {
    return yield* failure("verify R3 AppImage path", appImage);
  }
  const info = yield* fs.stat(appImage);
  if (info.type !== "File" || (info.mode & 0o111) === 0) {
    return yield* failure("verify R3 AppImage", `${appImage} is not an executable file`);
  }
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "r3-appimage-" }));
  const archive = yield* extractMember(appImage, dir, "resources/app.asar");
  const manifest = yield* Effect.try({
    try: () => readAsarFile(archive, "package.json"),
    catch: (cause) => failure("read packaged R3 manifest", cause),
  }).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(BundleManifest))));
  const desktopEntry = yield* fs.readFileString(
    yield* extractMember(appImage, dir, EMBEDDED_DESKTOP_ENTRY),
  );
  if (!isR3DesktopEntry(desktopEntry)) {
    return yield* failure("verify R3 desktop entry and scheme", appImage);
  }
  const updateFeed = yield* extractMember(appImage, dir, "resources/app-update.yml").pipe(
    Effect.flatMap((file) => fs.readFileString(file)),
    Effect.option,
  );
  return {
    bundle: appImage,
    version: manifest.version,
    commit: manifest.t3codeCommitHash,
    executable: appImage,
    updateFeed: Option.getOrUndefined(updateFeed),
  } satisfies Bundle & { readonly updateFeed: string | undefined };
}, Effect.scoped);

export interface LinuxProcess {
  readonly pid: number;
  readonly ppid: number;
}

/** Field 4 of `/proc/<pid>/stat`; the command name before it may itself contain `)`. */
export const parseStatPpid = (stat: string) =>
  Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);

export const environValue = (environ: string, name: string) =>
  environ
    .split("\0")
    .find((entry) => entry.startsWith(`${name}=`))
    ?.slice(name.length + 1);

/** The pid in a Chromium `SingletonLock` target, `<hostname>-<pid>`. */
export const singletonLockPid = (target: string) => {
  const pid = Number(/-(\d+)$/.exec(target)?.[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
};

/**
 * The Electron main process running R3 on `profile`, named by Chromium's singleton lock there.
 * Its own /proc environment is useless: Chromium overwrites it for the process title. A lock left
 * by a crash names a dead or unrelated pid, so the pid must still run the R3 executable.
 */
export const profileMainPid = Effect.fn("r3Update.linuxProfileMainPid")(function* (
  profile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* fs.readLink(path.join(profile, "SingletonLock")).pipe(Effect.option);
  const pid = Option.isSome(lock) ? singletonLockPid(lock.value) : undefined;
  if (pid === undefined) return undefined;
  const exe = yield* fs.readLink(`/proc/${pid}/exe`).pipe(Effect.option);
  return Option.isSome(exe) && path.basename(exe.value) === R3_EXECUTABLE ? pid : undefined;
});

export const processTable = Effect.fn("r3Update.linuxProcessTable")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pids = (yield* fs.readDirectory("/proc")).filter((name) => /^\d+$/.test(name));
  const entries = yield* Effect.forEach(
    pids,
    (pid) =>
      fs.readFileString(`/proc/${pid}/stat`).pipe(
        Effect.map(
          (stat) => ({ pid: Number(pid), ppid: parseStatPpid(stat) }) satisfies LinuxProcess,
        ),
        Effect.option,
      ),
    { concurrency: 16 },
  );
  return entries.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []));
});

export const isAlive = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error instanceof Error && "code" in error && error.code === "EPERM";
    }
  });

const signal = (pids: ReadonlyArray<number>, name: "SIGTERM" | "SIGKILL") =>
  Effect.sync(() => {
    for (const pid of pids) {
      try {
        process.kill(pid, name);
      } catch {}
    }
  });

export const appCount = (profile: string) =>
  Effect.map(profileMainPid(profile), (pid) => (pid === undefined ? 0 : 1));

export const backendHealth = (state: string, bundle: Bundle) =>
  serverHealth(state, bundle.version, (pid) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.readFileString(`/proc/${pid}/environ`).pipe(
        Effect.map((environ) => environValue(environ, "APPIMAGE") === bundle.executable),
        Effect.orElseSucceed(() => false),
      ),
    ),
  );

/** Electron quits gracefully on SIGTERM, stopping its server first, as on a normal Quit. */
export const quitApp = Effect.fn("r3Update.linuxQuitApp")(function* (
  profile: string,
  state: string,
) {
  const main = yield* profileMainPid(profile);
  if (main !== undefined) yield* signal([main], "SIGTERM");
  yield* waitFor(
    Effect.gen(function* () {
      if (main !== undefined && (yield* isAlive(main))) return undefined;
      const runtime = yield* readRuntime(state);
      if (runtime === undefined) return true;
      return (yield* isAlive(runtime.pid)) ? undefined : true;
    }),
    "45 seconds",
    "wait for R3 desktop and server to exit",
  );
});

/** Starts the installed AppImage as its own user unit, outliving the updater that launched it. */
export const openApp = Effect.fn("r3Update.linuxOpenApp")(function* (
  appImage: string,
  base: string,
) {
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const values = [appImage, base, home];
  if (!isSystemdSafe(values)) return yield* failure("launch R3", "unsupported path characters");
  yield* command("systemd-run", [
    "--user",
    "--collect",
    "--quiet",
    `--unit=app-r3code-${yield* Clock.currentTimeMillis}-${process.pid}`,
    `--working-directory=${home}`,
    `--setenv=HOME=${home}`,
    `--setenv=T3CODE_HOME=${base}`,
    "--setenv=T3CODE_APP_FLAVOR=r3",
    "--setenv=R3_UPDATE_SMOKE=",
    "--setenv=R3_BACKGROUND_LAUNCH=1",
    ...systemdSessionArguments(env),
    "--",
    appImage,
  ]);
});

/** A desktop-entry string value: the format's own escaping doubles every backslash. */
const desktopString = (value: string) => value.replaceAll("\\", "\\\\");

/** One quoted Exec argument, escaped for quoting and then as a string value. */
const escapeExec = (value: string) =>
  `"${desktopString(value.replace(/[\\"`$]/g, (char) => `\\${char}`)).replaceAll("%", "%%")}"`;

export function renderLauncherEntry(input: { readonly appImage: string; readonly icon: string }) {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=R3 Code",
    "Comment=Desktop GUI for coding agents",
    `Exec=${escapeExec(input.appImage)} %U`,
    `TryExec=${desktopString(input.appImage)}`,
    `Icon=${desktopString(input.icon)}`,
    "Terminal=false",
    "Categories=Development;",
    `MimeType=x-scheme-handler/${R3_SCHEME};`,
    // Matches Electron's app id so docks group R3's windows under this launcher.
    `StartupWMClass=${R3_BUNDLE_ID}`,
    "StartupNotify=true",
    LAUNCHER_MARKER,
    "",
  ].join("\n");
}

/**
 * Writes the app-menu launcher for the stable install path. The app registers its own hidden
 * `r3code://` handler entry on each launch; this visible one is what an AppImage integrator adds.
 */
export const ensureLauncher = Effect.fn("r3Update.ensureLinuxLauncher")(function* (
  paths: LinuxInstallPaths,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (/[\n\r]/.test(paths.app)) return yield* failure("write R3 launcher", "unsupported path");
  const existing = yield* fs.readFileString(paths.launcher).pipe(Effect.option);
  if (Option.isSome(existing) && !existing.value.includes(LAUNCHER_MARKER)) {
    return yield* Effect.logWarning(`Leaving ${paths.launcher}: R3 did not write it.`);
  }
  yield* Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "r3-icon-" }));
      const icon = yield* extractMember(paths.app, dir, EMBEDDED_ICON);
      yield* fs.makeDirectory(path.dirname(paths.icon), { recursive: true });
      yield* fs.copyFile(icon, `${paths.icon}.tmp`);
      yield* fs.rename(`${paths.icon}.tmp`, paths.icon);
    }),
  );
  const content = renderLauncherEntry({ appImage: paths.app, icon: paths.icon });
  if (Option.getOrUndefined(existing) === content) return;
  yield* fs.makeDirectory(paths.applications, { recursive: true });
  yield* fs.writeFileString(`${paths.launcher}.tmp`, content);
  yield* fs.rename(`${paths.launcher}.tmp`, paths.launcher);
  yield* run("update-desktop-database", [paths.applications]).pipe(Effect.ignore);
});

const stopProcessTree = Effect.fn("r3Update.linuxStopProcessTree")(
  function* (root: number) {
    const table = yield* processTable();
    const pids = descendantPids(table.map(({ pid, ppid }) => `${pid} ${ppid}`).join("\n"), root);
    yield* signal(pids, "SIGTERM");
    const exited = Effect.forEach(pids, isAlive).pipe(
      Effect.map((alive) => (alive.some(Boolean) ? undefined : true)),
    );
    yield* waitFor(exited, "20 seconds", "stop R3 smoke processes").pipe(
      Effect.catch(() =>
        signal(pids, "SIGKILL").pipe(
          Effect.andThen(waitFor(exited, "10 seconds", "kill R3 smoke processes")),
        ),
      ),
    );
  },
  Effect.ignore({ log: true }),
);

/** Files and working directories the process tree of `root` holds under `realT3`. */
const openT3Files = Effect.fn("r3Update.linuxOpenT3Files")(function* (
  root: number,
  realT3: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const table = yield* processTable();
  const pids = descendantPids(table.map(({ pid, ppid }) => `${pid} ${ppid}`).join("\n"), root);
  const under = (file: string) => file === realT3 || file.startsWith(`${realT3}/`);
  const held = yield* Effect.forEach(pids, (pid) =>
    Effect.gen(function* () {
      const fds = yield* fs.readDirectory(`/proc/${pid}/fd`).pipe(Effect.orElseSucceed(() => []));
      const links = yield* Effect.forEach([...fds.map((fd) => `fd/${fd}`), "cwd"], (entry) =>
        fs.readLink(`/proc/${pid}/${entry}`).pipe(Effect.orElseSucceed(() => "")),
      );
      return links.filter(under);
    }),
  );
  return held.flat();
});

/** An Xvfb display for the smoke launch, so nothing appears on the shared desktop. */
const virtualDisplay = Effect.fn("r3Update.virtualDisplay")(function* () {
  const fs = yield* FileSystem.FileSystem;
  for (let display = 140; display < 200; display++) {
    const socket = `/tmp/.X11-unix/X${display}`;
    if ((yield* fs.exists(socket)) || (yield* fs.exists(`/tmp/.X${display}-lock`))) continue;
    const server = yield* start(
      "Xvfb",
      [`:${display}`, "-nolisten", "tcp", "-screen", "0", "1280x800x24"],
      { env: { PATH: "/usr/bin:/bin" }, isolated: true },
    );
    const ready = yield* Effect.raceFirst(
      waitFor(
        fs.exists(socket).pipe(Effect.map((exists) => (exists ? true : undefined))),
        "10 seconds",
        "start Xvfb",
      ),
      server.exitCode.pipe(Effect.as(false)),
    );
    if (ready) return `:${display}`;
  }
  return yield* failure("start Xvfb", "no free display between :140 and :199");
});

const SMOKE_TEMP_PREFIX = "r3-update-smoke-";
// Linux AF_UNIX sun_path holds 107 bytes plus NUL; Chromium binds its singleton socket inside
// TMPDIR at `scoped_dirXXXXXX/SingletonSocket` or `.org.chromium.Chromium.XXXXXX/SingletonSocket`.
const UNIX_SOCKET_PATH_MAX_BYTES = 107;
const CHROMIUM_SOCKET_SUFFIX_BYTES = Buffer.byteLength(
  "/.org.chromium.Chromium.XXXXXX/SingletonSocket",
  "utf8",
);
const MKDTEMP_RANDOM_SUFFIX_BYTES = 6;
const MAX_SMOKE_HOME_BYTES = UNIX_SOCKET_PATH_MAX_BYTES - CHROMIUM_SOCKET_SUFFIX_BYTES;
const DEFAULT_SMOKE_TEMP_FALLBACKS = ["/tmp", "/var/tmp"] as const;

export const makeSmokeTempDir = Effect.fn("r3Update.makeSmokeTempDir")(function* (
  fallbacks: ReadonlyArray<string> = DEFAULT_SMOKE_TEMP_FALLBACKS,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const preferred = [env.TMPDIR, env.TMP, env.TEMP].find(
    (value): value is string => value !== undefined && value.length > 0,
  );
  const candidates = preferred === undefined ? fallbacks : [preferred, ...fallbacks];
  const sampleName = `${SMOKE_TEMP_PREFIX}${"X".repeat(MKDTEMP_RANDOM_SUFFIX_BYTES)}`;
  const tried = new Set<string>();
  let lastError: string | undefined;

  for (const candidate of candidates) {
    const real = yield* fs.realPath(candidate).pipe(Effect.option);
    if (Option.isNone(real) || tried.has(real.value)) continue;
    tried.add(real.value);
    if (Buffer.byteLength(path.join(real.value, sampleName), "utf8") > MAX_SMOKE_HOME_BYTES) {
      continue;
    }
    const created = yield* fs
      .makeTempDirectoryScoped({ directory: real.value, prefix: SMOKE_TEMP_PREFIX })
      .pipe(Effect.result);
    if (Result.isSuccess(created)) return created.success;
    lastError = created.failure.message;
  }

  const baseDetail = `no writable temp directory short enough for Chromium's ${UNIX_SOCKET_PATH_MAX_BYTES}-byte Unix socket path limit`;
  return yield* failure(
    "create R3 smoke temp directory",
    lastError === undefined ? baseDetail : `${baseDetail} (last error: ${lastError})`,
  );
});

export const smokeTest = Effect.fn("r3Update.linuxSmokeTest")(function* (
  bundle: Bundle,
  realHome: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* makeSmokeTempDir();
  const realT3 = path.join(realHome, ".t3");
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const display = yield* virtualDisplay();
      const env = {
        HOME: home,
        USER: (yield* HostProcess.Environment).USER,
        PATH: "/usr/bin:/bin",
        SHELL: "/bin/sh",
        TMPDIR: home,
        DISPLAY: display,
        XDG_CONFIG_HOME: path.join(home, "config"),
        XDG_CACHE_HOME: path.join(home, "cache"),
        XDG_DATA_HOME: path.join(home, "data"),
        XDG_STATE_HOME: path.join(home, "state"),
        R3_UPDATE_SMOKE: "1",
      };
      const child = yield* start(bundle.executable, [], {
        cwd: home,
        env,
        isolated: true,
        inherit: true,
      });
      yield* Effect.addFinalizer(() => stopProcessTree(child.pid));
      const health = yield* Effect.raceFirst(
        waitFor(
          backendHealth(path.join(home, ".r3-code", "userdata"), bundle),
          "120 seconds",
          "R3 smoke health check",
        ),
        child.exitCode.pipe(
          Effect.flatMap((code) => Effect.fail(failure("R3 smoke", `app exited with ${code}`))),
        ),
      );
      if (health.port === OFFICIAL_T3_PORT)
        return yield* failure("R3 smoke isolation", "R3 took official T3 Code's port");
      const leaked = yield* openT3Files(child.pid, realT3);
      if (leaked.length > 0)
        return yield* failure("R3 smoke isolation", `R3 opened ${leaked.slice(0, 5).join(", ")}`);
      yield* Effect.logInfo(`R3 smoke server healthy on port ${health.port}`);
      return health;
    }),
  ).pipe(Effect.exit);
  if (yield* fs.exists(path.join(home, ".t3"))) {
    return yield* failure("R3 smoke isolation", "R3 created a .t3 directory in its home.");
  }
  return yield* result;
});
