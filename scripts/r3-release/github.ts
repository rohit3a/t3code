// @effect-diagnostics nodeBuiltinImport:off - Hashes the small platform seals in memory.
import * as NodeCrypto from "node:crypto";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { R3_RELEASE_REPOSITORY } from "@t3tools/shared/r3ReleaseFeed";
import { command, failure, formatJson, run } from "../r3-update/io.ts";
import { Manifest, manifestPlatform } from "./artifacts.ts";
import {
  isOptionalR3Platform,
  planR3Release,
  R3_PLATFORMS,
  releaseAssetNames,
  sealAssetName,
  type R3Platform,
  type R3ReleasePlan,
} from "./model.ts";

const repository = `github.com/${R3_RELEASE_REPOSITORY}`;
const repoArgs = ["--repo", repository];
const Repository = Schema.fromJsonString(
  Schema.Struct({
    visibility: Schema.Literal("PUBLIC"),
    defaultBranchRef: Schema.Struct({ name: Schema.NonEmptyString }),
  }),
);
const Release = Schema.fromJsonString(
  Schema.Struct({
    tagName: Schema.String,
    isDraft: Schema.Boolean,
    isPrerelease: Schema.Boolean,
    url: Schema.String,
    body: Schema.String,
    assets: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        size: Schema.Int,
        // Older GitHub CLIs (such as Ubuntu's apt gh 2.46) leave this out; see findRelease.
        digest: Schema.optionalKey(Schema.NullOr(Schema.String)),
        state: Schema.String,
      }),
    ),
  }),
);
const ReleaseList = Schema.fromJsonString(
  Schema.Array(
    Schema.Array(
      Schema.Struct({
        tag_name: Schema.String,
        draft: Schema.Boolean,
        prerelease: Schema.Boolean,
      }),
    ),
  ),
);
const decodeRepository = Schema.decodeEffect(Repository);
const decodeRelease = Schema.decodeEffect(Release);
const decodeReleaseList = Schema.decodeEffect(ReleaseList);
const decodeSeal = Schema.decodeEffect(Schema.fromJsonString(Manifest));
type GitHubRelease = typeof Release.Type;
type GitHubAsset = GitHubRelease["assets"][number];
const sourceMarker = (manifest: Manifest) => `<!-- r3-source: ${manifest.sourceCommit} -->`;
const sha256 = (contents: string) =>
  `sha256:${NodeCrypto.createHash("sha256").update(contents).digest("hex")}`;

const gh = (env: NodeJS.ProcessEnv, ...args: ReadonlyArray<string>) =>
  command("gh", args, { env, isolated: true });

/**
 * The asset a platform's draft step uploads after every asset it names. A platform set without
 * its seal was interrupted, and publishing refuses it. The bytes depend only on the verified
 * manifest, so rerunning the draft from the same output finds the seal it already uploaded.
 */
export function platformSeal(manifest: Manifest) {
  const platform = manifestPlatform(manifest);
  const contents = `${formatJson({
    tag: manifest.tag,
    sourceCommit: manifest.sourceCommit,
    platform,
    assets: manifest.assets,
  })}\n`;
  return {
    name: sealAssetName(platform),
    contents,
    size: Buffer.byteLength(contents),
    digest: sha256(contents),
  };
}

const knownAssetNames = (plan: R3ReleasePlan) =>
  new Set(
    R3_PLATFORMS.flatMap((platform) => [
      ...releaseAssetNames(plan, platform),
      sealAssetName(platform),
    ]),
  );

const sameAsset = (
  remote: GitHubAsset,
  local: { readonly size: number; readonly digest: string },
) => remote.state === "uploaded" && remote.size === local.size && remote.digest === local.digest;

