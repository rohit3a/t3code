// @effect-diagnostics nodeBuiltinImport:off - Hashes the fixture AppImage like electron-builder does.
import * as NodeCrypto from "node:crypto";
import { createPackage } from "@electron/asar";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { launchR3UpdaterLinuxArgs } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { verifyLinuxReleaseArtifacts } from "../r3-release/linux.ts";
import { linuxBuilderArgs } from "../r3-release/linuxBuilder.ts";
import { planR3Release } from "../r3-release/model.ts";
import {
  ensureLauncher,
  inspectAppImage,
  isR3DesktopEntry,
  linuxInstallPaths,
  makeSmokeTempDir,
  parseStatPpid,
  profileMainPid,
  renderLauncherEntry,
  singletonLockPid,
} from "./linux.ts";
import { start } from "./io.ts";

const plan = planR3Release("v0.1.13-nightly.20261125.5258.r3.1")!;
const commit = "abcdef123456";
const r3Entry = [
  "[Desktop Entry]",
  "Name=R3 Code",
  "Exec=AppRun --no-sandbox %U",
  "StartupWMClass=com.rohit3a.r3code",
  "MimeType=x-scheme-handler/r3code;",
  "",
].join("\n");
const r3Feed =
  "owner: rohit3a\nrepo: r3-code-releases\nprovider: github\nchannel: nightly\nreleaseType: prerelease\nupdaterCacheDirName: r3code-updater\n";

/**
 * A stand-in AppImage: `--appimage-extract MEMBER` copies MEMBER out of `fixture` into
 * ./squashfs-root, the one runtime behavior the updater relies on.
 */
const fakeAppImage = Effect.fn("test.fakeAppImage")(function* (
  root: string,
  name: string,
  members: {
    readonly desktopEntry?: string;
    readonly feed?: string;
    readonly iconLink?: string;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fixture = path.join(root, `${name}.fixture`);
  const app = path.join(fixture, "app");
  yield* fs.makeDirectory(path.join(fixture, "resources"), { recursive: true });
  yield* fs.makeDirectory(app, { recursive: true });
  yield* fs.writeFileString(
    path.join(app, "package.json"),
    JSON.stringify({
      name: "r3code",
      version: plan.version,
      t3codeCommitHash: commit,
      t3codeAppFlavor: "r3",
    }),
  );
  yield* Effect.promise(() => createPackage(app, path.join(fixture, "resources", "app.asar")));
  yield* fs.writeFileString(path.join(fixture, "r3code.desktop"), members.desktopEntry ?? r3Entry);
  // Like electron-builder's AppImage, the root icon links to its hicolor copy.
  const hicolor = path.join(fixture, "usr", "share", "icons", "hicolor", "512x512", "apps");
  yield* fs.makeDirectory(hicolor, { recursive: true });
  yield* fs.writeFileString(path.join(hicolor, "r3code.png"), "png");
  yield* fs.symlink(
    members.iconLink ?? "usr/share/icons/hicolor/512x512/apps/r3code.png",
    path.join(fixture, "r3code.png"),
  );
  yield* fs.writeFileString(
    path.join(fixture, "resources", "app-update.yml"),
    members.feed ?? r3Feed,
  );
  const file = path.join(root, name);
  yield* fs.writeFileString(
    file,
    [
      "#!/bin/sh",
      "set -e",
      '[ "$1" = "--appimage-extract" ] || exit 64',
      'mkdir -p "squashfs-root/$(dirname "$2")"',
      `cp -P "${fixture}/$2" "squashfs-root/$2"`,
      "",
    ].join("\n"),
  );
  yield* fs.chmod(file, 0o755);
  return file;
});

describe("R3 AppImage inspection", () => {
  it.effect("reads the packaged R3 build and refuses another app's desktop entry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "r3-appimage-" }),
        );
        const app = yield* inspectAppImage(yield* fakeAppImage(root, "R3.AppImage"));
        assert.include(app, { version: plan.version, commit, updateFeed: r3Feed });
        assert.equal(app.executable, `${root}/R3.AppImage`);

        const t3 = yield* fakeAppImage(root, "T3.AppImage", {
          desktopEntry: r3Entry.replace("x-scheme-handler/r3code", "x-scheme-handler/t3code"),
        });
        assert.isTrue(Result.isFailure(yield* Effect.result(inspectAppImage(t3))));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("verifies a release set against its channel file and the R3 feed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceCommit = commit.padEnd(40, "0");
        const output = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "r3-linux-set-" }),
        );
        const appImage = yield* fakeAppImage(output, plan.appImage);
        const bytes = yield* fs.readFile(appImage);
        const sha512 = NodeCrypto.createHash("sha512").update(bytes).digest("base64");
        const channelFile = (sha: string) =>
          `version: ${plan.version}\nfiles:\n  - url: ${plan.appImage}\n    sha512: ${sha}\n    size: ${bytes.length}\npath: ${plan.appImage}\nsha512: ${sha}\n`;
        yield* fs.writeFileString(path.join(output, plan.linuxMetadata), channelFile(sha512));

        const manifest = yield* verifyLinuxReleaseArtifacts(output, plan, sourceCommit);
        assert.equal(manifest.platform, "linux");
        assert.deepEqual(
          manifest.assets.map(({ name }) => name),
          [plan.appImage, plan.linuxMetadata],
        );
        const otherSource = yield* Effect.result(
          verifyLinuxReleaseArtifacts(output, plan, "f".repeat(40)),
        );
        assert.isTrue(Result.isFailure(otherSource));

        yield* fs.writeFileString(path.join(output, plan.linuxMetadata), channelFile("stale"));
        assert.isTrue(
          Result.isFailure(
            yield* Effect.result(verifyLinuxReleaseArtifacts(output, plan, sourceCommit)),
          ),
        );

        // electron-builder's default cache name is T3 Code's; such a build must never ship.
        const shared = yield* fakeAppImage(output, "shared.AppImage", {
          feed: r3Feed.replace("r3code-updater", "t3code-updater"),
        });
        yield* fs.rename(shared, appImage);
        yield* fs.writeFileString(path.join(output, plan.linuxMetadata), channelFile(sha512));
        const failure = yield* Effect.result(
          verifyLinuxReleaseArtifacts(output, plan, sourceCommit),
        );
        assert.isTrue(Result.isFailure(failure));
        if (Result.isFailure(failure)) assert.include(String(failure.failure), "R3 nightly feed");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("recognizes only R3's own desktop entry", () => {
    assert.isTrue(isR3DesktopEntry(r3Entry));
    assert.isFalse(isR3DesktopEntry(r3Entry.replace("R3 Code", "T3 Code")));
    assert.isFalse(isR3DesktopEntry(r3Entry.replace("r3code;", "r3code;x-scheme-handler/t3code;")));
  });
});

