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
 * may differ from R3's own spelling in case, separators or a trailing separator.
 */
export function isOfficialT3Home(dir: string, officialHome: string): boolean {
  const windows = WINDOWS_PATH.test(officialHome);
  const left = segments(dir.trim(), windows);
  const right = segments(officialHome, windows);
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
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
