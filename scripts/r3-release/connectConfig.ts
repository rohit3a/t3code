import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { failure } from "../r3-update/io.ts";

/** The public settings T3 Connect needs at build time: Clerk sign-in and the relay. */
export const R3_CONNECT_KEYS = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
] as const;

/**
 * T3 Connect's settings from upstream's `.env.example`, which carries the public identifiers
 * official builds bake in. Reading them from the source tree keeps R3 on whatever upstream ships.
 * Returns the missing keys instead when the file no longer sets one.
 */
export function parseConnectConfig(
  envExample: string,
): { readonly env: Readonly<Record<string, string>> } | { readonly missing: string[] } {
  const values = new Map<string, string>();
  for (const line of envExample.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(\S+)\s*$/.exec(line);
    if (match?.[1] && match[2]) values.set(match[1], match[2]);
  }
  const missing = R3_CONNECT_KEYS.filter((key) => !values.get(key));
  if (missing.length > 0) return { missing };
  return { env: Object.fromEntries(R3_CONNECT_KEYS.map((key) => [key, values.get(key)!])) };
}

/** The T3 Connect build settings for the source tree at `source`; a release never ships without. */
export const connectBuildEnv = Effect.fn("r3Release.connectBuildEnv")(function* (source: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(source, ".env.example");
  const text = yield* fs
    .readFileString(file)
    .pipe(Effect.mapError(() => failure("read T3 Connect settings", `${file} is missing`)));
  const parsed = parseConnectConfig(text);
  if ("missing" in parsed)
    return yield* failure(
      "read T3 Connect settings",
      `${file} no longer sets ${parsed.missing.join(", ")}`,
    );
  return parsed.env;
});
