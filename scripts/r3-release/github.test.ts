// @effect-diagnostics nodeBuiltinImport:off - Hashes fixture assets the way GitHub reports them.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import type { Manifest } from "./artifacts.ts";
import {
  draftRelease,
  missingDraftAssets,
  platformSeal,
  publishRelease,
  unpublishableReason,
} from "./github.ts";
import { planR3Release, releaseAssetNames, type R3Platform } from "./model.ts";

const plan = planR3Release("v0.1.14-nightly.20261127.5359.r3.1")!;
const sourceCommit = "c".repeat(40);
const sha256 = (data: string) =>
  `sha256:${NodeCrypto.createHash("sha256").update(data).digest("hex")}`;

const manifestFor = (platform: R3Platform): Manifest => ({
  tag: plan.tag,
  sourceCommit,
  platform,
  assets: releaseAssetNames(plan, platform).map((name) => ({
    name,
    size: Buffer.byteLength(`${platform}:${name}`),
    digest: sha256(`${platform}:${name}`),
  })),
});
const uploaded = (manifest: Manifest) => [
  ...manifest.assets.map((asset) => ({ ...asset, state: "uploaded" })),
  { ...platformSeal(manifest), state: "uploaded" },
];
const draft = (
  assets: ReadonlyArray<{ name: string; size: number; digest: string; state: string }>,
) => ({
  tagName: plan.tag,
  isDraft: true,
  isPrerelease: true,
  body: `<!-- r3-source: ${sourceCommit} -->`,
  url: "https://example.test/draft",
  assets,
});
const mac = manifestFor("mac");
const linux = manifestFor("linux");
const windows = manifestFor("windows");
const seals = new Map<R3Platform, Manifest>([
  ["mac", mac],
  ["linux", linux],
]);

describe("platform-sealed R3 releases", () => {
  it("lets each platform complete its own set beside the other's", () => {
    const withMac = draft(uploaded(mac));
    assert.deepEqual(missingDraftAssets(withMac, linux, plan), linux.assets);
    assert.deepEqual(missingDraftAssets(draft(uploaded(linux)), linux, plan), []);
    assert.throws(
      () =>
        missingDraftAssets(
          draft([{ ...platformSeal(linux), digest: sha256("other"), state: "uploaded" }]),
          linux,
          plan,
        ),
      /differs/,
    );
    assert.throws(
      () =>
        missingDraftAssets(
          draft([{ name: "notes.txt", size: 1, digest: sha256("x"), state: "uploaded" }]),
          linux,
          plan,
        ),
      /not an R3 release asset/,
    );
  });

  it("publishes only when every platform's sealed set is uploaded", () => {
    const complete = draft([...uploaded(mac), ...uploaded(linux)]);
    assert.isUndefined(unpublishableReason(complete, seals, plan, sourceCommit));
    assert.match(
      unpublishableReason(complete, new Map([["mac", mac]]), plan, sourceCommit) ?? "",
      /linux set is not sealed/,
    );
    const partial = draft([
      ...uploaded(mac),
      ...uploaded(linux).filter(({ name }) => name !== plan.linuxMetadata),
    ]);
    assert.match(
      unpublishableReason(partial, seals, plan, sourceCommit) ?? "",
      /nightly-linux\.yml/,
    );
    assert.match(unpublishableReason(complete, seals, plan, "d".repeat(40)) ?? "", /another build/);
  });

  it("publishes with or without a complete Windows set, never with part of one", () => {
    const required = [...uploaded(mac), ...uploaded(linux)];
    const withWindows = new Map([...seals, ["windows", windows] as const]);
    assert.deepEqual(releaseAssetNames(plan, "windows"), [
      "R3-Code-0.1.14-nightly.20261127.5359.r3.1-x64.exe",
    ]);
    assert.isUndefined(unpublishableReason(draft(required), seals, plan, sourceCommit));
    assert.isUndefined(
      unpublishableReason(
        draft([...required, ...uploaded(windows)]),
        withWindows,
        plan,
        sourceCommit,
      ),
    );
    // The installer without its seal: an interrupted Windows draft step.
    assert.match(
      unpublishableReason(
        draft([
          ...required,
          ...uploaded(windows).filter(({ name }) => name === plan.windowsInstaller),
        ]),
        seals,
        plan,
        sourceCommit,
      ) ?? "",
      /windows set is not sealed/,
    );
    // The seal without the installer it lists.
    assert.match(
      unpublishableReason(
        draft([
          ...required,
          ...uploaded(windows).filter(({ name }) => name !== plan.windowsInstaller),
        ]),
        withWindows,
        plan,
        sourceCommit,
      ) ?? "",
      /x64\.exe is missing/,
    );
    assert.match(
      unpublishableReason(
        draft([...required, ...uploaded(windows)]),
        new Map([...seals, ["windows", { ...windows, sourceCommit: "d".repeat(40) }] as const]),
        plan,
        sourceCommit,
      ) ?? "",
      /windows seal belongs to another build/,
    );
    // Windows never updates itself, so no Windows feed is a release asset.
    for (const feed of ["nightly.yml", "latest.yml", `${plan.windowsInstaller}.blockmap`]) {
      assert.match(
        unpublishableReason(
          draft([...required, { name: feed, size: 1, digest: sha256(feed), state: "uploaded" }]),
          seals,
          plan,
          sourceCommit,
        ) ?? "",
        /not an R3 release asset/,
      );
    }
    // Still required: Windows never stands in for macOS or Linux.
    assert.match(
      unpublishableReason(
        draft([...uploaded(mac), ...uploaded(windows)]),
        new Map([
          ["mac", mac],
          ["windows", windows],
        ]),
        plan,
        sourceCommit,
      ) ?? "",
      /linux set is not sealed/,
    );
  });
});

