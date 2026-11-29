/**
 * Platforms one R3 release tag carries. Publishing requires a sealed, complete set for each
 * required platform. Windows is an unsigned preview: a release publishes with or without its set,
 * but never with part of one.
 */
export const R3_PLATFORMS = ["mac", "linux", "windows"] as const;
export type R3Platform = (typeof R3_PLATFORMS)[number];
export const isOptionalR3Platform = (platform: R3Platform) => platform === "windows";

/**
 * electron-builder's name template for R3's AppImage. electron-updater replaces an installed
 * AppImage in place only when its name has no x.y.z, so the name carries no version.
 */
export const r3AppImageArtifactName = (channel: "latest" | "nightly") =>
  channel === "nightly" ? "R3-Code-Nightly-${arch}.${ext}" : "R3-Code-${arch}.${ext}";

export function planR3Release(tag: string) {
  const match =
    /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:(-nightly\.[1-9]\d{7}\.(?:0|[1-9]\d*))\.r3|-r3)\.([1-9]\d*)$/.exec(
      tag,
    );
  if (
    !match?.[5] ||
    tag.length > 128 ||
    match.slice(1, 4).some((part) => !Number.isSafeInteger(Number(part)))
  ) {
    return undefined;
  }

  const [, major, minor, patch, nightly] = match;
  const revision = match[5];
  const version = tag.slice(1);
  const channel = nightly ? "nightly" : "latest";
  const stem = `R3-Code-${version}-arm64`;
  return {
    tag,
    version,
    upstreamTag: `v${major}.${minor}.${patch}${nightly ?? ""}`,
    revision,
    channel,
    prerelease: channel === "nightly",
    dmg: `${stem}.dmg`,
    zip: `${stem}.zip`,
    blockmap: `${stem}.zip.blockmap`,
    metadata: `${channel}-mac.yml`,
    appImage: r3AppImageArtifactName(channel)
      .replace("${arch}", "x86_64")
      .replace("${ext}", "AppImage"),
    linuxMetadata: `${channel}-linux.yml`,
    // electron-builder's NSIS name for the top-level `R3-Code-${version}-${arch}.${ext}` template.
    windowsInstaller: `R3-Code-${version}-x64.exe`,
  } as const;
}

export type R3ReleasePlan = NonNullable<ReturnType<typeof planR3Release>>;

/** The Windows set carries no updater feed: the preview never updates itself. */
export const releaseAssetNames = (plan: R3ReleasePlan, platform: R3Platform = "mac") =>
  platform === "mac"
    ? [plan.dmg, plan.zip, plan.blockmap, plan.metadata]
    : platform === "linux"
      ? [plan.appImage, plan.linuxMetadata]
      : [plan.windowsInstaller];

/**
 * The release asset that marks a platform's set as complete. A draft step uploads it only after
 * every asset it lists is uploaded and matches the verified build, so a set without it is partial.
 */
export const sealAssetName = (platform: R3Platform) => `r3-release-${platform}.json`;