describe("R3 Linux install", () => {
  it("keeps the install and its swap files at version-free paths in one directory", () => {
    const paths = linuxInstallPaths("/home/u", "relative/data");
    assert.equal(paths.app, "/home/u/Applications/R3-Code.AppImage");
    assert.equal(paths.staged, "/home/u/Applications/.R3-Code.AppImage.new");
    assert.equal(paths.launcher, "/home/u/.local/share/applications/r3code.desktop");
    assert.equal(paths.profile, "/home/u/.config/r3code");
    assert.equal(linuxInstallPaths("/home/u", "/xdg").icon, "/xdg/icons/r3code.png");
    assert.equal(linuxInstallPaths("/home/u", undefined, "/cfg").profile, "/cfg/r3code");
  });

  it.effect("writes the app-menu launcher but leaves one R3 did not write", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "r3-launcher-" }),
        );
        const paths = linuxInstallPaths(root, `${root}/data`);
        yield* fs.makeDirectory(paths.dir);
        yield* fs.rename(yield* fakeAppImage(root, "R3.AppImage"), paths.app);
        yield* ensureLauncher(paths);
        const launcher = yield* fs.readFileString(paths.launcher);
        assert.equal(launcher, renderLauncherEntry({ appImage: paths.app, icon: paths.icon }));
        assert.include(launcher, "MimeType=x-scheme-handler/r3code;");
        assert.equal(yield* fs.readFileString(paths.icon), "png");

        yield* fs.writeFileString(paths.launcher, "[Desktop Entry]\nName=Mine\n");
        yield* ensureLauncher(paths);
        assert.equal(yield* fs.readFileString(paths.launcher), "[Desktop Entry]\nName=Mine\n");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses an icon that links outside the AppImage", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "r3-launcher-" }),
        );
        const paths = linuxInstallPaths(root, `${root}/data`);
        yield* fs.makeDirectory(paths.dir);
        yield* fs.writeFileString(`${root}/secret`, "host file");
        const app = yield* fakeAppImage(root, "R3.AppImage", { iconLink: `${root}/secret` });
        yield* fs.rename(app, paths.app);
        const result = yield* ensureLauncher(paths).pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        assert.isFalse(yield* fs.exists(paths.icon));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("quotes Exec paths for desktop entries", () => {
    const entry = renderLauncherEntry({
      appImage: '/home/u/My "Apps"/R3 100%.AppImage',
      icon: "/i.png",
    });
    // Quoting escapes `"` as `\"`; the string-value rule then doubles that backslash.
    assert.include(entry, 'Exec="/home/u/My \\\\"Apps\\\\"/R3 100%%.AppImage" %U');
  });
});

