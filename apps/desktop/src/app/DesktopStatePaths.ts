import * as Option from "effect/Option";

import { isOfficialT3Home } from "../r3/stateHome.ts";

const DESKTOP_APP_FLAVORS = ["standard", "r3"] as const;
export type DesktopAppFlavor = (typeof DESKTOP_APP_FLAVORS)[number];

export function normalizeDesktopAppFlavor(value: string | null | undefined): DesktopAppFlavor {
  const normalized = value?.trim().toLowerCase();
  return normalized === "r3" || normalized === "bots" ? "r3" : "standard";
}

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(t3Home: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(t3Home)) {
    return Option.none();
  }
  const trimmed = t3Home.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
  readonly appFlavor?: DesktopAppFlavor;
}): string {
  const officialHome = input.joinPath(input.homeDirectory, ".t3");
  // T3 Code exports its T3CODE_HOME to its terminals and agents, so R3 launched from one of them
  // would inherit T3 Code's data directory. R3 never uses it.
  const configured = Option.filter(
    normalizeConfiguredBaseDir(input.t3Home),
    (dir) => input.appFlavor !== "r3" || !isOfficialT3Home(dir, officialHome),
  );
  return Option.getOrElse(configured, () =>
    input.appFlavor === "r3" ? input.joinPath(input.homeDirectory, ".r3-code") : officialHome,
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.t3Home));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
