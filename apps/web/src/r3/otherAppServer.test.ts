import { EnvironmentId, type ServerSelfUpdateCapability } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectChannelSwitchTargets,
  collectServerUpdateTargets,
  type UpdateEverythingMachine,
} from "../components/sidebar/updateEverything.logic";
import { resolveVersionMismatch } from "../versionSkew";
import { isOtherAppServer } from "./otherAppServer";

const R3 = "0.1.14-nightly.20261128.5413.r3.1";
const T3_NIGHTLY = "0.1.13-nightly.20261125.5258";

function machine(
  id: string,
  serverVersion: string,
  selfUpdate: ServerSelfUpdateCapability,
): UpdateEverythingMachine {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          serverSelfUpdate: selfUpdate,
          ...(selfUpdate === "desktop-managed"
            ? { desktopAppUpdate: true, desktopAppChannelSwitch: true }
            : {}),
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
  };
}

describe("isOtherAppServer", () => {
  it("tells R3 builds from official T3 Code builds", () => {
    expect(isOtherAppServer(T3_NIGHTLY, R3)).toBe(true);
    expect(isOtherAppServer("0.1.13", R3)).toBe(true);
    expect(isOtherAppServer(R3, T3_NIGHTLY)).toBe(true);
    expect(isOtherAppServer("0.1.13-r3.2", R3)).toBe(false);
    expect(isOtherAppServer("0.1.14-nightly.20261127.5359.r3.7", R3)).toBe(false);
    expect(isOtherAppServer(T3_NIGHTLY, "0.1.14-nightly.20261129.5425")).toBe(false);
    expect(isOtherAppServer(undefined, R3)).toBe(false);
  });
});

describe("R3 leaves official T3 Code servers alone", () => {
  it("never reports an official T3 Code server as behind R3", () => {
    expect(resolveVersionMismatch(T3_NIGHTLY, R3)).toBeNull();
    expect(resolveVersionMismatch("0.1.14-nightly.20261127.5359.r3.7", R3)).not.toBeNull();
  });

  it("updates only R3 servers", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("official-service", T3_NIGHTLY, "boot-service"),
        machine("official-desktop", "0.1.14-nightly.20261129.5425", "desktop-managed"),
        machine("r3-service", "0.1.14-nightly.20261127.5359.r3.7", "boot-service"),
      ],
      R3,
    );
    expect(targets.map((target) => target.environmentId)).toEqual(["r3-service"]);
    expect(skipped).toEqual([]);
  });

  it("never moves an official T3 Code server to another track", () => {
    const official = machine("official-desktop", "0.1.13", "desktop-managed");
    const { targets, skipped } = collectChannelSwitchTargets(
      [official, machine("official-service", T3_NIGHTLY, "boot-service")],
      { channel: "latest", version: "0.1.13-r3.2", databaseMigration: undefined },
    );
    expect(targets).toEqual([]);
    expect(skipped).toEqual([]);
  });
});
