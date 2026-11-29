import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopCliCommand from "../app/DesktopCliCommand.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

/** Counts PowerShell runs: every PATH read or write on Windows is one. */
const countingPowerShell = () => {
  const calls = { count: 0 };
  const spawner = ChildProcessSpawner.make(() =>
    Effect.sync(() => {
      calls.count += 1;
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(Buffer.from("C:\\Tools").toString("base64"))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { calls, spawner };
};

const windowsCommand = (appFlavor: "standard" | "r3") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const baseDir = path.join(home, appFlavor === "r3" ? ".r3-code" : ".t3");
    yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
    const powershell = countingPowerShell();
    const environment = DesktopEnvironment.DesktopEnvironment.of({
      path,
      platform: "win32",
      appFlavor,
      isPackaged: true,
      homeDirectory: home,
      baseDir,
      stateDir: path.join(baseDir, "userdata"),
      desktopSettingsPath: path.join(baseDir, "userdata", "desktop-settings.json"),
      serverRoot: path.join(home, "app", "resources", "server.asar"),
      appImagePath: Option.none(),
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);
    const command = yield* DesktopCliCommand.make.pipe(
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
      Effect.provideService(HostProcess.Environment, { PATH: "C:\\Tools" }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, powershell.spawner),
    );
    return { command, calls: powershell.calls, baseDir };
  });

it.layer(NodeServices.layer)("R3 CLI command on Windows", (it) => {
  it.effect("never reads or writes PATH, so T3 Code's t3 keeps running", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { command, calls, baseDir } = yield* windowsCommand("r3");

      yield* command.installOnFirstLaunch;
      const state = yield* command.state;
      assert.isFalse(state.supported);
      assert.isNull(state.installedPath);
      const install = yield* Effect.result(command.install);
      assert.isTrue(Result.isFailure(install));
      assert.isTrue(Result.isFailure(yield* Effect.result(command.addToPath)));
      assert.isFalse((yield* command.uninstall).supported);
      assert.equal(calls.count, 0);
      assert.isFalse(yield* fs.exists(path.join(baseDir, "bin")));
    }),
  );

  it.effect("still edits PATH for official T3 Code on Windows", () =>
    Effect.gen(function* () {
      const { command, calls } = yield* windowsCommand("standard");
      // PowerShell reads the user PATH, appends the launcher's folder, then reads it back.
      yield* command.install;
      assert.equal(calls.count, 3);
    }),
  );
});

/** Builds R3's command service in a fresh home, after `setup` lays out that home's files. */
const posixCommand = <E = never, R = never>(
  platform: "darwin" | "linux",
  setup: (home: string, baseDir: string) => Effect.Effect<void, E, R> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const baseDir = path.join(home, ".r3-code");
    yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
    yield* setup(home, baseDir);
    const environment = DesktopEnvironment.DesktopEnvironment.of({
      path,
      platform,
      appFlavor: "r3",
      isPackaged: true,
      homeDirectory: home,
      baseDir,
      stateDir: path.join(baseDir, "userdata"),
      desktopSettingsPath: path.join(baseDir, "userdata", "desktop-settings.json"),
      serverRoot: path.join(home, "app", "resources", "server.asar"),
      appImagePath: Option.none(),
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);
    const command = yield* DesktopCliCommand.make.pipe(
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
      Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, countingPowerShell().spawner),
    );
    return { command, home, baseDir };
  });

it.layer(NodeServices.layer)("R3 CLI command on macOS and Linux", (it) => {
  it.effect.each(["darwin", "linux"] as const)("never installs t3 on %s", (platform) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { command, home } = yield* posixCommand(platform);

      yield* command.installOnFirstLaunch;
      assert.isFalse((yield* command.state).supported);
      assert.isTrue(Result.isFailure(yield* Effect.result(command.install)));
      assert.isTrue(Result.isFailure(yield* Effect.result(command.addToPath)));
      assert.isFalse(yield* fs.exists(path.join(home, ".local", "bin", "t3")));
      assert.isFalse(yield* fs.exists(path.join(home, "bin", "t3")));
    }),
  );

  it.effect("removes the t3 link an older R3 build added and keeps T3 Code's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const links = { r3: "", t3: "", t3Launcher: "", r3Launcher: "" };
      const { command } = yield* posixCommand("darwin", (home, baseDir) =>
        Effect.gen(function* () {
          links.r3Launcher = path.join(baseDir, "bin", "t3");
          links.t3Launcher = path.join(home, ".t3", "bin", "t3");
          for (const launcher of [links.r3Launcher, links.t3Launcher]) {
            yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
            yield* fs.writeFileString(launcher, "#!/bin/sh\n");
          }
          links.r3 = path.join(home, ".local", "bin", "t3");
          links.t3 = path.join(home, "bin", "t3");
          yield* fs.makeDirectory(path.dirname(links.r3), { recursive: true });
          yield* fs.makeDirectory(path.dirname(links.t3), { recursive: true });
          yield* fs.symlink(links.r3Launcher, links.r3);
          yield* fs.symlink(links.t3Launcher, links.t3);
        }),
      );

      // Building the service removed it, without waiting for the shell PATH.
      assert.isFalse(yield* fs.exists(links.r3));
      assert.equal(yield* fs.readLink(links.t3), links.t3Launcher);
      assert.isTrue(yield* fs.exists(links.r3Launcher));
      // Recovery screens can run R3's launcher by path.
      assert.equal((yield* command.state).launcherPath, links.r3Launcher);
    }),
  );

  it.effect("keeps a relative link, even one that names R3's launcher", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const paths = { link: "", other: "" };
      yield* posixCommand("linux", (home, baseDir) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.join(baseDir, "bin"), { recursive: true });
          yield* fs.writeFileString(path.join(baseDir, "bin", "t3"), "#!/bin/sh\n");
          // ~/bin is a symlink to /opt/tools/bin, so ../.r3-code/bin/t3 from it is /opt/tools/...
          const tools = path.join(home, "opt", "tools");
          paths.other = path.join(tools, ".r3-code", "bin", "t3");
          yield* fs.makeDirectory(path.dirname(paths.other), { recursive: true });
          yield* fs.writeFileString(paths.other, "#!/bin/sh\n");
          yield* fs.makeDirectory(path.join(tools, "bin"), { recursive: true });
          yield* fs.symlink(path.join(tools, "bin"), path.join(home, "bin"));
          paths.link = path.join(home, "bin", "t3");
          yield* fs.symlink("../.r3-code/bin/t3", paths.link);
        }),
      );

      assert.equal(yield* fs.readLink(paths.link), "../.r3-code/bin/t3");
    }),
  );

  it.effect("leaves a plain t3 file alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const paths = { file: "" };
      yield* posixCommand("linux", (home) =>
        Effect.gen(function* () {
          paths.file = path.join(home, ".local", "bin", "t3");
          yield* fs.makeDirectory(path.dirname(paths.file), { recursive: true });
          yield* fs.writeFileString(paths.file, "#!/bin/sh\n");
        }),
      );

      assert.isTrue(yield* fs.exists(paths.file));
    }),
  );

  it.effect("reports no launcher when a folder sits where it would be", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { command } = yield* posixCommand("linux", (_home, baseDir) =>
        fs.makeDirectory(path.join(baseDir, "bin", "t3"), { recursive: true }),
      );

      assert.isNull((yield* command.state).launcherPath);
    }),
  );
});
