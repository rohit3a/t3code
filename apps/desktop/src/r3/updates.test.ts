import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopUpdatePolicy from "../updates/DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import { makeHarness } from "../updates/updatesTestHarness.ts";
import { R3_RELEASES_PAGE, r3UpdatesUnavailableReason } from "./updates.ts";

const r3Feed = (channel: "latest" | "nightly") =>
  `provider: github\nowner: rohit3a\nrepo: r3-code-releases\nchannel: ${channel}\nupdaterCacheDirName: r3code-updater\n`;
const officialFeed = "provider: github\nowner: pingdotgg\nrepo: t3code\n";

describe("R3 updates on Windows", () => {
  it("names the releases page only where R3 has no feed", () => {
    assert.include(r3UpdatesUnavailableReason("win32") ?? "", R3_RELEASES_PAGE);
    assert.isNull(r3UpdatesUnavailableReason("darwin"));
    assert.isNull(r3UpdatesUnavailableReason("linux"));
  });

  it.effect("never follows a feed, T3 Code's or R3's, and never checks", () =>
    Effect.gen(function* () {
      const feeds = [undefined, officialFeed, r3Feed("nightly"), r3Feed("latest")];
      const policies = [
        DesktopUpdatePolicy.unmanagedUpdatePolicy,
        {
          ...DesktopUpdatePolicy.unmanagedUpdatePolicy,
          feedUrl: "https://updates.example.com/t3code",
        },
      ];
      for (const appUpdateYml of feeds) {
        for (const policy of policies) {
          const harness = makeHarness({
            platform: "win32",
            // The harness turns mock updates on; R3 must ignore them too.
            env: { T3CODE_APP_FLAVOR: "r3" },
            appVersion: "1.2.3-nightly.20261127.5.r3.1",
            policy,
            ...(appUpdateYml === undefined ? {} : { appUpdateYml }),
          });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              const desktopState = yield* DesktopState.DesktopState;
              yield* updates.configure;
              yield* TestClock.adjust("2 hours");
              const state = yield* updates.getState;
              assert.equal(state.status, "disabled");
              assert.isFalse(state.enabled);
              assert.include(state.message ?? "", R3_RELEASES_PAGE);
              assert.isFalse((yield* updates.check("menu")).checked);
              assert.isFalse(yield* Ref.get(desktopState.canInstallUpdates));
              assert.equal(harness.checkCount(), 0);
              assert.deepEqual(harness.feedUrls(), []);
              assert.equal(harness.listenerCount(), 0);
            }),
          ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
        }
      }
    }),
  );

  it.effect("keeps official T3 Code's Windows updater on its own feed", () => {
    const harness = makeHarness({ platform: "win32", appUpdateYml: officialFeed });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.notEqual((yield* updates.getState).status, "disabled");
      }),
    ).pipe(Effect.provide(harness.layer));
  });
});