export const checkReleaseRepository = Effect.fn("r3Release.checkRepository")(function* (
  env: NodeJS.ProcessEnv,
) {
  const raw = yield* gh(
    env,
    "repo",
    "view",
    repository,
    "--json",
    "visibility,defaultBranchRef",
  ).pipe(
    Effect.mapError(() =>
      failure(
        "open R3 releases repository",
        `could not access ${repository}; create it as a public repository with an initial commit and check GitHub CLI authentication`,
      ),
    ),
  );
  const info = yield* decodeRepository(raw).pipe(
    Effect.mapError(() =>
      failure(
        "verify R3 releases repository",
        `${repository} must be public and have a default branch`,
      ),
    ),
  );
  return info.defaultBranchRef.name;
});

const findRelease = Effect.fn("r3Release.findGitHubRelease")(function* (
  tag: string,
  env: NodeJS.ProcessEnv,
) {
  const result = yield* run(
    "gh",
    ["release", "view", tag, ...repoArgs, "--json", "tagName,isDraft,isPrerelease,url,body,assets"],
    { env, isolated: true },
  );
  if (result.code === 0) {
    const release = yield* decodeRelease(result.stdout);
    // Every check here compares digests, so name the fix rather than treat them as missing.
    if (release.assets.some((asset) => !("digest" in asset)))
      return yield* failure(
        "read R3 GitHub release",
        "this GitHub CLI omits release asset digests; install a current gh from https://cli.github.com",
      );
    return release;
  }
  if (result.stderr.trim() === "release not found") return undefined;
  return yield* failure("read R3 GitHub release", result.stderr.trim() || `exit ${result.code}`);
});

/**
 * The assets of `manifest`'s platform still missing from the draft. Any of that platform's assets
 * already there, its seal included, must be the locally verified one. Other platforms' assets are
 * left to their own draft step and to the publish check; an asset no platform names is refused.
 */
export function missingDraftAssets(
  release: GitHubRelease,
  manifest: Manifest,
  plan: R3ReleasePlan,
) {
  if (
    release.tagName !== manifest.tag ||
    release.isPrerelease !== plan.prerelease ||
    !release.body.includes(sourceMarker(manifest))
  ) {
    throw failure("verify R3 release provenance", `${plan.tag} has different release metadata`);
  }
  const known = knownAssetNames(plan);
  const seal = platformSeal(manifest);
  const own = new Set([...releaseAssetNames(plan, manifestPlatform(manifest)), seal.name]);
  for (const remote of release.assets) {
    if (!known.has(remote.name)) {
      throw failure("verify R3 release asset", `${remote.name} is not an R3 release asset`);
    }
    if (!own.has(remote.name)) continue;
    const local =
      remote.name === seal.name ? seal : manifest.assets.find(({ name }) => remote.name === name);
    if (!local || !sameAsset(remote, local)) {
      throw failure(
        "verify R3 release asset",
        `${remote.name} differs from the locally verified asset`,
      );
    }
  }
  return manifest.assets.filter(({ name }) => !release.assets.some((asset) => asset.name === name));
}

const getMissingAssets = (release: GitHubRelease, manifest: Manifest, plan: R3ReleasePlan) =>
  Effect.try({
    try: () => missingDraftAssets(release, manifest, plan),
    catch: (cause) => failure("verify GitHub release", cause),
  });

const isSealed = (release: GitHubRelease, manifest: Manifest) => {
  const seal = platformSeal(manifest);
  return release.assets.some((remote) => remote.name === seal.name && sameAsset(remote, seal));
};

/**
 * Why `release` cannot be published, or undefined once every required platform is sealed and each
 * seal's assets are uploaded with the sealed size and digest. An optional platform may be absent,
 * but any of its assets makes it required. `seals` holds each platform's downloaded seal, already
 * checked against the seal asset's digest.
 */
