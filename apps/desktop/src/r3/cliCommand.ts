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
 * symlink that leads to this app's launcher. T3 Code's command and anything else stay.
 */
const removeOlderR3Links = Effect.fn("R3CliCommand.removeOlderLinks")(function* (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = environment.path;
  const launcher = DesktopCliShim.launcherPath(environment);
  const realLauncher = yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => launcher));
  for (const directory of linkDirectories(environment.homeDirectory, environment.platform)) {
    const link = path.join(directory, "t3");
    const target = yield* fs.readLink(link).pipe(Effect.orElseSucceed(() => null));
    if (target === null) continue;
    const leadsTo = path.resolve(directory, target);
    const real = yield* fs.realPath(link).pipe(Effect.orElseSucceed(() => leadsTo));
    if (leadsTo !== launcher && real !== realLauncher) continue;
    yield* fs.remove(link).pipe(
      Effect.tap(() => Effect.logInfo("removed the t3 command an older R3 build added", { link })),
      Effect.catchCause((cause) =>
        Effect.logWarning("could not remove R3's t3 link", { link, cause }),
      ),
    );
  }
});

/** The command service for an R3 build, which never adds a command to PATH. */
export const r3OffPathCliCommand = Effect.fn("R3CliCommand.make")(function* <E>(
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  fail: (message: string) => E,
) {
  const fs = yield* FileSystem.FileSystem;
  const refuse = Effect.fail(
    fail("R3 Code does not add a command to your PATH, so `t3` stays T3 Code's."),
  );
  return {
    state: Effect.succeed(offPath),
    install: refuse,
    uninstall: Effect.succeed(offPath),
    addToPath: refuse,
    installOnFirstLaunch: removeOlderR3Links(environment).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    ),
  };
});
