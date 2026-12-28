import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { join, win32 } from "node:path";
import { promisify } from "node:util";
import {
  faultlinePlatformPaths,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";

const execute = promisify(execFile);
const userSidPattern = /^S-1-\d{1,20}(?:-\d{1,10}){1,15}$/;

export async function currentWindowsUserSid(): Promise<string> {
  if (process.platform !== "win32") {
    throw new Error("Windows user identity is unavailable on this platform.");
  }
  const result = await execute("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 16 * 1024,
  });
  const sid = result.stdout.match(/S-1-\d{1,20}(?:-\d{1,10}){1,15}/)?.[0];
  return validatedSid(sid);
}

export async function faultlinePathsForWindowsUser(
  sid: string,
  profileResolver: (value: string) => Promise<string> = windowsProfileForSid,
): Promise<FaultlinePlatformPaths> {
  const profile = win32.resolve(await profileResolver(validatedSid(sid)));
  if (!/^[A-Za-z]:\\/.test(profile)) {
    throw new Error("Faultline requires a local Windows user profile.");
  }
  const canonical = await realpath(profile);
  return faultlinePlatformPaths({
    platform: "windows",
    home: canonical,
    localAppData: join(canonical, "AppData", "Local"),
  });
}

export function parseWindowsUserSid(arguments_: readonly string[]): string {
  const index = arguments_.indexOf("--faultline-user-sid");
  if (index < 0 || index !== arguments_.lastIndexOf("--faultline-user-sid")) {
    throw new Error("The elevated enrollment user identity is missing or ambiguous.");
  }
  return validatedSid(arguments_[index + 1]);
}

async function windowsProfileForSid(sid: string): Promise<string> {
  if (process.platform !== "win32") {
    throw new Error("Windows user profiles are unavailable on this platform.");
  }
  const registry = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "reg.exe",
  );
  const result = await execute(
    registry,
    [
      "QUERY",
      `HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\${sid}`,
      "/v",
      "ProfileImagePath",
    ],
    {
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    },
  );
  const profile = result.stdout.match(
    /^\s*ProfileImagePath\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/mi,
  )?.[1];
  if (!profile) {
    throw new Error("The original Windows user profile was not found.");
  }
  return expandWindowsEnvironment(profile);
}

function validatedSid(value: string | undefined): string {
  if (!value || !userSidPattern.test(value)) {
    throw new Error("The Windows user SID is invalid.");
  }
  return value;
}

function expandWindowsEnvironment(value: string): string {
  const environment = new Map(
    Object.entries(process.env).map(([name, entry]) => [
      name.toLowerCase(),
      entry,
    ]),
  );
  return value.replace(/%([^%]+)%/g, (match, name: string) =>
    environment.get(name.toLowerCase()) ?? match);
}
