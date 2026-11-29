// @effect-diagnostics nodeBuiltinImport:off - Derives electron-builder's NSIS GUIDs the way it does.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { createBuildConfig } from "../build-desktop-artifact.ts";
import { planR3Release } from "./model.ts";
import { uninstallerPath, windowsOutputProblem } from "./windows.ts";
import { R3_WINDOWS_NSIS_GUID, T3_WINDOWS_NSIS_GUID } from "./windowsIdentity.ts";

const plan = planR3Release("v0.1.14-nightly.20261127.5359.r3.1")!;

/** RFC 4122 UUID v5, which electron-builder derives an NSIS GUID with from the appId. */
const uuidV5 = (name: string, namespace: string) => {
  const hash = NodeCrypto.createHash("sha1")
    .update(Buffer.from(namespace.replaceAll("-", ""), "hex"))
    .update(name)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const ELECTRON_BUILDER_NAMESPACE = "50e065bc-3134-11e6-9bab-38c9862bdaf3";

const windowsConfig = (flavor: "r3" | "standard", version = plan.version) =>
  createBuildConfig(
    "win",
    "nsis",
    version,
    false,
    false,
    undefined,
    undefined,
    false,
    "x64",
    flavor,
  );

describe("R3 Windows installer identity", () => {
  it("pins the GUIDs electron-builder derives from each app's id", () => {
    assert.equal(uuidV5("com.rohit3a.r3code", ELECTRON_BUILDER_NAMESPACE), R3_WINDOWS_NSIS_GUID);
    assert.equal(uuidV5("com.t3tools.t3code", ELECTRON_BUILDER_NAMESPACE), T3_WINDOWS_NSIS_GUID);
    assert.notEqual(R3_WINDOWS_NSIS_GUID, T3_WINDOWS_NSIS_GUID);
  });

  it.effect("installs into its own folder under its own name, with no feed or blockmap", () =>
    Effect.gen(function* () {
      const r3 = yield* windowsConfig("r3");
      assert.equal(r3.appId, "com.rohit3a.r3code");
      assert.equal(r3.productName, "R3 Code");
      assert.equal(r3.artifactName, "R3-Code-${version}-${arch}.${ext}");
      // The per-user NSIS folder, `Programs\<name>`, comes from the package name.
      assert.deepEqual(r3.extraMetadata, { name: "r3code" });
      assert.deepEqual(r3.nsis, {
        include: "apps/desktop/resources/installer.nsh",
        guid: R3_WINDOWS_NSIS_GUID,
        differentialPackage: false,
      });
      assert.isNull(r3.publish);
      assert.isNull(r3.afterPack);
      assert.notInclude(JSON.stringify(r3), "t3code://");

      const official = yield* windowsConfig("standard", "1.2.3");
      assert.equal(official.appId, "com.t3tools.t3code");
      assert.isUndefined(official.extraMetadata);
      assert.notProperty(official.nsis as object, "guid");
      assert.match(String(official.afterPack), /prepare-server-compile-cache\.cjs$/);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("accepts only the planned installer, without a feed or blockmap", () => {
    const installer = plan.windowsInstaller;
    assert.equal(installer, "R3-Code-0.1.14-nightly.20261127.5359.r3.1-x64.exe");
    assert.isUndefined(
      windowsOutputProblem([installer, "builder-debug.yml", "builder-effective-config.yaml"], plan),
    );
    assert.match(windowsOutputProblem([], plan) ?? "", /is missing/);
    assert.match(windowsOutputProblem([installer, "nightly.yml"], plan) ?? "", /updater feed/);
    assert.match(windowsOutputProblem([installer, "latest.yml"], plan) ?? "", /updater feed/);
    assert.match(
      windowsOutputProblem([installer, `${installer}.blockmap`], plan) ?? "",
      /differential-update/,
    );
    assert.match(
      windowsOutputProblem([installer, "T3-Code-0.1.14-x64.exe"], plan) ?? "",
      /not the planned installer/,
    );
  });

  it("finds the uninstaller an NSIS uninstall entry runs", () => {
    assert.equal(
      uninstallerPath(
        '"C:\\Users\\a\\AppData\\Local\\Programs\\r3code\\Uninstall R3 Code.exe" /currentuser',
      ),
      "C:\\Users\\a\\AppData\\Local\\Programs\\r3code\\Uninstall R3 Code.exe",
    );
    assert.isUndefined(uninstallerPath("C:\\unquoted.exe"));
  });
});
