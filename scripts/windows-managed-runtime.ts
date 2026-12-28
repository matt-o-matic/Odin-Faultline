import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";
import {
  assertPortableExecutableArchitecture,
  type WindowsArchitecture,
} from "./portable-executable.js";

const execute = promisify(execFile);

const projects = {
  crypto: {
    project: "native/windows-crypto-helper/Faultline.WindowsCryptoHelper.csproj",
    artifact: "Faultline.WindowsCryptoHelper.exe",
  },
  service: {
    project: "native/windows-service-host/Faultline.WindowsServiceHost.csproj",
    artifact: "Faultline.WindowsServiceHost.exe",
  },
} as const;

export type WindowsManagedRuntimeKind = keyof typeof projects;

export async function buildWindowsManagedRuntime(
  kind: WindowsManagedRuntimeKind,
  architecture: WindowsArchitecture,
  target: string,
): Promise<string> {
  if (process.platform !== "win32") {
    throw new Error("Windows managed runtime helpers must be built on Windows.");
  }
  const definition = projects[kind];
  const output = await mkdtemp(resolve(tmpdir(), `faultline-windows-${kind}-${architecture}-`));
  const destination = resolve(target);
  try {
    await execute(
      "dotnet",
      [
        "publish",
        resolve(definition.project),
        "--configuration", "Release",
        "--runtime", `win-${architecture}`,
        "--self-contained", "true",
        "--output", output,
        "--nologo",
        "-p:PublishSingleFile=true",
        "-p:DebugType=None",
        "-p:DebugSymbols=false",
      ],
      {
        windowsHide: true,
        timeout: 5 * 60_000,
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    const built = await regularFile(resolve(output, definition.artifact));
    await assertPortableExecutableArchitecture(built, architecture);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(built, destination);
    await assertPortableExecutableArchitecture(destination, architecture);
    return destination;
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

export function managedRuntimeArtifactName(
  kind: WindowsManagedRuntimeKind,
): string {
  return basename(projects[kind].artifact);
}

async function regularFile(path: string): Promise<string> {
  const value = await lstat(path);
  if (!value.isFile() || value.isSymbolicLink() || value.size < 1024) {
    throw new Error("The Windows managed runtime build did not produce a regular executable.");
  }
  return realpath(path);
}