export function unpublishableReason(
  release: GitHubRelease,
  seals: ReadonlyMap<R3Platform, Manifest>,
  plan: R3ReleasePlan,
  sourceCommit: string,
) {
  const known = knownAssetNames(plan);
  const unknown = release.assets.find((asset) => !known.has(asset.name));
  if (unknown) return `${unknown.name} is not an R3 release asset`;
  for (const platform of R3_PLATFORMS) {
    const seal = seals.get(platform);
    if (!seal && isOptionalR3Platform(platform)) {
      const names = new Set([...releaseAssetNames(plan, platform), sealAssetName(platform)]);
      const partial = release.assets.find(({ name }) => names.has(name));
      if (!partial) continue;
      return `the ${platform} set is not sealed (${partial.name} is there); finish its --draft step or delete its assets on GitHub`;
    }
    if (!seal) return `the ${platform} set is not sealed; finish its --draft step first`;
    if (
      seal.tag !== plan.tag ||
      manifestPlatform(seal) !== platform ||
      seal.sourceCommit !== sourceCommit
    ) {
      return `the ${platform} seal belongs to another build`;
    }
    const names = seal.assets.map(({ name }) => name);
    const expected = releaseAssetNames(plan, platform);
    if (names.length !== expected.length || expected.some((name) => !names.includes(name))) {
      return `the ${platform} seal lists unexpected assets`;
    }
    for (const asset of seal.assets) {
      const remote = release.assets.find(({ name }) => name === asset.name);
      if (!remote || !sameAsset(remote, asset)) {
        return `${asset.name} is missing or differs from the sealed ${platform} build`;
      }
    }
  }
  return undefined;
}

const readSeals = Effect.fn("r3Release.readSeals")(function* (
  release: GitHubRelease,
  env: NodeJS.ProcessEnv,
) {
  const seals = new Map<R3Platform, Manifest>();
  for (const platform of R3_PLATFORMS) {
    const asset = release.assets.find(({ name }) => name === sealAssetName(platform));
    if (asset?.state !== "uploaded") continue;
    const download = yield* run(
      "gh",
      [
        "release",
        "download",
        release.tagName,
        ...repoArgs,
        "--pattern",
        asset.name,
        "--output",
        "-",
      ],
      { env, isolated: true },
    );
    if (download.code !== 0 || sha256(download.stdout) !== asset.digest) {
      return yield* failure("read R3 platform seal", `${asset.name} could not be verified`);
    }
    seals.set(platform, yield* decodeSeal(download.stdout));
  }
  return seals;
});

const ensurePublishable = Effect.fn("r3Release.ensurePublishable")(function* (
  release: GitHubRelease,
  plan: R3ReleasePlan,
  manifest: Manifest,
  env: NodeJS.ProcessEnv,
) {
  if (
    (yield* getMissingAssets(release, manifest, plan)).length > 0 ||
    !isSealed(release, manifest)
  ) {
    return yield* failure(
      "publish verified R3 draft",
      `draft ${plan.tag} is missing this build's sealed ${manifestPlatform(manifest)} assets`,
    );
  }
  const reason = unpublishableReason(
    release,
    yield* readSeals(release, env),
    plan,
    manifest.sourceCommit,
  );
  if (reason) return yield* failure("publish verified R3 draft", reason);
});

const listReleases = Effect.fn("r3Release.listReleases")(function* (env: NodeJS.ProcessEnv) {
  const raw = yield* gh(
    env,
    "api",
    "--hostname",
    "github.com",
    "--paginate",
    "--slurp",
    `repos/${R3_RELEASE_REPOSITORY}/releases?per_page=100`,
  );
  return (yield* decodeReleaseList(raw)).flat();
});

const ensureNewerRelease = Effect.fn("r3Release.ensureNewerRelease")(function* (
  plan: R3ReleasePlan,
  env: NodeJS.ProcessEnv,
) {
  const newer = (yield* listReleases(env)).find((release) => {
    const existing = planR3Release(release.tag_name);
    return (
      !release.draft &&
      release.prerelease === plan.prerelease &&
      existing?.channel === plan.channel &&
      compareSemverVersions(existing.version, plan.version) >= 0
    );
  });
  if (newer)
    return yield* failure(
      "verify release order",
      `${newer.tag_name} is already published on ${plan.channel}`,
    );
});

/** Drafts carry no tag, so two hosts drafting the same tag at once would make two drafts. */
const ensureSingleRelease = Effect.fn("r3Release.ensureSingleRelease")(function* (
  plan: R3ReleasePlan,
  env: NodeJS.ProcessEnv,
) {
  const count = (yield* listReleases(env)).filter(({ tag_name }) => tag_name === plan.tag).length;
  if (count > 1) {
    return yield* failure(
      "verify R3 draft",
      `${count} releases are named ${plan.tag}; delete the extra drafts on GitHub`,
    );
  }
});

