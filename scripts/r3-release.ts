#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { formatJson, failure } from "./r3-update/io.ts";
import { mountDmg, smokeTest } from "./r3-update/macos.ts";
import { inspectAppImage, smokeTest as smokeTestLinux } from "./r3-update/linux.ts";
import { readVerifiedArtifacts, verifyReleaseArtifacts } from "./r3-release/artifacts.ts";
import { checkReleaseRepository, draftRelease, publishRelease } from "./r3-release/github.ts";
import {
  buildLinuxArtifacts,
  installLinuxDependencies,
  verifyLinuxReleaseArtifacts,
} from "./r3-release/linux.ts";
import { planR3Release, type R3Platform } from "./r3-release/model.ts";
import {
  notarizeDmg,
  runSignedBuilder,
  withAppleSigning,
  withoutAppleSigning,
  withoutGitHubAuth,
} from "./r3-release/signing.ts";
import { connectBuildEnv } from "./r3-release/connectConfig.ts";
import { detachedReleaseWorktree, resolveReleaseSource, tool } from "./r3-release/source.ts";

const bool = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDefault(false), Flag.withDescription(description));
const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

const cli = Command.make(
  "r3-release",
  {
    tag: Flag.String("tag").pipe(Flag.withDescription("R3 release tag, including its v prefix.")),
    worktree: optional("worktree", "Sync worktree reported by r3-update."),
    readyStatus: optional("ready-status", "Status JSON from the successful upstream dry run."),
    commit: optional("commit", "Verified source ref for a fork-only release."),
    output: optional("output-dir", "New build directory or existing verified output to reuse."),
    notes: optional("notes-file", "Optional Markdown release notes."),
    dryRun: bool("dry-run", "Build and verify locally without creating a GitHub release."),
    verify: bool(
      "verify",
      "Re-verify an existing signed build in --output-dir without rebuilding or signing.",
    ),
    draft: bool("draft", "Create or complete a draft from an existing verified output directory."),
    publish: bool("publish", "Publish the verified draft after maintainer approval."),
  },
  (options) =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const plan = planR3Release(options.tag);
        if (!plan)
          return yield* failure(
            "validate R3 release tag",
            "use vX.Y.Z-r3.N or vX.Y.Z-nightly.YYYYMMDD.BUILD.r3.N",
          );
        const worktree = Option.getOrUndefined(options.worktree);
        const commit = Option.getOrUndefined(options.commit);
        const readyStatus = Option.getOrUndefined(options.readyStatus);
        const output = Option.getOrUndefined(options.output);
        const reusing = options.draft || options.publish;
        if (
          [options.dryRun, options.verify, options.draft, options.publish].filter(Boolean).length >
            1 ||
          (options.verify && !output) ||
          (reusing
            ? !output || Boolean(worktree || commit || readyStatus)
            : Boolean(worktree) === Boolean(commit)) ||
          Boolean(worktree) !== Boolean(readyStatus) ||
          (Option.isSome(options.notes) && (options.publish || options.dryRun))
        ) {
          return yield* failure(
            "validate release options",
            "build with --commit or --worktree and --ready-status; reuse verified output with --draft or --publish and --output-dir",
          );
        }

        const environment = yield* HostProcess.Environment;
        const env = { ...withoutAppleSigning(environment), GH_PROMPT_DISABLED: "1", GH_DEBUG: "" };
        const target =
          options.dryRun || options.verify ? undefined : yield* checkReleaseRepository(env);
        const notes = Option.isSome(options.notes)
          ? yield* fs.readFileString(options.notes.value)
          : undefined;
        if (reusing) {
          const directory = yield* fs.realPath(path.resolve(output ?? ""));
          const manifest = yield* readVerifiedArtifacts(directory, plan);
          const url = options.publish
            ? yield* publishRelease(plan, manifest, env)
            : yield* draftRelease({
                plan,
                manifest,
                output: directory,
                target: target ?? "",
                notes,
                env,
              });
          return yield* Console.log(
            formatJson({
              phase: options.publish ? "published" : "draft",
              tag: plan.tag,
              sourceCommit: manifest.sourceCommit,
              output: directory,
              url,
            }),
          );
        }

        // Each host builds its own platform's set: macOS signs and notarizes, Linux x64 builds
        // the AppImage. Both sets go on the same draft, and publishing needs both.
        const hostPlatform = yield* HostProcess.Platform;
        const platform: R3Platform | undefined =
          hostPlatform === "darwin"
            ? "mac"
            : hostPlatform === "linux" && (yield* HostProcess.Architecture) === "x64"
              ? "linux"
              : undefined;
        if (!platform)
          return yield* failure(
            "build R3 release",
            hostPlatform === "win32"
              ? "build Windows with node scripts/r3-release-windows.ts"
              : "macOS or Linux x64 is required",
          );
        const root = yield* fs.realPath(yield* path.fromFileUrl(new URL("..", import.meta.url)));
        const buildEnv = withoutGitHubAuth(env);
        const sourceCommit = yield* resolveReleaseSource({
          root,
          worktree,
          readyStatus,
          commit,
          plan,
          env: buildEnv,
        });
        if (options.verify) {
          const directory = yield* fs.realPath(path.resolve(output ?? ""));
          yield* platform === "mac"
            ? verifyReleaseArtifacts(directory, plan, sourceCommit)
            : verifyLinuxReleaseArtifacts(directory, plan, sourceCommit);
          return yield* Console.log(
            formatJson({ phase: "verified", tag: plan.tag, sourceCommit, output: directory }),
          );
        }
        const outputDir = output
          ? yield* fs
              .makeDirectory(path.resolve(output), { mode: 0o700 })
              .pipe(Effect.as(path.resolve(output)))
          : yield* fs.makeTempDirectory({ prefix: `r3-release-${plan.tag}-` });
        const directory = yield* fs.realPath(outputDir);
        const source = yield* detachedReleaseWorktree(root, sourceCommit, buildEnv);
        const connectEnv = yield* connectBuildEnv(source);
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "r3-release-home-" });
        const buildPath = [path.join(source, "node_modules", ".bin"), buildEnv.PATH]
          .filter(Boolean)
          .join(":");
        const gateEnv = {
          ...buildEnv,
          PATH: buildPath,
          T3CODE_HOME: home,
          T3CODE_APP_FLAVOR: "standard",
        };
        yield* Console.log(`Preparing ${plan.tag} from ${sourceCommit} in ${directory}`);
        if (platform === "linux") yield* installLinuxDependencies(source);
        else
          yield* Console.log(yield* tool(gateEnv, source, "pnpm", "install", "--frozen-lockfile"));
        if (commit) yield* Console.log(yield* tool(gateEnv, source, "pnpm", "run", "bots:compat"));
        const realHome = yield* HostProcess.HomeDirectory;
        const smokeLayer = Layer.mergeAll(
          FetchHttpClient.layer,
          Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" }),
        );
        if (platform === "linux") {
          yield* Console.log("Building the R3 Code AppImage in the Linux builder");
          yield* buildLinuxArtifacts({
            source,
            output: directory,
            version: plan.version,
            env: connectEnv,
          });
          const manifest = yield* verifyLinuxReleaseArtifacts(directory, plan, sourceCommit);
          yield* Console.log("Smoke testing the R3 Code AppImage");
          yield* inspectAppImage(path.join(directory, plan.appImage)).pipe(
            Effect.flatMap((app) => smokeTestLinux(app, realHome)),
            Effect.provide(smokeLayer),
          );
          const url =
            target === undefined
              ? undefined
              : yield* draftRelease({ plan, manifest, output: directory, target, notes, env });
          return yield* Console.log(
            formatJson({
              phase: url === undefined ? "verified" : "draft",
              tag: plan.tag,
              sourceCommit,
              output: directory,
              url,
            }),
          );
        }

        const node = yield* HostProcess.ExecutablePath;
        yield* withAppleSigning(
          { ...environment, ...gateEnv },
          ({ buildEnv: signerEnv, notaryArgs }) =>
            Effect.gen(function* () {
              yield* Console.log("Building and notarizing the R3 Code app");
              yield* runSignedBuilder(
                node,
                [
                  "scripts/build-desktop-artifact.ts",
                  "--platform",
                  "mac",
                  "--target",
                  "dmg",
                  "--arch",
                  "arm64",
                  "--flavor",
                  "r3",
                  "--signed",
                  "--build-version",
                  plan.version,
                  "--output-dir",
                  directory,
                ],
                source,
                {
                  ...signerEnv,
                  ...connectEnv,
                  T3CODE_DESKTOP_SKIP_BUILD: "false",
                  T3CODE_DESKTOP_KEEP_STAGE: "false",
                },
              );
              yield* Console.log("Notarizing and stapling the R3 Code DMG");
              const dmg = path.join(directory, plan.dmg);
              yield* notarizeDmg(dmg, notaryArgs, buildEnv);
              yield* tool(buildEnv, source, "/usr/bin/xcrun", "stapler", "staple", dmg);
            }),
        );
        const manifest = yield* verifyReleaseArtifacts(directory, plan, sourceCommit);
        // Hardened runtime and entitlements only apply to the signed app, so boot that one.
        yield* Console.log("Smoke testing the signed R3 Code app");
        yield* Effect.scoped(
          mountDmg(path.join(directory, plan.dmg)).pipe(
            Effect.flatMap((bundle) => smokeTest(bundle, realHome)),
          ),
        ).pipe(Effect.provide(smokeLayer));
        const url =
          target === undefined
            ? undefined
            : yield* draftRelease({ plan, manifest, output: directory, target, notes, env });
        yield* Console.log(
          formatJson({
            phase: url === undefined ? "verified" : "draft",
            tag: plan.tag,
            sourceCommit,
            output: directory,
            url,
          }),
        );
      }),
    ),
);

if (import.meta.main) {
  Command.run(cli, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
