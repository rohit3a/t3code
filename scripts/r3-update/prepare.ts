import type { Release, UpdateStatus } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  classifyUpstreamConflicts,
  compareReleaseTags,
  parseGhReleaseView,
  parseReleaseTag,
  selectLatestReleaseTag,
  UPSTREAM_GITHUB_REPO,
} from "./upstream.ts";
import {
  command,
  failure,
  fetchJson,
  guardPath,
  formatJson,
  git,
  readJson,
  run,
  writeJson,
  type UpdatePaths,
} from "./io.ts";
import { connectBuildEnv } from "../r3-release/connectConfig.ts";
import { planR3Release } from "../r3-release/model.ts";
import { migrationIds, planBuild, R3_DIST_DIR } from "./model.ts";
import { buildLinuxArtifacts, installLinuxDependencies } from "../r3-release/linux.ts";
import type { Bundle } from "./macos.ts";

const tagPrefix = "refs/r3-update/upstream/tags/";
const migrations = "apps/server/src/persistence/Migrations.ts";
export type Report = (
  phase: UpdateStatus["phase"],
  extra?: Partial<UpdateStatus>,
) => Effect.Effect<
  void,
  import("effect/PlatformError").PlatformError,
  FileSystem.FileSystem | Path.Path
>;

const gitStatus = (root: string) => git(root, "status", "--porcelain", "--untracked-files=normal");
const validRef = (root: string, ref: string) =>
  run("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: root }).pipe(
    Effect.map(({ code, stdout }) => (code === 0 ? stdout.trim() : undefined)),
  );

export const isAncestor = (root: string, base: string, head: string) =>
  run("git", ["merge-base", "--is-ancestor", base, head], { cwd: root }).pipe(
    Effect.flatMap(({ code, stderr }) =>
      code === 0 || code === 1
        ? Effect.succeed(code === 0)
        : Effect.fail(failure("check git ancestry", stderr)),
    ),
  );

const listTags = (root: string, head?: string) =>
  git(
    root,
    "for-each-ref",
    "--format=%(refname:lstrip=4)",
    ...(head ? ["--merged", head] : []),
    tagPrefix,
  ).pipe(Effect.map((output) => output.split("\n")));

const Metadata = Schema.Struct({
  tag_name: Schema.String,
  name: Schema.NullOr(Schema.String),
  body: Schema.NullOr(Schema.String),
});
export const findRelease = Effect.fn("r3Update.findRelease")(function* (input: {
  readonly root: string;
  readonly channel: "nightly" | "stable";
  readonly tag: string | undefined;
  readonly installed?: Bundle | undefined;
  readonly exactChannel?: boolean;
}) {
  const { root } = input;
  yield* git(
    root,
    "fetch",
    "--no-tags",
    "upstream",
    "+refs/heads/main:refs/remotes/upstream/main",
    `+refs/tags/v*:${tagPrefix}v*`,
  );
  const tags = yield* listTags(root);
  const latest =
    input.tag ??
    selectLatestReleaseTag(
      input.exactChannel
        ? tags.filter((tag) => parseReleaseTag(tag)?.kind === input.channel)
        : tags,
      input.channel,
    );
  if (!latest || !parseReleaseTag(latest))
    return yield* failure("select official upstream release", latest ?? "no matching tag");
  const ref = `${tagPrefix}${latest}`;
  const target = yield* git(root, "rev-parse", "--verify", `${ref}^{commit}`);
  const installedVersion = input.installed && `v${input.installed.version}`;
  const installedTag =
    installedVersion &&
    (planR3Release(installedVersion)?.upstreamTag ?? parseReleaseTag(installedVersion)?.tag);
  const merged = selectLatestReleaseTag(yield* listTags(root, "HEAD"), "nightly");
  const fromTag = installedTag ?? merged;
  const current = fromTag !== undefined && compareReleaseTags(latest, fromTag) <= 0;
  const url = `https://github.com/${UPSTREAM_GITHUB_REPO}/releases/tag/${latest}`;
  const metadata = yield* fetchJson(
    `https://api.github.com/repos/${UPSTREAM_GITHUB_REPO}/releases/tags/${latest}`,
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Metadata)),
    Effect.map(({ tag_name, name, body }) =>
      tag_name === latest
        ? parseGhReleaseView(formatJson({ tagName: tag_name, name, body }))
        : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
  const installedCommit =
    input.installed && /^[0-9a-f]{12,40}$/.test(input.installed.commit)
      ? yield* validRef(root, `${input.installed.commit}^{commit}`)
      : undefined;
  const from = fromTag && (yield* validRef(root, `${tagPrefix}${fromTag}^{commit}`));
  const range = from ? `${from}..${target}` : `HEAD..${target}`;
  const changeCount = /\b(\d+) changes?\b/.exec(metadata?.headline ?? "")?.[1];
  const changes =
    changeCount === undefined
      ? Number(yield* git(root, "rev-list", "--count", range))
      : Number(changeCount);
  return {
    current,
    target,
    from: installedCommit ?? from,
    installedCommit,
    release: {
      tag: latest,
      name: metadata?.name ?? latest,
      changes,
      url,
      highlights: metadata?.highlights ?? [],
    } satisfies Release,
  };
});

