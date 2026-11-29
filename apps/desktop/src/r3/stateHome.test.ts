// @effect-diagnostics nodeBuiltinImport:off - the symlink case needs a real directory tree.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { resolveDesktopBaseDir } from "../app/DesktopStatePaths.ts";
import { isOfficialT3Home } from "./stateHome.ts";

const windowsHome = "C:\\Users\\Alice";
const joinPath = (first: string, ...segments: string[]) => [first, ...segments].join("\\");
const officialHome = joinPath(windowsHome, ".t3");
const resolveOnWindows = (t3Home: string, appFlavor: "standard" | "r3") =>
  resolveDesktopBaseDir({
    homeDirectory: windowsHome,
    joinPath,
    t3Home: Option.some(t3Home),
    appFlavor,
  });

describe("R3 on Windows", () => {
  it.each([
    "C:\\Users\\Alice\\.t3",
    "C:\\Users\\Alice\\.t3\\",
    "C:\\Users\\Alice\\.t3\\\\",
    "c:\\users\\alice\\.T3",
    "C:/Users/Alice/.t3",
    "C:/Users/Alice/.t3/",
    "C:\\Users\\Alice\\\\.t3",
    "C:\\Users\\Alice\\.\\.t3",
    "C:\\Users\\Bob\\..\\Alice\\.t3",
    "\\\\?\\C:\\Users\\Alice\\.t3",
    "  C:\\Users\\Alice\\.t3  ",
  ])("ignores an inherited T3CODE_HOME of %s", (inherited) => {
    assert.isTrue(isOfficialT3Home(inherited, officialHome));
    assert.equal(resolveOnWindows(inherited, "r3"), "C:\\Users\\Alice\\.r3-code");
    assert.equal(resolveOnWindows(inherited, "standard"), inherited.trim());
  });

  it.each([
    "C:\\Users\\Alice\\.t3-other",
    "C:\\Users\\Alice\\.t3\\nested",
    "D:\\Users\\Alice\\.t3",
    "C:\\Users\\Bob\\.t3",
    "C:\\Users\\Alice\\.r3-code",
  ])("keeps an explicit T3CODE_HOME of %s", (explicit) => {
    assert.isFalse(isOfficialT3Home(explicit, officialHome));
    assert.equal(resolveOnWindows(explicit, "r3"), explicit);
  });

  it("keeps POSIX homes case-sensitive", () => {
    assert.isTrue(isOfficialT3Home("/home/alice//.t3/", "/home/alice/.t3"));
    assert.isFalse(isOfficialT3Home("/home/alice/.T3", "/home/alice/.t3"));
  });
});

describe("R3 on macOS and Linux", () => {
  it("ignores an inherited T3CODE_HOME with an unexpanded ~", () => {
    assert.isTrue(isOfficialT3Home("~/.t3", "/home/alice/.t3"));
    assert.isTrue(isOfficialT3Home("~/.t3/", "/home/alice/.t3"));
    assert.isTrue(isOfficialT3Home("~\\.t3", "/home/alice/.t3"));
    assert.isTrue(isOfficialT3Home("~\\.t3", "C:\\Users\\Alice\\.t3"));
    assert.isFalse(isOfficialT3Home("~/.r3-code", "/home/alice/.t3"));
    assert.isFalse(isOfficialT3Home("~bob/.t3", "/home/alice/.t3"));
  });

  it("ignores an inherited T3CODE_HOME that is a symlink to T3 Code's home", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "r3-state-home-"));
    try {
      const official = NodePath.join(home, ".t3");
      NodeFS.mkdirSync(official);
      NodeFS.symlinkSync(official, NodePath.join(home, "t3-link"));
      NodeFS.mkdirSync(NodePath.join(home, ".r3-code"));
      assert.isTrue(isOfficialT3Home(NodePath.join(home, "t3-link"), official));
      assert.isTrue(isOfficialT3Home(NodePath.join(home, "t3-link", "..", ".t3"), official));
      assert.isFalse(isOfficialT3Home(NodePath.join(home, ".r3-code"), official));
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});
