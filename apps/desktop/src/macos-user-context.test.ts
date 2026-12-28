import { describe, expect, it, vi } from "vitest";
import {
  currentMacosUserId,
  faultlinePathsForMacosUser,
  parseMacosUserId,
  resolveMacosUserHome,
} from "./macos-user-context.js";

describe("macOS owning-user context", () => {
  it("accepts one bounded non-root uid and rejects ambiguous or root input", () => {
    expect(parseMacosUserId(["manager", "--faultline-user-id", "501"])).toBe(501);
    expect(() => parseMacosUserId(["--faultline-user-id", "0"])).toThrow(/invalid/i);
    expect(() => parseMacosUserId([
      "--faultline-user-id", "501", "--faultline-user-id", "502",
    ])).toThrow(/ambiguous/i);
    expect(currentMacosUserId("darwin", () => 501)).toBe(501);
    expect(() => currentMacosUserId("darwin", () => 0)).toThrow(/non-root/i);
    expect(() => currentMacosUserId("win32", () => 501)).toThrow(/non-root/i);
  });

  it("derives a canonical, uid-owned home through the local directory service", async () => {
    const runner = vi.fn(async (_command: string, arguments_: readonly string[]) =>
      arguments_.includes("-search")
        ? "owner 501\n"
        : "NFSHomeDirectory: /Users/owner\nUniqueID: 501\n");
    const inspect = vi.fn(async () => ({
      canonicalPath: "/System/Volumes/Data/Users/owner",
      ownerId: 501,
      directory: true,
    }));
    await expect(resolveMacosUserHome(501, runner, inspect))
      .resolves.toBe("/System/Volumes/Data/Users/owner");
    const paths = await faultlinePathsForMacosUser(501, runner, inspect);
    expect(paths.user.data).toContain(
      "/System/Volumes/Data/Users/owner/Library/Application Support/Faultline",
    );
    expect(paths.machine.install).toBe("/Library/Application Support/Faultline");
  });

  it("rejects changed records, multiple accounts, and foreign-owned homes", async () => {
    const inspect = vi.fn(async () => ({
      canonicalPath: "/Users/owner",
      ownerId: 777,
      directory: true,
    }));
    await expect(resolveMacosUserHome(
      501,
      async (_command, arguments_) => arguments_.includes("-search")
        ? "owner 501\nother 501\n"
        : "",
      inspect,
    )).rejects.toThrow(/exactly one/i);
    await expect(resolveMacosUserHome(
      501,
      async (_command, arguments_) => arguments_.includes("-search")
        ? "owner 501\n"
        : "NFSHomeDirectory: /Users/owner\nUniqueID: 502\n",
      inspect,
    )).rejects.toThrow(/changed/i);
    await expect(resolveMacosUserHome(
      501,
      async (_command, arguments_) => arguments_.includes("-search")
        ? "owner 501\n"
        : "NFSHomeDirectory: /Users/owner\nUniqueID: 501\n",
      inspect,
    )).rejects.toThrow(/ownership/i);
  });
});