const Artifact = Schema.Struct({
  head: Schema.String,
  /** The built DMG or AppImage; caches written before Linux support name it `dmg`. */
  artifact: Schema.optional(Schema.String),
  dmg: Schema.optional(Schema.String),
  signingIdentity: Schema.optional(Schema.String),
});

export const prepare = Effect.fn("r3Update.prepare")(function* (input: {
  readonly root: string;
  readonly paths: UpdatePaths;
  readonly release: Effect.Success<ReturnType<typeof findRelease>>;
  readonly report: Report;
  readonly pnpm: string;
  readonly skipBuild: string | undefined;
  readonly signingIdentity?: string | undefined;
  readonly forRelease?: boolean;
  readonly platform?: "mac" | "linux";
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {
    root,
    release: { release, target, from },
    report,
  } = input;
  const branch = `sync/${release.tag}`;
  const worktree = path.join(input.paths.worktrees, release.tag);
  const headAtStart = yield* git(root, "rev-parse", "HEAD");
  const botsHead = input.forRelease ? undefined : yield* validRef(root, "refs/heads/feat/bots-v1");
  let base = botsHead && (yield* isAncestor(root, headAtStart, botsHead)) ? botsHead : headAtStart;
  const installed = input.release.installedCommit;
  if (installed && (yield* isAncestor(root, base, installed))) {
    base = installed;
  } else if (installed && !(yield* isAncestor(root, installed, base))) {
    return yield* failure(
      "select sync source",
      `merge installed commit ${installed} into the updater checkout before preparing another release`,
    );
  }
  yield* report("merging", { worktree });
  const existing = yield* validRef(root, `refs/heads/${branch}`);
  if (!(yield* fs.exists(worktree))) {
    yield* fs.makeDirectory(input.paths.worktrees, { recursive: true, mode: 0o700 });
    yield* git(
      root,
      "worktree",
      "add",
      ...(existing ? [worktree, branch] : ["-b", branch, worktree, base]),
    );
  }
  if (
    (yield* fs.realPath(worktree)) !== worktree ||
    (yield* git(worktree, "symbolic-ref", "--short", "HEAD")) !== branch ||
    (yield* git(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir")) !==
      (yield* git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"))
  ) {
    return yield* failure("verify sync worktree", worktree);
  }

  const reportConflicts = Effect.gen(function* () {
    const files = (yield* git(worktree, "diff", "--name-only", "--diff-filter=U", "-z")).split(
      "\0",
    );
    const { generated, seam } = classifyUpstreamConflicts(files);
    const error = `Finish the open merge in ${worktree}, commit it, then retry. Seam conflicts: ${seam.join(", ") || "none"}. Generated conflicts: ${generated.join(", ") || "none"}.`;
    yield* report("conflicts", { generatedConflicts: generated, seamConflicts: seam, error });
    return failure("sync merge open", error);
  });
  if (yield* validRef(worktree, "MERGE_HEAD")) return yield* yield* reportConflicts;
  if (yield* gitStatus(worktree)) return yield* failure("verify clean sync worktree", worktree);

  const previous = yield* git(worktree, "rev-parse", "HEAD");
  if (!(yield* isAncestor(worktree, base, previous))) {
    if (!(yield* isAncestor(worktree, previous, base))) {
      return yield* failure(
        "verify sync branch base",
        `${branch} diverged from ${base}; reconcile it in ${worktree}`,
      );
    }
    yield* git(worktree, "merge", "--ff-only", base);
  }
  if (!(yield* isAncestor(worktree, target, "HEAD"))) {
    const merge = yield* run(
      "git",
      ["merge", "--no-ff", "-m", `Merge T3 Code ${release.tag} into R3 Code`, target],
      { cwd: worktree },
    );
    if (yield* validRef(worktree, "MERGE_HEAD")) return yield* yield* reportConflicts;
    if (merge.code !== 0)
      return yield* failure("merge official upstream tag", merge.stderr || merge.stdout);
  }

  const head = yield* git(worktree, "rev-parse", "HEAD");
  if (input.forRelease) {
    const merged = selectLatestReleaseTag(yield* listTags(worktree, head), "nightly");
    if (merged && compareReleaseTags(merged, release.tag) > 0) {
      return yield* failure(
        "verify upstream release base",
        `${worktree} already contains newer upstream tag ${merged}`,
      );
    }
  }
  const targetMigrations = yield* git(worktree, "show", `${head}:${migrations}`);
  if (migrationIds(targetMigrations).length === 0)
    return yield* failure("read statev2 migrations", head);
  const changedMigrations =
    !from ||
    (yield* git(
      worktree,
      "diff",
      "--name-only",
      from,
      head,
      "--",
      migrations,
      "apps/server/src/persistence/Migrations/",
    )) !== "";
  const artifactPath = path.join(input.paths.worktrees, `${release.tag}.artifact.json`);
  yield* guardPath(artifactPath);
  const platform = input.platform ?? "mac";
  const extension = platform === "mac" ? ".dmg" : ".AppImage";
  const cache = yield* readJson(Artifact, artifactPath);
  const cachedFile = cache?.artifact ?? cache?.dmg;
  const cached =
    cache?.head === head &&
    cache.signingIdentity === input.signingIdentity &&
    cachedFile?.endsWith(extension) &&
    (yield* fs.exists(cachedFile))
      ? cachedFile
      : undefined;
  let artifact = input.skipBuild ?? cached;
  const plan = planBuild({
    skipBuild: input.skipBuild !== undefined,
    ready: cached !== undefined,
  });
  const gateHome =
    plan[0] === "dependencies"
      ? yield* fs.makeTempDirectoryScoped({ prefix: "r3-update-gates-" })
      : undefined;
  const gateEnv = gateHome ? { T3CODE_HOME: gateHome, T3CODE_APP_FLAVOR: "standard" } : {};
  if (plan[0] === "dependencies") {
    yield* report("dependencies", { sourceCommit: head });
    // On Linux the builder container installs them, so native modules match its older glibc.
    if (platform === "linux") yield* installLinuxDependencies(worktree);
    else
      yield* Console.log(
        yield* command(input.pnpm, ["install", "--frozen-lockfile"], {
          cwd: worktree,
          env: gateEnv,
        }),
      );
    yield* report("compatibility");
    yield* Console.log(
      yield* command(input.pnpm, ["run", "bots:compat"], { cwd: worktree, env: gateEnv }),
    );
  }
  if (plan.some((phase) => phase === "building")) {
    yield* report("building");
    const output = R3_DIST_DIR;
    yield* fs.makeDirectory(output, { recursive: true, mode: 0o700 });
    const out = yield* fs.makeTempDirectory({ directory: output, prefix: `${release.tag}-` });
    const connectEnv = yield* connectBuildEnv(worktree);
    if (platform === "linux") {
      yield* buildLinuxArtifacts({
        source: worktree,
        output: out,
        version: release.tag.slice(1),
        env: connectEnv,
      });
    } else {
      yield* Console.log(
        yield* command(
          input.pnpm,
          [
            "run",
            "dist:desktop:artifact",
            "--platform",
            "mac",
            "--target",
            "dmg",
            "--flavor",
            "r3",
            "--build-version",
            release.tag.slice(1),
          ],
          {
            cwd: worktree,
            env: {
              ...gateEnv,
              ...connectEnv,
              T3CODE_DESKTOP_OUTPUT_DIR: out,
              T3CODE_DESKTOP_SKIP_BUILD: "false",
              R3_CODESIGN_IDENTITY: input.signingIdentity ?? "",
              T3CODE_DESKTOP_PUBLISH: undefined,
            },
          },
        ),
      );
    }
    const built = (yield* fs.readDirectory(out)).filter((name) => name.endsWith(extension));
    if (built.length !== 1 || built[0] === undefined)
      return yield* failure("find built R3 app", out);
    artifact = path.join(out, built[0]);
    if (yield* gitStatus(worktree))
      return yield* failure("build left changes in sync worktree", worktree);
  }
  if (!artifact) return yield* failure("resolve R3 build", "missing artifact");
  return {
    worktree,
    head,
    artifact,
    changedMigrations,
    artifactPath,
    cache: input.skipBuild === undefined,
    signingIdentity: input.signingIdentity,
  };
});

export const pushHealthySync = Effect.fn("r3Update.pushHealthySync")(function* (
  root: string,
  head: string,
) {
  const ref = "refs/heads/feat/bots-v1";
  const previous = yield* git(root, "rev-parse", "--verify", ref);
  if (!(yield* isAncestor(root, previous, head))) {
    return yield* failure("fast-forward feat/bots-v1", "branch diverged");
  }
  const worktrees = (yield* git(root, "worktree", "list", "--porcelain")).split("\n");
  if (worktrees.includes(`branch ${ref}`)) {
    return yield* failure("fast-forward feat/bots-v1", "branch is checked out in a worktree");
  }
  if (previous !== head) yield* git(root, "update-ref", ref, head, previous);
  yield* git(root, "push", "origin", `${ref}:${ref}`);
});

export const rememberArtifact = (prepared: Effect.Success<ReturnType<typeof prepare>>) =>
  prepared.cache
    ? writeJson(prepared.artifactPath, {
        head: prepared.head,
        artifact: prepared.artifact,
        signingIdentity: prepared.signingIdentity,
      })
    : Effect.void;
