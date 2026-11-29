import { isR3UpdatePlatform, R3_RELEASE_REPOSITORY } from "@t3tools/shared/r3ReleaseFeed";

export const R3_RELEASES_PAGE = `https://github.com/${R3_RELEASE_REPOSITORY}/releases`;

/**
 * Why an R3 build on `platform` never updates itself, or null where the R3 feed updates it. Such
 * a build ships no feed and never reads one, so it can never follow T3 Code's.
 */
export const r3UpdatesUnavailableReason = (platform: NodeJS.Platform) =>
  isR3UpdatePlatform(platform)
    ? null
    : `R3 Code doesn't update itself on this platform yet. Download new versions from ${R3_RELEASES_PAGE}.`;