describe("R3 Linux processes", () => {
  it("reads the parent pid past a command name with parentheses", () => {
    assert.equal(parseStatPpid("4242 (r3 (code)) S 17 4242 4242 0"), 17);
  });

  it("reads the pid from a Chromium singleton lock", () => {
    assert.equal(singletonLockPid("ROG-553491"), 553491);
    assert.equal(singletonLockPid("my-host-12"), 12);
    assert.isUndefined(singletonLockPid("ROG-"));
  });

  it.effect("finds R3's main process through its profile's singleton lock", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // It reads /proc, which only Linux has.
        if ((yield* HostProcess.Platform) !== "linux") return;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "r3-lock-" }));
        const profile = `${root}/r3code`;
        yield* fs.makeDirectory(profile);
        assert.isUndefined(yield* profileMainPid(profile));

        // A stand-in for the Electron main process: any program named like R3's executable.
        yield* fs.makeDirectory(`${root}/bin`);
        yield* fs.copyFile(process.execPath, `${root}/bin/r3code`);
        const main = yield* start(`${root}/bin/r3code`, ["-e", "setTimeout(() => {}, 60_000)"]);
        yield* Effect.addFinalizer(() => main.kill().pipe(Effect.ignore));
        yield* fs.symlink(`ROG-${main.pid}`, `${profile}/SingletonLock`);
        assert.equal(yield* profileMainPid(profile), main.pid);

        // After a crash the lock stays behind, and its pid may now belong to another program.
        yield* fs.remove(`${profile}/SingletonLock`);
        yield* fs.symlink(`ROG-${process.pid}`, `${profile}/SingletonLock`);
        assert.isUndefined(yield* profileMainPid(profile));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("R3 Linux updater launch", () => {
  const base = {
    unit: "com.rohit3a.r3code.update.1.2",
    log: "/home/u/.r3-code/update.log",
    home: "/home/u",
    path: "/usr/bin:/bin",
    node: "/opt/node/bin/node",
    script: "/repo/scripts/r3-update.ts",
    args: ["--yes"],
  };

  it("hands the caller's graphical session to the updater unit", () => {
    const args = launchR3UpdaterLinuxArgs({
      ...base,
      env: { DISPLAY: ":0", XDG_RUNTIME_DIR: "/run/user/1000", SECRET_TOKEN: "x" },
    });
    assert.includeMembers(args ?? [], [
      "--user",
      "--setenv=DISPLAY=:0",
      "--setenv=XDG_RUNTIME_DIR=/run/user/1000",
      "--property=UnsetEnvironment=WAYLAND_DISPLAY",
    ]);
    assert.isFalse((args ?? []).some((arg) => arg.includes("SECRET_TOKEN")));
    assert.deepEqual(args?.slice(-4), [base.node, base.script, "--worker", "--yes"]);
  });

  it("keeps the user manager's session for a caller without a display", () => {
    const args = launchR3UpdaterLinuxArgs({ ...base, env: {} }) ?? [];
    assert.isFalse(args.some((arg) => arg.includes("DISPLAY")));
  });

  it("refuses values systemd would rewrite", () => {
    assert.isUndefined(launchR3UpdaterLinuxArgs({ ...base, log: "/tmp/100%.log", env: {} }));
  });
});

