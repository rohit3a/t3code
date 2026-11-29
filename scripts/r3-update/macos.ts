import { extractFile, uncache } from "@electron/asar";
import Plist from "plist";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { command, failure, run, start, waitFor, withDatabase } from "./io.ts";
import { R3_BUNDLE_ID, R3_SCHEME } from "./model.ts";
import { readRuntime, serverHealth } from "./server.ts";

const BundlePlist = Schema.Struct({
  CFBundleIdentifier: Schema.Literal(R3_BUNDLE_ID),
  CFBundleShortVersionString: Schema.String,
  CFBundleExecutable: Schema.String,
  CFBundleURLTypes: Schema.Array(
    Schema.Struct({ CFBundleURLSchemes: Schema.Array(Schema.String) }),
  ),
});
const BundleManifest = Schema.Struct({
  version: Schema.String,
  t3codeAppFlavor: Schema.Literal("r3"),
  t3codeCommitHash: Schema.String,
});

/**
 * @electron/asar caches each archive's header by path. A swap or restore puts a different archive
 * at the same path, and a stale header reads garbage from it, so drop the cache first.
 */
export const readAsarFile = (archive: string, file: string) => {
  uncache(archive);
  return extractFile(archive, file).toString();
};

export const inspectBundle = Effect.fn("r3Update.inspectBundle")(function* (bundle: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* fs.realPath(bundle)) !== bundle) {
    return yield* failure("verify R3 app path", bundle);
  }
  const raw = yield* fs.readFileString(path.join(bundle, "Contents", "Info.plist"));
  const plist = yield* Effect.try({
    try: () => Plist.parse(raw),
    catch: (cause) => failure("parse R3 Info.plist", cause),
  }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(BundlePlist)));
  const schemes = plist.CFBundleURLTypes.flatMap((entry) => entry.CFBundleURLSchemes);
  if (
    schemes.length !== 1 ||
    schemes[0] !== R3_SCHEME ||
    !/^[\w .()-]+$/.test(plist.CFBundleExecutable)
  ) {
    return yield* failure("verify R3 scheme and executable", bundle);
  }
  const archive = path.join(bundle, "Contents", "Resources", "app.asar");
  const manifest = yield* Effect.try({
    try: () => readAsarFile(archive, "package.json"),
    catch: (cause) => failure("read packaged R3 manifest", cause),
  }).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(BundleManifest))));
  if (manifest.version !== plist.CFBundleShortVersionString) {
    return yield* failure("verify R3 version", `${manifest.version} differs from Info.plist`);
  }
  return {
    bundle,
    version: manifest.version,
    commit: manifest.t3codeCommitHash,
    executable: path.join(bundle, "Contents", "MacOS", plist.CFBundleExecutable),
  };
});
export type Bundle = Effect.Success<ReturnType<typeof inspectBundle>>;

export const mountDmg = Effect.fn("r3Update.mountDmg")(function* (dmg: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mount = yield* fs.makeTempDirectoryScoped({ prefix: "r3-update-mount-" });
  yield* command("/usr/bin/hdiutil", ["verify", dmg]);
  yield* Effect.acquireRelease(
    command("/usr/bin/hdiutil", [
      "attach",
      "-readonly",
      "-nobrowse",
      "-noautoopen",
      "-mountpoint",
      mount,
      dmg,
    ]),
    () =>
      command("/usr/bin/hdiutil", ["detach", mount]).pipe(
        Effect.retry({ times: 5, schedule: Schedule.spaced("2 seconds") }),
        Effect.catch(() => command("/usr/bin/hdiutil", ["detach", "-force", mount])),
        Effect.ignore({ log: true }),
      ),
  );
  const apps = (yield* fs.readDirectory(mount)).filter((name) => name.endsWith(".app"));
  if (apps.length !== 1 || apps[0] === undefined) {
    return yield* failure("find R3 in DMG", `expected one app in ${dmg}`);
  }
  const bundle = yield* fs.realPath(path.join(mount, apps[0]));
  if (!bundle.startsWith(`${yield* fs.realPath(mount)}/`)) {
    return yield* failure("verify DMG app path", bundle);
  }
  yield* command("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  return yield* inspectBundle(bundle);
});

export { readRuntime };

const ownsServer = (bundle: Bundle) =>
  Effect.fn("r3Update.macOwnsServer")(function* (pid: number) {
    const executable = yield* run("/bin/ps", ["-ww", "-p", String(pid), "-o", "comm="]);
    if (executable.code !== 0) return false;
    if (executable.stdout.trim() === bundle.executable) return true;
    const files = yield* run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"]);
    return files.code === 0 && files.stdout.split("\n").includes(`n${bundle.executable}`);
  });

export const backendHealth = (state: string, bundle: Bundle) =>
  serverHealth(state, bundle.version, ownsServer(bundle));

/** Every process descended from `root`, including it: the app's helpers and its server. */
export const descendantPids = (table: string, root: number) => {
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    children.set(ppid!, [...(children.get(ppid!) ?? []), pid!]);
  }
  const found = [root];
  for (let i = 0; i < found.length; i++) found.push(...(children.get(found[i]!) ?? []));
  return found;
};

