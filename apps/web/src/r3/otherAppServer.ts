import { APP_VERSION } from "~/branding";

const R3_VERSION = /[.-]r3\.[1-9]\d*$/;

/**
 * R3 and official T3 Code share a T3 Connect account, so each lists the other's servers. Neither
 * can install the other's releases, so such a server is never behind this app and never updated.
 */
export function isOtherAppServer(
  serverVersion: string | null | undefined,
  appVersion: string = APP_VERSION,
): boolean {
  const server = serverVersion?.trim();
  if (!server) return false;
  return R3_VERSION.test(server) !== R3_VERSION.test(appVersion.trim());
}
