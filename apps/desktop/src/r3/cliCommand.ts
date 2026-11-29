import type { DesktopCliCommandState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { DesktopAppFlavor } from "../app/DesktopStatePaths.ts";

/**
 * On Windows the command is a folder appended to the user's PATH, and T3 Code appends its own
 * folder with its own `t3.cmd`. Whichever app installed last would then decide what `t3` runs, so
 * R3 never adds its folder: its launcher stays in R3's home, where the backend runs it by path.
 */
export const r3KeepsCliCommandOffPath = (flavor: DesktopAppFlavor, platform: NodeJS.Platform) =>
  flavor === "r3" && platform === "win32";

const offPath: DesktopCliCommandState = {
  supported: false,
  installedPath: null,
  onPath: false,
  launcherPath: null,
};

/** The command service for an R3 build that never touches PATH. */
export const r3OffPathCliCommand = <E>(fail: (message: string) => E) => {
  const refuse = Effect.fail(
    fail("R3 Code on Windows does not add a command to your PATH, so `t3` stays T3 Code's."),
  );
  return {
    state: Effect.succeed(offPath),
    install: refuse,
    uninstall: Effect.succeed(offPath),
    addToPath: refuse,
    installOnFirstLaunch: Effect.void,
  };
};