describe("R3 Linux builder", () => {
  it("runs as the caller with only the builder's own environment", () => {
    const args = linuxBuilderArgs({
      cwd: "/work/source",
      mounts: ["/work/source", "/repo/.git", "/out"],
      env: { T3CODE_HOME: "/tmp/home" },
      argv: ["pnpm", "install"],
      image: "r3code-linux-builder:abc",
      cache: "/cache-host",
      uid: 1000,
      gid: 1000,
    });
    assert.includeMembers(args, [
      "--user=1000:1000",
      "--volume=/cache-host:/cache",
      "--volume=/work/source:/work/source",
      "--volume=/repo/.git:/repo/.git",
      "--workdir=/work/source",
      "--env=HOME=/cache/home",
      "--env=T3CODE_HOME=/tmp/home",
    ]);
    assert.equal(args.filter((arg) => arg === "--volume=/work/source:/work/source").length, 1);
    assert.deepEqual(args.slice(-3), ["r3code-linux-builder:abc", "pnpm", "install"]);
  });
});

describe("R3 Linux smoke temp directory", () => {
  const assertFitsUnixSunPath = (home: string) => {
    // Linux sockaddr_un.sun_path is 108 bytes including the trailing NUL (107 usable UTF-8 bytes).
    for (const suffix of [
      "/scoped_dirXXXXXX/SingletonSocket",
      "/.org.chromium.Chromium.XXXXXX/SingletonSocket",
    ]) {
      assert.isAtMost(
        Buffer.byteLength(`${home}${suffix}`, "utf8"),
        107,
        `${home}${suffix} must fit in Linux AF_UNIX sun_path`,
      );
    }
  };

  // Pick a verified short base where `<base>/r3-s-XXXXXX/fb` stays within the 38-byte base limit.
  const makeShortFixtureRoot = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const base of ["/tmp", "/var/tmp"]) {
      const real = yield* fs.realPath(base).pipe(Effect.option);
      if (
        Option.isNone(real) ||
        Buffer.byteLength(path.join(real.value, "r3-s-XXXXXX", "fb"), "utf8") > 38
      ) {
        continue;
      }
      const dir = yield* fs
        .makeTempDirectoryScoped({ directory: real.value, prefix: "r3-s-" })
        .pipe(Effect.option);
      if (Option.isSome(dir)) return yield* fs.realPath(dir.value);
    }
    return assert.fail("expected /tmp or /var/tmp to resolve to a short writable directory");
  });

  it.effect("stays on a short caller TMPDIR and removes it when the scope closes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const shortBase = yield* makeShortFixtureRoot;
        let createdHome = "";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const home = yield* makeSmokeTempDir().pipe(
              Effect.provideService(HostProcess.Environment, { TMPDIR: shortBase }),
            );
            createdHome = home;
            assert.equal(path.dirname(home), shortBase);
            assert.isTrue(path.basename(home).startsWith("r3-update-smoke-"));
            assert.isTrue(yield* fs.exists(home));
            assertFitsUnixSunPath(home);
          }),
        );
        assert.isFalse(yield* fs.exists(createdHome));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "falls back to a short base when TMPDIR is too long directly, via symlink, or in UTF-8 bytes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const shortRoot = yield* makeShortFixtureRoot;
          const shortFallback = path.join(shortRoot, "fb");
          const longDir = path.join(shortRoot, "a".repeat(55));
          yield* fs.makeDirectory(shortFallback, { recursive: true });
          yield* fs.makeDirectory(longDir, { recursive: true });

          const symlinkToLong = path.join(shortRoot, "l");
          yield* fs.symlink(longDir, symlinkToLong);

          // 12 three-byte UTF-8 chars: short in JS UTF-16 code units, too long in UTF-8 bytes.
          const multibyteDir = path.join(shortRoot, "あ".repeat(12));
          yield* fs.makeDirectory(multibyteDir, { recursive: true });

          // Exact boundary: 107 - 46 (Chromium suffix) - 23 (/r3-update-smoke-XXXXXX) = 38 bytes.
          const atLimit = path.join(
            shortRoot,
            "x".repeat(38 - Buffer.byteLength(shortRoot, "utf8") - 1),
          );
          const overLimit = `${atLimit}x`;
          yield* fs.makeDirectory(atLimit, { recursive: true });
          yield* fs.makeDirectory(overLimit, { recursive: true });

          const atLimitHome = yield* makeSmokeTempDir([shortFallback]).pipe(
            Effect.provideService(HostProcess.Environment, { TMPDIR: atLimit }),
          );
          assert.equal(path.dirname(atLimitHome), atLimit);
          assert.equal(
            Buffer.byteLength(
              `${atLimitHome}/.org.chromium.Chromium.XXXXXX/SingletonSocket`,
              "utf8",
            ),
            107,
          );

          for (const candidate of [overLimit, longDir, symlinkToLong, multibyteDir]) {
            const home = yield* makeSmokeTempDir([shortFallback]).pipe(
              Effect.provideService(HostProcess.Environment, { TMPDIR: candidate }),
            );
            assert.equal(path.dirname(home), shortFallback);
            assertFitsUnixSunPath(home);
          }

          // Default fallback list resolves to a short system temp dir (/tmp or /var/tmp).
          const defaultHome = yield* makeSmokeTempDir().pipe(
            Effect.provideService(HostProcess.Environment, { TMPDIR: longDir }),
          );
          assert.notEqual(path.dirname(defaultHome), longDir);
          assertFitsUnixSunPath(defaultHome);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips missing, non-directory, unwritable, and too-long fallbacks and fails cleanly when none fit",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const shortRoot = yield* makeShortFixtureRoot;
          const longDir = path.join(shortRoot, "b".repeat(55));
          const shortFallback = path.join(shortRoot, "fb");
          const notADir = path.join(shortRoot, "file");
          const missing = path.join(shortRoot, "missing");
          yield* fs.makeDirectory(longDir, { recursive: true });
          yield* fs.makeDirectory(shortFallback, { recursive: true });
          yield* fs.writeFileString(notADir, "not a directory");

          // Long TMPDIR skips missing, non-dir, and too-long fallbacks to land on shortFallback.
          const home = yield* makeSmokeTempDir([missing, notADir, longDir, shortFallback]).pipe(
            Effect.provideService(HostProcess.Environment, { TMPDIR: longDir }),
          );
          assert.equal(path.dirname(home), shortFallback);
          assertFitsUnixSunPath(home);

          // Unset/empty TMPDIR honors short TMP before fallbacks.
          const fromTmp = yield* makeSmokeTempDir([missing]).pipe(
            Effect.provideService(HostProcess.Environment, { TMPDIR: "", TMP: shortFallback }),
          );
          assert.equal(path.dirname(fromTmp), shortFallback);
          assertFitsUnixSunPath(fromTmp);

          // Unwritable short TMPDIR (when not root) falls back and surfaces the real OS error if all fail.
          if ((yield* HostProcess.UserId) !== 0) {
            const readOnlyDir = path.join(shortRoot, "ro");
            yield* fs.makeDirectory(readOnlyDir);
            yield* fs.chmod(readOnlyDir, 0o555);
            yield* Effect.addFinalizer(() => fs.chmod(readOnlyDir, 0o755).pipe(Effect.ignore));

            const fromReadOnly = yield* makeSmokeTempDir([shortFallback]).pipe(
              Effect.provideService(HostProcess.Environment, { TMPDIR: readOnlyDir }),
            );
            assert.equal(path.dirname(fromReadOnly), shortFallback);
            assertFitsUnixSunPath(fromReadOnly);

            const readOnlyFailed = yield* makeSmokeTempDir([missing]).pipe(
              Effect.provideService(HostProcess.Environment, { TMPDIR: readOnlyDir }),
              Effect.result,
            );
            assert.isTrue(Result.isFailure(readOnlyFailed));
            if (Result.isFailure(readOnlyFailed)) {
              assert.include(String(readOnlyFailed.failure), "create R3 smoke temp directory");
              assert.include(String(readOnlyFailed.failure), "last error:");
            }
          }

          // No usable short directory fails cleanly with UpdateError instead of creating in longDir.
          const failed = yield* makeSmokeTempDir([missing, notADir, longDir]).pipe(
            Effect.provideService(HostProcess.Environment, { TMPDIR: longDir }),
            Effect.result,
          );
          assert.isTrue(Result.isFailure(failed));
          if (Result.isFailure(failed)) {
            assert.include(String(failed.failure), "create R3 smoke temp directory");
          }
          assert.deepEqual(yield* fs.readDirectory(longDir), []);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
