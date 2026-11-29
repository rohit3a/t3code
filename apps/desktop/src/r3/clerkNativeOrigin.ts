import type * as Electron from "electron";

/**
 * R3 reaches T3 Connect's Clerk as a native client, without an Origin: Clerk allows only official
 * T3 Code's `t3code://app`, and R3 never poses as it. Clerk then omits CORS headers, so R3 adds
 * them to the main window's own Clerk responses.
 */
export interface R3ClerkNativeOriginPolicy {
  readonly desktopOrigin: string;
  readonly mainWebContentsId: number;
  readonly clerkFrontendApiHostname: string;
}

const isClerkUrl = (url: string, hostname: string) =>
  URL.parse(url)?.hostname.toLowerCase() === hostname.toLowerCase();

/** The CORS answer R3's renderer needs for one of its own Clerk requests. */
export function r3ClerkCorsHeaders(
  policy: R3ClerkNativeOriginPolicy,
  details: {
    readonly url: string;
    readonly method: string;
    readonly webContentsId?: number | undefined;
    readonly responseHeaders?: Record<string, Array<string>> | undefined;
  },
  requestedHeaders: string | undefined,
): Record<string, Array<string>> | undefined {
  if (details.webContentsId !== policy.mainWebContentsId) return undefined;
  if (!isClerkUrl(details.url, policy.clerkFrontendApiHostname)) return undefined;
  const headers: Record<string, Array<string>> = {};
  for (const [name, value] of Object.entries(details.responseHeaders ?? {})) {
    if (!name.toLowerCase().startsWith("access-control-allow-")) headers[name] = value;
  }
  headers["Access-Control-Allow-Origin"] = [policy.desktopOrigin];
  headers["Access-Control-Allow-Credentials"] = ["true"];
  if (details.method === "OPTIONS") {
    headers["Access-Control-Allow-Methods"] = ["GET, POST, PATCH, PUT, DELETE"];
    if (requestedHeaders) headers["Access-Control-Allow-Headers"] = [requestedHeaders];
  }
  return headers;
}

/**
 * Answers CORS for the main window's Clerk requests. Electron keeps one listener per event, so the
 * caller's request-header listener passes each request to `noteRequest`.
 */
export function installR3ClerkCors(
  session: Pick<Electron.Session, "webRequest">,
  policy: R3ClerkNativeOriginPolicy,
): {
  readonly noteRequest: (details: {
    readonly id: number;
    readonly url: string;
    readonly requestHeaders: Record<string, string>;
  }) => void;
  readonly detach: () => void;
} {
  const requestedHeaders = new Map<number, string>();
  session.webRequest.onHeadersReceived(
    { urls: [`https://${policy.clerkFrontendApiHostname}/*`] },
    (details, callback) => {
      const requested = requestedHeaders.get(details.id);
      requestedHeaders.delete(details.id);
      const responseHeaders = r3ClerkCorsHeaders(policy, details, requested);
      if (responseHeaders === undefined) callback({});
      else callback({ responseHeaders });
    },
  );
  return {
    noteRequest: (details) => {
      if (!isClerkUrl(details.url, policy.clerkFrontendApiHostname)) return;
      for (const [name, value] of Object.entries(details.requestHeaders)) {
        if (name.toLowerCase() === "access-control-request-headers") {
          requestedHeaders.set(details.id, value);
        }
      }
    },
    detach: () => {
      requestedHeaders.clear();
      session.webRequest.onHeadersReceived(null);
    },
  };
}