const fakeGh = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const file = process.env.FAKE_GH_STATE;
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { releases: [], uploads: [] };
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const [group, action, tag] = args;
const release = state.releases.find((entry) => entry.tagName === tag);
if (group === "release" && action === "view") {
  if (!release) { process.stderr.write("release not found\\n"); process.exit(1); }
  const { assets, ...rest } = release;
  process.stdout.write(JSON.stringify({ ...rest, assets: assets.map(({ data, ...asset }) => asset) }));
} else if (group === "release" && action === "create") {
  state.releases.push({ tagName: tag, isDraft: args.includes("--draft"), isPrerelease: args.includes("--prerelease"), url: "https://example.test/" + tag, body: option("--notes"), assets: [] });
  save();
} else if (group === "release" && action === "upload") {
  for (const upload of args.slice(3).filter((arg, index, all) => arg !== "--repo" && all[index - 1] !== "--repo")) {
    const name = path.basename(upload);
    if (process.env.FAKE_GH_FAIL_UPLOAD === name) { save(); process.stderr.write("upload interrupted\\n"); process.exit(1); }
    const data = fs.readFileSync(upload);
    release.assets.push({ name, size: data.length, digest: "sha256:" + crypto.createHash("sha256").update(data).digest("hex"), state: "uploaded", data: data.toString("base64") });
    state.uploads.push(name);
  }
  save();
} else if (group === "release" && action === "download") {
  process.stdout.write(Buffer.from(release.assets.find((asset) => asset.name === option("--pattern")).data, "base64"));
} else if (group === "release" && action === "edit") {
  if (args.includes("--draft=false")) release.isDraft = false;
  save();
} else if (group === "api") {
  process.stdout.write(JSON.stringify([state.releases.map((entry) => ({ tag_name: entry.tagName, draft: entry.isDraft, prerelease: entry.isPrerelease }))]));
} else {
  process.stderr.write("unexpected gh " + args.join(" ") + "\\n");
  process.exit(2);
}
`;

it.effect("a draft interrupted mid-upload cannot be published until both platforms seal", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "r3-release-gh-" });
      const bin = path.join(root, "bin");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(path.join(bin, "gh"), fakeGh);
      yield* fs.chmod(path.join(bin, "gh"), 0o755);
      const state = path.join(root, "state.json");
      const node = path.dirname(yield* HostProcess.ExecutablePath);
      const env = { PATH: `${bin}:${node}:/usr/bin:/bin`, FAKE_GH_STATE: state };
      const outputs = new Map<R3Platform, string>();
      for (const platform of ["mac", "linux", "windows"] as const) {
        const output = path.join(root, platform);
        yield* fs.makeDirectory(output);
        for (const name of releaseAssetNames(plan, platform)) {
          yield* fs.writeFileString(path.join(output, name), `${platform}:${name}`);
        }
        outputs.set(platform, output);
      }
      const draftFor = (manifest: Manifest, extra: Record<string, string> = {}) =>
        draftRelease({
          plan,
          manifest,
          output: outputs.get(manifest.platform ?? "mac")!,
          target: "main",
          notes: undefined,
          env: { ...env, ...extra },
        });
      const uploads = () =>
        fs
          .readFileString(state)
          .pipe(Effect.map((raw) => (JSON.parse(raw) as { uploads: Array<string> }).uploads));

      // Windows only joins a draft that a required platform made.
      const windowsFirst = yield* Effect.result(draftFor(windows));
      assert.isTrue(Result.isFailure(windowsFirst));
      if (Result.isFailure(windowsFirst))
        assert.include(String(windowsFirst.failure), "draft the macOS or Linux set first");

      const interrupted = yield* Effect.result(
        draftFor(linux, { FAKE_GH_FAIL_UPLOAD: plan.linuxMetadata }),
      );
      assert.isTrue(Result.isFailure(interrupted));
      assert.deepEqual(yield* uploads(), [plan.appImage]);
      const early = yield* Effect.result(publishRelease(plan, linux, env));
      assert.isTrue(Result.isFailure(early));
      if (Result.isFailure(early)) assert.include(String(early.failure), "sealed linux assets");

      yield* draftFor(linux);
      assert.deepEqual(yield* uploads(), [
        plan.appImage,
        plan.linuxMetadata,
        "r3-release-linux.json",
      ]);
      const unsealedMac = yield* Effect.result(publishRelease(plan, linux, env));
      assert.isTrue(Result.isFailure(unsealedMac));
      if (Result.isFailure(unsealedMac))
        assert.include(String(unsealedMac.failure), "mac set is not sealed");

      yield* draftFor(mac);
      assert.equal((yield* uploads()).at(-1), "r3-release-mac.json");
      // Rerunning a finished draft step uploads nothing more.
      const before = (yield* uploads()).length;
      yield* draftFor(linux);
      assert.equal((yield* uploads()).length, before);

      // An interrupted Windows step blocks publishing until it is finished.
      const partialWindows = yield* Effect.result(
        draftFor(windows, { FAKE_GH_FAIL_UPLOAD: "r3-release-windows.json" }),
      );
      assert.isTrue(Result.isFailure(partialWindows));
      const blocked = yield* Effect.result(publishRelease(plan, linux, env));
      assert.isTrue(Result.isFailure(blocked));
      if (Result.isFailure(blocked))
        assert.include(String(blocked.failure), "windows set is not sealed");
      yield* draftFor(windows);
      assert.equal((yield* uploads()).at(-1), "r3-release-windows.json");

      const url = yield* publishRelease(plan, linux, env);
      assert.equal(url, `https://example.test/${plan.tag}`);
      const published = JSON.parse(yield* fs.readFileString(state)) as {
        releases: Array<{ isDraft: boolean }>;
      };
      assert.isFalse(published.releases[0]?.isDraft);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
