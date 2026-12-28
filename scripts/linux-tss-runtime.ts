import { access } from "node:fs/promises";
import { resolve } from "node:path";

const runtimeSonames = [
  "libtss2-esys.so.0",
  "libtss2-sys.so.1",
  "libtss2-mu.so.0",
  "libtss2-rc.so.0",
  "libtss2-tctildr.so.0",
  "libtss2-tcti-device.so.0",
] as const;

export interface LinuxTssRuntimeLibrary {
  soname: string;
  source: string;
}

export async function resolveLinuxTssRuntimeLibraries(
  architecture: "x64" | "arm64",
): Promise<LinuxTssRuntimeLibrary[]> {
  if (process.platform !== "linux") {
    throw new Error("Linux TSS runtime libraries must be resolved on Linux.");
  }
  const triplet = architecture === "x64"
    ? "x86_64-linux-gnu"
    : "aarch64-linux-gnu";
  const directories = [
    resolve("/lib", triplet),
    resolve("/usr/lib", triplet),
    resolve("/usr/local/lib", triplet),
  ];
  const libraries: LinuxTssRuntimeLibrary[] = [];
  for (const soname of runtimeSonames) {
    const source = await firstExisting(
      directories.map((directory) => resolve(directory, soname)),
    );
    if (!source) {
      throw new Error(
        `Required packaged Linux TPM dependency ${soname} is unavailable.`,
      );
    }
    libraries.push({ soname, source });
  }
  return libraries;
}

async function firstExisting(paths: string[]): Promise<string | undefined> {
  for (const path of paths) {
    if (await access(path).then(() => true).catch(() => false)) return path;
  }
  return undefined;
}