/** Paths under `root` in `lsof -Fn` output. */
export const openPathsUnder = (lsofOutput: string, root: string) =>
  lsofOutput
    .split("\n")
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1))
    .filter((file) => file === root || file.startsWith(`${root}/`));

/**
 * The official app keeps writing to the real `~/.t3`, so the smoke test cannot diff it. It
 * checks instead that no process of the smoke launch holds a file there.
 */
const openT3Files = Effect.fn("r3Update.openT3Files")(function* (root: number, realT3: string) {
  const table = yield* command("/bin/ps", ["-A", "-o", "pid=,ppid="]);
  const pids = descendantPids(table, root);
  const files = yield* run("/usr/sbin/lsof", ["-n", "-P", "-p", pids.join(","), "-Fn"]);
  return openPathsUnder(files.stdout, realT3);
});

/**
 * Electron's helpers and the server outlive a signal to the main process for a while and keep
 * files on the mounted DMG open, so the smoke launch stops its whole tree before unmounting.
 */
const stopProcessTree = Effect.fn("r3Update.stopProcessTree")(
  function* (root: number) {
    const pids = descendantPids(yield* command("/bin/ps", ["-A", "-o", "pid=,ppid="]), root).map(
      String,
    );
    yield* run("/bin/kill", ["-TERM", ...pids]);
    const exited = run("/bin/ps", ["-p", pids.join(","), "-o", "pid="]).pipe(
      Effect.map((result) => (result.stdout.trim() === "" ? true : undefined)),
    );
    yield* waitFor(exited, "20 seconds", "stop R3 smoke processes").pipe(
      Effect.catch(() =>
        run("/bin/kill", ["-KILL", ...pids]).pipe(
          Effect.andThen(waitFor(exited, "10 seconds", "kill R3 smoke processes")),
        ),
      ),
    );
  },
  Effect.ignore({ log: true }),
);

export const smokeTest = Effect.fn("r3Update.smokeTest")(function* (
  bundle: Bundle,
  realHome: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "r3-update-smoke-" });
  const home = yield* fs.realPath(dir);
  const realT3 = path.join(realHome, ".t3");
  const env = {
    HOME: home,
    USER: (yield* HostProcess.Environment).USER,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    SHELL: "/bin/sh",
    TMPDIR: home,
    CFFIXED_USER_HOME: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_DATA_HOME: path.join(home, "data"),
    R3_UPDATE_SMOKE: "1",
  };
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      // Its home has no keychain, so a real one would make macOS ask the user to create one.
      const child = yield* start(bundle.executable, ["--use-mock-keychain"], {
        cwd: home,
        env,
        isolated: true,
        inherit: true,
      });
      yield* Effect.addFinalizer(() => stopProcessTree(child.pid));
      yield* Effect.raceFirst(
        waitFor(
          backendHealth(path.join(home, ".r3-code", "userdata"), bundle),
          "120 seconds",
          "R3 smoke health check",
        ),
        child.exitCode.pipe(
          Effect.flatMap((code) => Effect.fail(failure("R3 smoke", `app exited with ${code}`))),
        ),
      );
      const leaked = yield* openT3Files(child.pid, realT3);
      if (leaked.length > 0)
        return yield* failure("R3 smoke isolation", `R3 opened ${leaked.slice(0, 5).join(", ")}`);
    }),
  ).pipe(Effect.exit);
  if (yield* fs.exists(path.join(home, ".t3"))) {
    return yield* failure("R3 smoke isolation", "R3 created a .t3 directory in its home.");
  }
  return yield* result;
});

