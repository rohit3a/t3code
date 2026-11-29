// @effect-diagnostics nodeBuiltinImport:off - The test reads the repository's real .env.example.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import { parseConnectConfig, R3_CONNECT_KEYS } from "./connectConfig.ts";

const example = `# Optional: T3 Connect source builds
T3CODE_CLERK_PUBLISHABLE_KEY=pk_live_example
T3CODE_CLERK_JWT_TEMPLATE=t3-relay
T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=client
# T3CODE_APPLE_TEAM_ID=ABC1234567
T3CODE_RELAY_URL=https://relay.example.test
# T3CODE_MOBILE_OTLP_TRACES_TOKEN=xaat-...
`;

describe("parseConnectConfig", () => {
  it("takes only T3 Connect's public settings and skips commented lines", () => {
    expect(parseConnectConfig(example)).toEqual({
      env: {
        T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_example",
        T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
        T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client",
        T3CODE_RELAY_URL: "https://relay.example.test",
      },
    });
  });

  it("names every setting upstream stopped providing", () => {
    expect(parseConnectConfig(example.replace("T3CODE_RELAY_URL=", "# T3CODE_RELAY_URL="))).toEqual(
      { missing: ["T3CODE_RELAY_URL"] },
    );
    expect(parseConnectConfig("")).toEqual({ missing: [...R3_CONNECT_KEYS] });
  });

  it("reads the repository's own .env.example", () => {
    const text = NodeFS.readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
    expect(parseConnectConfig(text)).toHaveProperty("env");
  });
});