export const draftRelease = Effect.fn("r3Release.draft")(function* (input: {
  readonly plan: R3ReleasePlan;
  readonly manifest: Manifest;
  readonly output: string;
  readonly target: string;
  readonly notes: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}) {
  const { plan, manifest, output, target, notes, env } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let release = yield* findRelease(plan.tag, env);
  if (release && !release.isDraft)
    return yield* failure("draft R3 release", `${plan.tag} is already published`);
  const platform = manifestPlatform(manifest);
  // An optional set joins the draft its required sets made, at that draft's source commit.
  if (!release && isOptionalR3Platform(platform)) {
    return yield* failure(
      "draft R3 release",
      `there is no draft ${plan.tag}; draft the macOS or Linux set first, then attach the ${platform} set`,
    );
  }
  if (!release) {
    yield* ensureNewerRelease(plan, env);
    const body = [
      sourceMarker(manifest),
      `Source: https://github.com/rohit3a/t3code/commit/${manifest.sourceCommit}`,
      `Upstream: https://github.com/pingdotgg/t3code/releases/tag/${plan.upstreamTag}`,
      notes?.trim(),
    ]
      .filter(Boolean)
      .join("\n\n");
    yield* gh(
      env,
      "release",
      "create",
      plan.tag,
      ...repoArgs,
      "--draft",
      "--latest=false",
      "--target",
      target,
      "--title",
      `R3 Code ${plan.version}`,
      "--notes",
      body,
      ...(plan.prerelease ? ["--prerelease"] : []),
    );
    release = yield* findRelease(plan.tag, env);
    if (!release?.isDraft) return yield* failure("read created R3 draft", plan.tag);
  }
  yield* ensureSingleRelease(plan, env);
  const missing = yield* getMissingAssets(release, manifest, plan);
  if (missing.length) {
    yield* gh(
      env,
      "release",
      "upload",
      plan.tag,
      ...repoArgs,
      ...missing.map(({ name }) => path.join(output, name)),
    );
  }
  const uploaded = yield* findRelease(plan.tag, env);
  if (!uploaded?.isDraft || (yield* getMissingAssets(uploaded, manifest, plan)).length > 0) {
    return yield* failure("verify uploaded R3 draft", plan.tag);
  }
  if (!isSealed(uploaded, manifest)) {
    const seal = platformSeal(manifest);
    const file = path.join(output, seal.name);
    yield* fs.writeFileString(file, seal.contents);
    yield* gh(env, "release", "upload", plan.tag, ...repoArgs, file);
  }
  const sealed = yield* findRelease(plan.tag, env);
  if (
    !sealed?.isDraft ||
    (yield* getMissingAssets(sealed, manifest, plan)).length > 0 ||
    !isSealed(sealed, manifest)
  ) {
    return yield* failure("verify sealed R3 draft", plan.tag);
  }
  return sealed.url;
});

export const publishRelease = Effect.fn("r3Release.publish")(function* (
  plan: R3ReleasePlan,
  manifest: Manifest,
  env: NodeJS.ProcessEnv,
) {
  const release = yield* findRelease(plan.tag, env);
  if (!release) return yield* failure("publish verified R3 draft", `there is no draft ${plan.tag}`);
  yield* ensurePublishable(release, plan, manifest, env);
  if (!release.isDraft) return release.url;
  yield* ensureSingleRelease(plan, env);
  yield* ensureNewerRelease(plan, env);
  yield* gh(
    env,
    "release",
    "edit",
    plan.tag,
    ...repoArgs,
    "--draft=false",
    `--latest=${!plan.prerelease}`,
  );
  const published = yield* findRelease(plan.tag, env);
  if (!published || published.isDraft) {
    return yield* failure("verify published R3 release", plan.tag);
  }
  yield* ensurePublishable(published, plan, manifest, env);
  return published.url;
});
