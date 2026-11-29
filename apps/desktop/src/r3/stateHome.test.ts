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
