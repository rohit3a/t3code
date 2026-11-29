import type { DesktopCliCommandState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as DesktopCliShim from "../app/DesktopCliShim.ts";
import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type { DesktopAppFlavor } from "../app/DesktopStatePaths.ts";

/**
 * T3 Code installs its own `t3` command: a link in ~/.local/bin or ~/bin on macOS and Linux, a
 * folder appended to PATH on Windows. Whichever app installed last would then decide what `t3`
 * runs, so R3 never installs one: its launcher stays in R3's home, where the backend runs it by
 * path.
 */
export const r3KeepsCliCommandOffPath = (flavor: DesktopAppFlavor) => flavor === "r3";

const offPath: DesktopCliCommandState = {
  supported: false,
  installedPath: null,
  onPath: false,
  launcherPath: null,
};

// Where T3 Code's command service links `t3`, including the macOS folders older builds used.
const linkDirectories = (home: string, platform: NodeJS.Platform) =>
  platform === "darwin"
    ? [`${home}/.local/bin`, `${home}/bin`, "/opt/homebrew/bin", "/usr/local/bin"]
    : platform === "win32"
      ? []
      : [`${home}/.local/bin`, `${home}/bin`];

/**
 * Older R3 builds linked `t3` to R3's launcher on macOS and Linux. Removes only such a link: a
 * symlink whose absolute target is this app's launcher, or that resolves to it. T3 Code's
 * command and anything else stay.
 */
const removeOlderR3Links = Effect.fn("R3CliCommand.removeOlderLinks")(function* (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const launcher = DesktopCliShim.launcherPath(environment);
  const realLauncher = yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => null));
  for (const directory of linkDirectories(environment.homeDirectory, environment.platform)) {
    const link = environment.path.join(directory, "t3");
    const target = yield* fs.readLink(link).pipe(Effect.orElseSucceed(() => null));
    if (target === null) continue;
    const real = yield* fs.realPath(link).pipe(Effect.orElseSucceed(() => null));
    const ours = target === launcher || (real !== null && real === realLauncher);
    if (!ours) continue;
    yield* fs.remove(link).pipe(
      Effect.tap(() => Effect.logInfo("removed the t3 command an older R3 build added", { link })),
      Effect.catchCause((cause) =>
        Effect.logWarning("could not remove R3's t3 link", { link, cause }),
      ),
    );
  }
});

/**
 * The command service for an R3 build, which never adds a command to PATH. It removes a link an
 * older R3 build added as it starts, since that needs no shell PATH.
 */
export const r3OffPathCliCommand = Effect.fn("R3CliCommand.make")(function* <E>(
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  fail: (message: string) => E,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* removeOlderR3Links(environment).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  const launcher = DesktopCliShim.launcherPath(environment);
  const refuse = Effect.fail(
    fail("R3 Code does not add a command to your PATH, so `t3` stays T3 Code's."),
  );
  // Recovery screens run the launcher by path when it exists.
  const state = fs.exists(launcher).pipe(
    Effect.orElseSucceed(() => false),
    Effect.map((exists): DesktopCliCommandState => ({
      ...offPath,
      launcherPath: exists ? launcher : null,
    })),
  );
  return {
    state,
    install: refuse,
    uninstall: state,
    addToPath: refuse,
    installOnFirstLaunch: Effect.void,
  };
});
