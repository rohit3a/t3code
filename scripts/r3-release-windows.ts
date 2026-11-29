#!/usr/bin/env node
// Builds, installs and smoke-tests the unsigned R3 Code Windows x64 preview on a Windows host, then
// seals it for `node scripts/r3-release.ts --draft`, which attaches it to the tag's draft:
//   node scripts/r3-release-windows.ts --tag <tag> --commit <sha> --output-dir <new dir>
// rohit3a/r3-code-releases' "Build R3 Code for Windows" workflow runs it on windows-latest.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { failure, formatJson, start } from "./r3-update/io.ts";
import { connectBuildEnv } from "./r3-release/connectConfig.ts";
import { planR3Release } from "./r3-release/model.ts";
import { withoutAppleSigning, withoutGitHubAuth } from "./r3-release/signing.ts";
import { tool } from "./r3-release/source.ts";
import { verifyWindowsReleaseArtifacts, type WindowsCheck } from "./r3-release/windows.ts";
import { windowsBuildArgv } from "./r3-release/windowsIdentity.ts";

const decodeSmokeReport = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      checks: Schema.Array(
        Schema.Struct({ name: Schema.String, ok: Schema.Boolean, detail: Schema.String }),
      ),
      error: Schema.optional(Schema.String),
    }),
  ),
);

const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

/** A Markdown table of the smoke checks for the GitHub job summary. */
const summaryMarkdown = (input: {
  readonly tag: string;
  readonly sourceCommit: string;
  readonly assets: ReadonlyArray<{ name: string; size: number; digest: string }>;
  readonly checks: ReadonlyArray<WindowsCheck>;
  readonly error: string | undefined;
}) =>
  [
    `## R3 Code Windows preview ${input.tag}`,
    "",
    `Source: \`${input.sourceCommit}\``,
    "",
    ...input.assets.map((asset) => `- \`${asset.name}\`: ${asset.size} bytes, \`${asset.digest}\``),
    "",
    "| Check | Result | Detail |",
    "| --- | --- | --- |",
    ...input.checks.map(
      (check) =>
        `| ${check.name} | ${check.ok ? "pass" : "**FAIL**"} | ${check.detail.replaceAll("|", "\\|").replaceAll("\n", " ")} |`,
    ),
    ...(input.error ? ["", "```", input.error.slice(-4000), "```"] : []),
    "",
  ].join("\n");

const cli = Command.make(
  "r3-release-windows",
  {
    tag: Flag.String("tag").pipe(Flag.withDescription("R3 release tag, including its v prefix.")),
    commit: Flag.String("commit").pipe(
      Flag.withDescription("The checked-out source commit the build must come from."),
    ),
    output: Flag.String("output-dir").pipe(
      Flag.withDescription("New build directory, or an existing one with --verify-only."),
    ),
    officialInstaller: optional(
      "official-installer",
      "Official T3 Code installer to install first, to prove the two coexist.",
    ),
    scratch: optional("scratch-dir", "Where the smoke test's temporary profile goes."),
    verifyOnly: Flag.Boolean("verify-only").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Verify and smoke-test an existing build output without building."),
    ),
  },
  (options) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const plan = planR3Release(options.tag);
      if (!plan)
        return yield* failure(
          "validate R3 release tag",
          "use vX.Y.Z-r3.N or vX.Y.Z-nightly.YYYYMMDD.BUILD.r3.N",
        );
      if ((yield* HostProcess.Platform) !== "win32" || (yield* HostProcess.Architecture) !== "x64")
        return yield* failure("build R3 for Windows", "a Windows x64 host is required");

      const environment = yield* HostProcess.Environment;
      const env = withoutGitHubAuth(withoutAppleSigning(environment));
      const root = yield* fs.realPath(yield* path.fromFileUrl(new URL("..", import.meta.url)));
      const sourceCommit = yield* tool(
        env,
        root,
        "git",
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${options.commit}^{commit}`,
      );
      const head = yield* tool(env, root, "git", "rev-parse", "HEAD");
      const dirty = yield* tool(env, root, "git", "status", "--porcelain", "--untracked-files=no");
      if (head !== sourceCommit || dirty)
        return yield* failure(
          "verify R3 Windows source",
          `the checkout must be ${sourceCommit} with no changes; it is ${head}${dirty ? " with changes" : ""}`,
        );

      const output = path.resolve(options.output);
      if (!options.verifyOnly) {
        yield* fs.makeDirectory(output, { recursive: false });
        const builderHome = yield* fs.makeTempDirectory({ prefix: "r3-windows-builder-home-" });
        yield* Console.log(`Building R3 Code ${plan.version} for Windows x64 from ${sourceCommit}`);
        const code = yield* Effect.scoped(
          start(yield* HostProcess.ExecutablePath, windowsBuildArgv(plan.version, output), {
            cwd: root,
            env: {
              ...env,
              ...(yield* connectBuildEnv(root)),
              CI: "1",
              // As on Linux: the build's own gates run as the standard app, in a throwaway home.
              T3CODE_HOME: builderHome,
              T3CODE_APP_FLAVOR: "standard",
              T3CODE_DESKTOP_SKIP_BUILD: "false",
              T3CODE_DESKTOP_KEEP_STAGE: "false",
            },
            isolated: true,
            inherit: true,
          }).pipe(Effect.flatMap((child) => child.exitCode)),
        );
        if (Number(code) !== 0)
          return yield* failure("build the R3 Windows installer", `exit ${String(code)}`);
      }
      const directory = yield* fs.realPath(output);
      const scratch = Option.getOrElse(options.scratch, () => path.dirname(directory));
      const verified = yield* verifyWindowsReleaseArtifacts({
        output: directory,
        plan,
        sourceCommit,
        scratch: path.resolve(scratch),
        officialInstaller: Option.getOrUndefined(options.officialInstaller),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            FetchHttpClient.layer,
            Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" }),
          ),
        ),
        Effect.result,
      );
      const smoke = yield* fs.readFileString(path.join(directory, "r3-windows-smoke.json")).pipe(
        Effect.flatMap(decodeSmokeReport),
        Effect.orElseSucceed(() => undefined),
      );
      const error = verified._tag === "Failure" ? String(verified.failure) : undefined;
      const summaryFile = environment.GITHUB_STEP_SUMMARY;
      if (summaryFile) {
        yield* fs.writeFileString(
          summaryFile,
          summaryMarkdown({
            tag: plan.tag,
            sourceCommit,
            assets: verified._tag === "Success" ? verified.success.assets : [],
            checks: smoke?.checks ?? [],
            error: smoke?.error ?? error,
          }),
          { flag: "a" },
        );
      }
      if (verified._tag === "Failure") return yield* verified.failure;
      return yield* Console.log(
        formatJson({
          phase: "verified",
          platform: "windows",
          tag: plan.tag,
          sourceCommit,
          output: directory,
          assets: verified.success.assets,
        }),
      );
    }),
);

if (import.meta.main) {
  Command.run(cli, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
