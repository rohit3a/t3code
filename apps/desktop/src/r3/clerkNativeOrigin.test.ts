import { assert, describe, it } from "@effect/vitest";

import { stripDesktopOriginHeaders } from "../window/RemoteRequestHeaders.ts";
import { r3ClerkCorsHeaders, type R3ClerkNativeOriginPolicy } from "./clerkNativeOrigin.ts";

const policy: R3ClerkNativeOriginPolicy = {
  desktopOrigin: "r3code://app",
  mainWebContentsId: 7,
  clerkFrontendApiHostname: "clerk.t3.codes",
};

const clerkRequest = {
  url: "https://clerk.t3.codes/v1/client?_is_native=1",
  webContentsId: 7,
  frame: { parent: null },
  requestHeaders: {
    Origin: "r3code://app",
    "Sec-Fetch-Mode": "cors",
    Authorization: "Bearer client",
  },
};

describe("R3 Clerk native origin", () => {
  it("sends R3's Clerk requests without an Origin, as T3's native clients do", () => {
    const headers = stripDesktopOriginHeaders(
      { ...policy, isDevelopment: false, clerkAsNativeClient: true },
      clerkRequest,
    );
    assert.deepStrictEqual(headers, { Authorization: "Bearer client" });
  });

  it("keeps T3 Code's own Origin on its Clerk requests", () => {
    const headers = stripDesktopOriginHeaders(
      { ...policy, desktopOrigin: "t3code://app", isDevelopment: false },
      {
        ...clerkRequest,
        requestHeaders: { ...clerkRequest.requestHeaders, Origin: "t3code://app" },
      },
    );
    assert.strictEqual(headers, undefined);
  });

  it("lets the main window read Clerk's answer and its client token", () => {
    const headers = r3ClerkCorsHeaders(
      policy,
      {
        url: clerkRequest.url,
        method: "POST",
        webContentsId: 7,
        responseHeaders: {
          "access-control-allow-credentials": ["true"],
          "access-control-expose-headers": ["Authorization"],
        },
      },
      undefined,
    );
    assert.deepStrictEqual(headers, {
      "access-control-expose-headers": ["Authorization"],
      "Access-Control-Allow-Origin": ["r3code://app"],
      "Access-Control-Allow-Credentials": ["true"],
    });
  });

  it("answers the preflight with the headers the renderer asked for", () => {
    const headers = r3ClerkCorsHeaders(
      policy,
      { url: clerkRequest.url, method: "OPTIONS", webContentsId: 7, responseHeaders: {} },
      "authorization,content-type",
    );
    assert.deepStrictEqual(headers?.["Access-Control-Allow-Headers"], [
      "authorization,content-type",
    ]);
    assert.deepStrictEqual(headers?.["Access-Control-Allow-Origin"], ["r3code://app"]);
  });

  it("leaves other windows and other hosts alone", () => {
    const response = { method: "GET", responseHeaders: {} };
    assert.strictEqual(
      r3ClerkCorsHeaders(
        policy,
        { ...response, url: clerkRequest.url, webContentsId: 8 },
        undefined,
      ),
      undefined,
    );
    assert.strictEqual(
      r3ClerkCorsHeaders(
        policy,
        { ...response, url: "https://relay.t3.codes/v1", webContentsId: 7 },
        undefined,
      ),
      undefined,
    );
  });
});
