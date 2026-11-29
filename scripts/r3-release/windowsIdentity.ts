/**
 * electron-builder names a per-user NSIS install folder after the package name, not the product:
 * both apps would otherwise install into `Programs\t3code`, and the uninstall key, install key and
 * Start-menu entry follow the GUID it derives from the appId. R3 pins its own of each.
 */
export const R3_WINDOWS_PACKAGE_NAME = "r3code";
/** UUID v5 of `com.rohit3a.r3code` in electron-builder's namespace, which it would derive anyway. */
export const R3_WINDOWS_NSIS_GUID = "4880d057-9341-5b9f-9091-3a39e9d5ed7f";
/** What electron-builder derives from official T3 Code's `com.t3tools.t3code`. */
export const T3_WINDOWS_NSIS_GUID = "e9197887-efb3-55e0-985e-d6d3b5dd594a";
export const R3_WINDOWS_PRODUCT_NAME = "R3 Code";
/** The port R3's desktop backend scans from, one above official T3 Code's. */
export const R3_WINDOWS_BACKEND_PORT = 3774;

/**
 * R3's own install folder and NSIS GUID, and no differential-update blockmap, since the preview
 * never updates itself. No server compile cache either: upstream cross-builds Windows, so its
 * installers never carry one, and a Windows host's ~37 cache files break the 80-file payload limit.
 */
export const r3WindowsBuildConfig = (nsis: unknown) => ({
  afterPack: null,
  extraMetadata: { name: R3_WINDOWS_PACKAGE_NAME },
  nsis: {
    ...(typeof nsis === "object" && nsis !== null ? nsis : {}),
    guid: R3_WINDOWS_NSIS_GUID,
    differentialPackage: false,
  },
});

export const windowsBuildArgv = (version: string, output: string) => [
  "scripts/build-desktop-artifact.ts",
  "--platform",
  "win",
  "--target",
  "nsis",
  "--arch",
  "x64",
  "--flavor",
  "r3",
  "--build-version",
  version,
  "--output-dir",
  output,
];