const jxa = `
ObjC.import('AppKit')
function run(argv) {
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('${R3_BUNDLE_ID}')
  const target = apps.js.filter(app => ObjC.unwrap(app.bundleURL.path) === argv[1])
  if (argv[0] === 'quit') target.forEach(app => app.terminate)
  return String(target.length)
}
`;

export const appCount = (bundle: string, action: "count" | "quit" = "count") =>
  command("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa, action, bundle]).pipe(
    Effect.flatMap((value) =>
      /^\d+$/.test(value)
        ? Effect.succeed(Number(value))
        : Effect.fail(failure("locate running R3 app", value)),
    ),
  );

export const quitApp = Effect.fn("r3Update.quitApp")(function* (bundle: string, state: string) {
  yield* appCount(bundle, "quit");
  yield* waitFor(
    Effect.gen(function* () {
      if ((yield* appCount(bundle)) !== 0) return undefined;
      const runtime = yield* readRuntime(state);
      if (runtime === undefined) return true;
      const live = yield* run("/bin/ps", ["-p", String(runtime.pid), "-o", "pid="]);
      return live.code === 0 ? undefined : true;
    }),
    "45 seconds",
    "wait for R3 desktop and server to exit",
  );
});

export const openApp = (bundle: string, home: string) =>
  command("/usr/bin/open", [
    "-g",
    "-a",
    bundle,
    "--env",
    `T3CODE_HOME=${home}`,
    "--env",
    "T3CODE_APP_FLAVOR=r3",
    "--env",
    "R3_UPDATE_SMOKE=",
    "--env",
    "R3_BACKGROUND_LAUNCH=1",
  ]);

export const legacyIdle = Effect.fn("r3Update.legacyIdle")(function* (
  stateDb: string,
  botsDb: string,
) {
  const stateIdle = yield* withDatabase(
    stateDb,
    (db) =>
      db
        .prepare(`
        SELECT NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs
          WHERE status IN ('preparing','queued','starting','running','waiting')
          UNION ALL SELECT 1 FROM orchestration_v2_projection_provider_turns
          WHERE status IN ('pending','running')
          UNION ALL SELECT 1 FROM orchestration_v2_projection_runtime_requests
          WHERE status = 'pending'
          UNION ALL SELECT 1 FROM orchestration_v2_projection_threads
          WHERE json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
        ) AS idle
      `)
        .get()?.idle === 1,
  );
  return (
    stateIdle &&
    (yield* withDatabase(
      botsDb,
      (db) =>
        db
          .prepare(`
        SELECT NOT EXISTS (
          SELECT 1 FROM bot_handoffs WHERE status IN ('pending','working')
          UNION ALL SELECT 1 FROM bot_inbox_items
          WHERE status = 'pending' AND kind IN ('permission_approval','user_question')
        ) AS idle
      `)
          .get()?.idle === 1,
    ))
  );
});

export const migrationLedger = (file: string) =>
  withDatabase(file, (db) =>
    JSON.stringify(
      db
        .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
        .all(),
    ),
  );

/** bots.sqlite has no migration ledger (its tables are created idempotently), so its schema
 * DDL stands in: an older build reads the live file only when the DDL is unchanged. */
export const schemaFingerprint = (file: string) =>
  withDatabase(file, (db) =>
    JSON.stringify(
      db
        .prepare(
          "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
        )
        .all(),
    ),
  );
