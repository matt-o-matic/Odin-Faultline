import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  inspectLinuxCommandLink,
  installLinuxCommandLink,
  linuxCommandPath,
  removeLinuxCommandLink,
} from "./linux-cli.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("Linux Faultline command link", () => {
  it("atomically installs and advances only to a signed release launcher", async () => {
    const { paths } = await fixture();
    const first = await signedLauncher(paths.user.developerInstall, "0.1.0");
    const second = await signedLauncher(paths.user.developerInstall, "0.2.0");

    await installLinuxCommandLink(paths, first);
    await expect(inspectLinuxCommandLink(paths)).resolves.toEqual({
      path: linuxCommandPath(paths),
      target: first,
    });
    await installLinuxCommandLink(paths, second);
    await expect(inspectLinuxCommandLink(paths)).resolves.toMatchObject({
      target: second,
    });
  });

  it("refuses to overwrite an unrelated user command", async () => {
    const { paths } = await fixture();
    const target = linuxCommandPath(paths);
    await mkdir(paths.user.bin!, { recursive: true });
    await writeFile(target, "#!/bin/sh\necho unrelated\n", "utf8");
    const launcher = await signedLauncher(
      paths.user.developerInstall,
      "0.1.0",
    );

    await expect(installLinuxCommandLink(paths, launcher)).rejects.toThrow(
      /not a managed symbolic link/i,
    );
    await expect(readFile(target, "utf8")).resolves.toContain("unrelated");
  });

  it("refuses a symbolic link outside signed Faultline releases", async () => {
    const { root, paths } = await fixture();
    await mkdir(paths.user.bin!, { recursive: true });
    const outside = join(root, "outside");
    await writeFile(outside, "outside", "utf8");
    await symlink(outside, linuxCommandPath(paths), "file");

    await expect(inspectLinuxCommandLink(paths)).rejects.toThrow(/outside/i);
  });

  it("removes only the exact managed link requested by rollback", async () => {
    const { paths } = await fixture();
    const first = await signedLauncher(paths.user.developerInstall, "0.1.0");
    const second = await signedLauncher(paths.user.developerInstall, "0.2.0");
    await installLinuxCommandLink(paths, first);

    await removeLinuxCommandLink(paths, second);
    await expect(inspectLinuxCommandLink(paths)).resolves.toMatchObject({
      target: first,
    });
    await removeLinuxCommandLink(paths, first);
    await expect(inspectLinuxCommandLink(paths)).resolves.toBeUndefined();
  });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "faultline-linux-cli-link-"));
  temporaryDirectories.push(root);
  const userRoot = join(root, "user");
  const machineRoot = join(root, "machine");
  return {
    root,
    paths: {
      platform: "linux" as const,
      supervision: {
        developerRegistrationRoot: join(userRoot, "services"),
        intakeRegistrationRoot: join(machineRoot, "services"),
      },
      user: {
        root: userRoot,
        config: join(userRoot, "config"),
        data: join(userRoot, "data"),
        logs: join(userRoot, "logs"),
        runtime: join(userRoot, "runtime"),
        developerInstall: join(userRoot, "app"),
        worktrees: join(userRoot, "worktrees"),
        bin: join(root, "home", ".local", "bin"),
      },
      machine: {
        install: join(machineRoot, "install"),
        config: join(machineRoot, "config"),
        data: join(machineRoot, "data"),
        logs: join(machineRoot, "logs"),
        runtime: join(machineRoot, "runtime"),
      },
    },
  };
}

async function signedLauncher(
  developerInstall: string,
  version: string,
): Promise<string> {
  const path = join(
    developerInstall,
    "releases",
    version,
    "bin",
    "faultline",
  );
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "#!/bin/sh\nexit 0\n", "utf8");
  return path;
}
