import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { readR3ReleaseFeed } from "@t3tools/shared/r3ReleaseFeed";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { failure } from "../r3-update/io.ts";
import { inspectAppImage } from "../r3-update/linux.ts";
import { verifyUpdaterMetadata, writeVerifiedManifest } from "./artifacts.ts";
import { gitCommonDir, runInLinuxBuilder } from "./linuxBuilder.ts";
import type { R3ReleasePlan } from "./model.ts";

const decodeFeedChannel = Schema.decodeEffect(fromYaml(Schema.Struct({ channel: Schema.String })));

/**
 * The builder's environment. None of the host's is passed in: the container has its own home,
 * no GitHub or signing credentials, and no way to reach the host's T3 Code or R3 data.
 */
const builderEnv = (source: string, extra: Readonly<Record<string, string>> = {}) => ({
  PATH: `${source}/node_modules/.bin:/opt/node/bin:/opt/rust/cargo/bin:/usr/local/bin:/usr/bin:/bin`,
  CI: "1",
  T3CODE_HOME: "/tmp/r3-builder-t3-home",
  T3CODE_APP_FLAVOR: "standard",
  ...extra,
});

/** Installs `source`'s dependencies in the builder, so native modules match its glibc. */
export const installLinuxDependencies = Effect.fn("r3Release.installLinuxDependencies")(function* (
  source: string,
) {
  yield* runInLinuxBuilder({
    cwd: source,
    mounts: [yield* gitCommonDir(source)],
    env: builderEnv(source),
    argv: ["pnpm", "install", "--frozen-lockfile"],
  });
});

export const linuxBuildArgv = (version: string, output: string) => [
  "node",
  "scripts/build-desktop-artifact.ts",
  "--platform",
  "linux",
  "--target",
  "AppImage",
  "--arch",
  "x64",
  "--flavor",
  "r3",
  "--build-version",
  version,
  "--output-dir",
  output,
];

/**
 * Builds the R3 AppImage into `output`. At an R3 release version it carries the R3 feed and
 * `<channel>-linux.yml` comes with it; at an upstream version it is a local updater build.
 */
export const buildLinuxArtifacts = Effect.fn("r3Release.buildLinuxArtifacts")(function* (input: {
  readonly source: string;
  readonly output: string;
  readonly version: string;
  /** T3 Connect's public build settings. */
  readonly env: Readonly<Record<string, string>>;
}) {
  yield* runInLinuxBuilder({
    cwd: input.source,
    mounts: [yield* gitCommonDir(input.source), input.output],
    env: builderEnv(input.source, {
      ...input.env,
      T3CODE_DESKTOP_SKIP_BUILD: "false",
      T3CODE_DESKTOP_KEEP_STAGE: "false",
    }),
    argv: linuxBuildArgv(input.version, input.output),
  });
});

/**
 * Checks the AppImage is the R3 build of `sourceCommit` at the planned version, with R3's
 * desktop entry and scheme and the R3 feed on the planned channel, and that the channel file
 * names it. Then records the set's manifest.
 */
export const verifyLinuxReleaseArtifacts = Effect.fn("r3Release.verifyLinuxArtifacts")(function* (
  output: string,
  plan: R3ReleasePlan,
  sourceCommit: string,
) {
  const path = yield* Path.Path;
  const app = yield* inspectAppImage(path.join(output, plan.appImage));
  if (
    app.version !== plan.version ||
    !/^[0-9a-f]{12,40}$/.test(app.commit) ||
    !sourceCommit.startsWith(app.commit)
  ) {
    return yield* failure(
      "verify R3 AppImage provenance",
      `expected ${plan.version} from ${sourceCommit}`,
    );
  }
  const feed = app.updateFeed;
  const channel = feed
    ? yield* decodeFeedChannel(feed).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  if (!feed || !(yield* readR3ReleaseFeed(feed)) || channel?.channel !== plan.channel) {
    return yield* failure(
      "verify packaged update feed",
      `${plan.appImage} must use the R3 ${plan.channel} feed`,
    );
  }
  yield* verifyUpdaterMetadata(output, plan, plan.linuxMetadata, plan.appImage);
  return yield* writeVerifiedManifest(output, plan, "linux", sourceCommit);
});
