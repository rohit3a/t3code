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
