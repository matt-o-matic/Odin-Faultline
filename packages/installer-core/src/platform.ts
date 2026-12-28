import { arch, platform, release } from "node:os";
import type { AgentPlatform } from "@faultline/contracts";

export function currentPlatform(): AgentPlatform {
  const os = platform() === "win32" ? "windows" : platform() === "darwin" ? "macos" : "linux";
  return { os, architecture: arch(), version: release() };
}
