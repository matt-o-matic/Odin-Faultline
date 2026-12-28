import { describe, expect, it } from "vitest";
import {
  currentWindowsUserSid,
  faultlinePathsForWindowsUser,
  parseWindowsUserSid,
} from "./windows-user-context.js";

const sid = "S-1-5-21-111111111-222222222-333333333-1001";

describe("Windows enrollment user context", () => {
  it("accepts one bounded SID argument and rejects ambiguity", () => {
    expect(parseWindowsUserSid([
      "Faultline.exe",
      "--faultline-user-sid",
      sid,
    ])).toBe(sid);
    expect(() => parseWindowsUserSid([
      "Faultline.exe",
      "--faultline-user-sid",
      sid,
      "--faultline-user-sid",
      sid,
    ])).toThrow(/ambiguous/i);
    expect(() => parseWindowsUserSid([
      "Faultline.exe",
      "--faultline-user-sid",
      "not-a-sid",
    ])).toThrow(/invalid/i);
    expect(parseWindowsUserSid([
      "Faultline.exe",
      "--faultline-user-sid",
      "S-1-12-1-111111111-222222222-333333333-444444444",
    ])).toBe("S-1-12-1-111111111-222222222-333333333-444444444");
  });

  it.runIf(process.platform === "win32")(
    "derives only the original profile's user roots while retaining local machine roots",
    async () => {
      const profile = process.env.USERPROFILE!;
      const paths = await faultlinePathsForWindowsUser(
        sid,
        async () => profile,
      );
      expect(paths.platform).toBe("windows");
      expect(paths.user.root.toLowerCase()).toBe(
        `${profile}\\AppData\\Local\\Faultline`.toLowerCase(),
      );
      expect(paths.machine.install.toLowerCase()).toBe(
        `${process.env.ProgramFiles}\\Faultline`.toLowerCase(),
      );
    },
  );

  it.runIf(process.platform === "win32")(
    "resolves the current user's registered profile without exposing the SID",
    async () => {
      const paths = await faultlinePathsForWindowsUser(
        await currentWindowsUserSid(),
      );
      expect(paths.user.root.toLowerCase()).toBe(
        `${process.env.LOCALAPPDATA}\\Faultline`.toLowerCase(),
      );
    },
    120_000,
  );
});
