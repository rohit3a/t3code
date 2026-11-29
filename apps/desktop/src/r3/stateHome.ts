// @effect-diagnostics nodeBuiltinImport:off - the desktop resolves its base directory synchronously while building its environment.
import * as NodeFS from "node:fs";

import type { DesktopAppFlavor } from "../app/DesktopStatePaths.ts";

/** A drive-letter, UNC or extended-length path: Windows spells one directory many ways. */
const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/;

/** The path's segments with `.`, `..` and repeated or trailing separators resolved away. */
function segments(value: string, windows: boolean): ReadonlyArray<string> {
  const unified = windows ? value.replace(/^\\\\\?\\/, "").replaceAll("\\", "/") : value;
  const resolved: string[] = [];
  for (const segment of unified.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") resolved.pop();
    else resolved.push(windows ? segment.toLowerCase() : segment);
  }
  return resolved;
}

/**
 * Whether `dir` names official T3 Code's home, `officialHome`. T3 Code exports its T3CODE_HOME
 * to its terminals and agents, so R3 started from one inherits it; on Windows the inherited value
 * may differ from R3's own spelling in case, separators or a trailing separator, start with an
 * unexpanded `~`, or be a symlink to it.
 */
export function isOfficialT3Home(dir: string, officialHome: string): boolean {
  const windows = WINDOWS_PATH.test(officialHome);
  const same = (a: string, b: string) => {
    const left = segments(a, windows);
    const right = segments(b, windows);
    return left.length === right.length && left.every((segment, index) => segment === right[index]);
  };
  const named = expandHome(dir.trim(), officialHome);
  if (same(named, officialHome)) return true;
  // A symlink can name T3 Code's home too, either way round.
  const real = (value: string) => {
    try {
      return NodeFS.realpathSync.native(value);
    } catch {
      return null;
    }
  };
  const realDir = real(named);
  const realOfficial = real(officialHome);
  return realDir !== null && realOfficial !== null && same(realDir, realOfficial);
}

/** A leading `~` is the user's home: the folder `officialHome` (`<home>/.t3`) sits in. */
function expandHome(dir: string, officialHome: string): string {
  if (dir !== "~" && !/^~[\\/]/.test(dir)) return dir;
  const home = officialHome.replace(/[\\/]+[^\\/]+[\\/]*$/, "");
  // The server expands `~\` like `~/` on every platform.
  return dir === "~" ? home : `${home}/${dir.slice(2)}`;
}

/**
 * The server prefers T3CODE_HOME to the desktop's bootstrap home, so an inherited T3 Code home the
 * desktop ignored would still reach R3's backend. Whenever one is set, R3 hands its backend the
 * home it resolved under that name instead, which keeps the two on the same state directory.
 */
export const r3BackendHomeEnv = (
  flavor: DesktopAppFlavor,
  inheritedHome: string | undefined,
  baseDir: string,
): { readonly T3CODE_HOME?: string } =>
  flavor === "r3" && inheritedHome?.trim() ? { T3CODE_HOME: baseDir } : {};
