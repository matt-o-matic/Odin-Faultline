import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RepositoryPolicySchema, type RepositoryPolicy } from "@faultline/contracts";
import { runCommand, type CommandRunner } from "./process.js";
import { cloneRepositoryCheckout, discoverRepositoryCheckouts } from "./repository-service.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })));
});

describe("developer-station repository discovery", () => {
  it("discovers an existing checkout by Git remote without trusting its folder name", async () => {
    const sourceRoot = await temporarySourceRoot();
    const checkout = join(sourceRoot, "customer", "renamed-local-folder");
    await mkdir(join(sourceRoot, "customer"));
    await runCommand("git", ["init", checkout]);
    await runCommand("git", ["remote", "add", "origin", "git@github.com:example/payments.git"], { cwd: checkout });

    const [state] = await discoverRepositoryCheckouts([policy("example/payments")], "dev_test", [sourceRoot]);

    expect(state).toMatchObject({ status: "available", repositorySlug: "example/payments", path: checkout });
  });

  it("reports checkout-required and never chooses a destination itself", async () => {
    const sourceRoot = await temporarySourceRoot();
    const [state] = await discoverRepositoryCheckouts([policy("example/missing")], "dev_test", [sourceRoot]);

    expect(state).toMatchObject({ status: "checkout-required", repositorySlug: "example/missing" });
    expect(state?.path).toBeUndefined();
  });

  it("does not inspect repositories that are not assigned to this station", async () => {
    const sourceRoot = await temporarySourceRoot();
    const states = await discoverRepositoryCheckouts([
      RepositoryPolicySchema.parse({
        ...policy("example/missing"),
        eligibleStationIds: ["dev_other"],
      }),
    ], "dev_test", [sourceRoot]);

    expect(states).toEqual([]);
  });

  it("requires a Hub selection when multiple matching checkouts exist", async () => {
    const sourceRoot = await temporarySourceRoot();
    for (const folder of ["payments-one", "payments-two"]) {
      const checkout = join(sourceRoot, folder);
      await runCommand("git", ["init", checkout]);
      await runCommand(
        "git",
        ["remote", "add", "origin", "git@github.com:example/payments.git"],
        { cwd: checkout },
      );
    }

    const [state] = await discoverRepositoryCheckouts(
      [policy("example/payments")],
      "dev_test",
      [sourceRoot],
    );

    expect(state).toMatchObject({
      status: "failed",
      repositorySlug: "example/payments",
    });
    expect(state?.detail).toMatch(/more than one/i);
    expect(state?.path).toBeUndefined();
  });

  it("bounds Git discovery and skips broad non-repository trees before execution", async () => {
    const sourceRoots = await Promise.all([
      temporarySourceRoot(),
      temporarySourceRoot(),
    ]);
    for (const [rootIndex, sourceRoot] of sourceRoots.entries()) {
      for (let index = 0; index < 100; index += 1) {
        await mkdir(join(sourceRoot, `non-repository-${index}`, "nested"), {
          recursive: true,
        });
      }
      await mkdir(join(sourceRoot, `repository-${rootIndex}`, ".git"), {
        recursive: true,
      });
    }

    let activeCommands = 0;
    let maximumConcurrency = 0;
    const invocations: Array<{ args: string[]; cwd?: string }> = [];
    const commandRunner: CommandRunner = async (_command, args, options) => {
      activeCommands += 1;
      maximumConcurrency = Math.max(maximumConcurrency, activeCommands);
      invocations.push({ args, cwd: options?.cwd });
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeCommands -= 1;
      if (args[0] === "rev-parse") return { stdout: "true\n", stderr: "" };
      const repository = basename(options?.cwd ?? "");
      return {
        stdout: `git@github.com:example/${repository}.git\n`,
        stderr: "",
      };
    };

    const states = await discoverRepositoryCheckouts([
      policy("example/repository-0"),
      policy("example/repository-1"),
    ], "dev_test", sourceRoots, commandRunner);

    expect(invocations).toHaveLength(10);
    expect(invocations.filter(({ args }) => args[0] === "rev-parse")).toHaveLength(4);
    expect(maximumConcurrency).toBe(1);
    expect(activeCommands).toBe(0);
    expect(states).toEqual([
      expect.objectContaining({
        repositorySlug: "example/repository-0",
        status: "available",
      }),
      expect.objectContaining({
        repositorySlug: "example/repository-1",
        status: "available",
      }),
    ]);
  });

  it("does not replace an invalid tenant-selected path with another checkout", async () => {
    const sourceRoot = await temporarySourceRoot();
    const selected = join(sourceRoot, "selected");
    const other = join(sourceRoot, "other");
    await mkdir(selected);
    await runCommand("git", ["init", other]);
    await runCommand(
      "git",
      ["remote", "add", "origin", "git@github.com:example/payments.git"],
      { cwd: other },
    );
    const configured = RepositoryPolicySchema.parse({
      ...policy("example/payments"),
      checkoutSelections: [{ stationId: "dev_test", path: selected }],
    });

    const [state] = await discoverRepositoryCheckouts(
      [configured],
      "dev_test",
      [sourceRoot],
    );

    expect(state).toMatchObject({
      status: "failed",
      path: selected,
    });
  });

  it("rejects a clone destination that is not an exact configured source folder", async () => {
    const sourceRoot = await temporarySourceRoot();
    const nested = join(sourceRoot, "unapproved");
    await mkdir(nested);

    await expect(cloneRepositoryCheckout({
      stationId: "dev_test",
      repositorySlug: "example/payments",
      destinationRoot: nested,
    }, [policy("example/payments")], "dev_test", [sourceRoot])).rejects.toThrow(/configured source folders/i);
  });

  it("does not accept a matching checkout reached through a symlink escape", async () => {
    const sourceRoot = await temporarySourceRoot();
    const outside = await temporarySourceRoot();
    await runCommand("git", ["init", outside]);
    await runCommand("git", ["remote", "add", "origin", "git@github.com:example/payments.git"], { cwd: outside });
    const linked = join(sourceRoot, "payments");
    await symlink(outside, linked, process.platform === "win32" ? "junction" : "dir");
    const escaped = RepositoryPolicySchema.parse({ ...policy("example/payments"), localPath: linked });

    const [state] = await discoverRepositoryCheckouts([escaped], "dev_test", [sourceRoot]);

    expect(state).toMatchObject({
      status: "failed",
      repositorySlug: "example/payments",
      path: linked,
    });
  });

  it("materializes only the exact Hub-selected checkout and adopts safe retries", async () => {
    const sourceRoot = await temporarySourceRoot();
    const target = join(sourceRoot, "payments");
    const configured = RepositoryPolicySchema.parse({
      ...policy("example/payments"),
      checkoutSelections: [{ stationId: "dev_test", path: target }],
    });
    let materializations = 0;
    const materialize = async (_policy: RepositoryPolicy, destination: string) => {
      materializations += 1;
      await runCommand("git", ["init", destination]);
      await runCommand(
        "git",
        ["remote", "add", "origin", "git@github.com:example/payments.git"],
        { cwd: destination },
      );
    };
    const request = {
      stationId: "dev_test" as const,
      repositorySlug: "example/payments",
      destinationRoot: sourceRoot,
    };

    const created = await cloneRepositoryCheckout(
      request,
      [configured],
      "dev_test",
      [sourceRoot],
      materialize,
    );
    const adopted = await cloneRepositoryCheckout(
      request,
      [configured],
      "dev_test",
      [sourceRoot],
      materialize,
    );

    expect(created).toMatchObject({ status: "available", path: target });
    expect(adopted.detail).toMatch(/existing checkout/i);
    expect(materializations).toBe(1);
  });

  it("rejects a command that no longer matches desired state", async () => {
    const sourceRoot = await temporarySourceRoot();
    const configured = RepositoryPolicySchema.parse({
      ...policy("example/payments"),
      checkoutSelections: [{
        stationId: "dev_test",
        path: join(sourceRoot, "different"),
      }],
    });

    await expect(cloneRepositoryCheckout({
      stationId: "dev_test",
      repositorySlug: "example/payments",
      destinationRoot: sourceRoot,
    }, [configured], "dev_test", [sourceRoot], async () => undefined))
      .rejects.toThrow(/tenant-selected desired-state path/i);
  });

  it("rejects a source-folder symlink before provider execution", async () => {
    const canonicalRoot = await temporarySourceRoot();
    const parent = await temporarySourceRoot();
    const linkedRoot = join(parent, "linked");
    await symlink(
      canonicalRoot,
      linkedRoot,
      process.platform === "win32" ? "junction" : "dir",
    );
    const configured = RepositoryPolicySchema.parse({
      ...policy("example/payments"),
      checkoutSelections: [{
        stationId: "dev_test",
        path: join(linkedRoot, "payments"),
      }],
    });
    let called = false;

    await expect(cloneRepositoryCheckout({
      stationId: "dev_test",
      repositorySlug: "example/payments",
      destinationRoot: linkedRoot,
    }, [configured], "dev_test", [linkedRoot], async () => {
      called = true;
    })).rejects.toThrow(/non-symlink source folder/i);
    expect(called).toBe(false);
  });

  it("cleans only marked partial clone staging and then retries successfully", async () => {
    const sourceRoot = await temporarySourceRoot();
    const target = join(sourceRoot, "payments");
    const configured = RepositoryPolicySchema.parse({
      ...policy("example/payments"),
      checkoutSelections: [{ stationId: "dev_test", path: target }],
    });
    const request = {
      stationId: "dev_test" as const,
      repositorySlug: "example/payments",
      destinationRoot: sourceRoot,
    };

    await expect(cloneRepositoryCheckout(
      request,
      [configured],
      "dev_test",
      [sourceRoot],
      async (_policy, stagingCheckout) => {
        await mkdir(stagingCheckout);
        await writeFile(join(stagingCheckout, "partial.txt"), "partial");
        throw new Error("simulated interrupted provider clone");
      },
    )).rejects.toThrow(/simulated interrupted/i);
    expect((await readdir(sourceRoot)).filter((entry) =>
      entry.startsWith(".faultline-clone-"))).toEqual([]);

    const checkout = await cloneRepositoryCheckout(
      request,
      [configured],
      "dev_test",
      [sourceRoot],
      async (_policy, stagingCheckout) => {
        await runCommand("git", ["init", stagingCheckout]);
        await runCommand(
          "git",
          ["remote", "add", "origin", "git@github.com:example/payments.git"],
          { cwd: stagingCheckout },
        );
      },
    );
    expect(checkout).toMatchObject({ status: "available", path: target });
  });

  it("refuses to delete clone staging after its ownership marker changes", async () => {
    const sourceRoot = await temporarySourceRoot();
    const target = join(sourceRoot, "payments");
    const configured = RepositoryPolicySchema.parse({
      ...policy("example/payments"),
      checkoutSelections: [{ stationId: "dev_test", path: target }],
    });
    let preservedFile: string | undefined;

    await expect(cloneRepositoryCheckout({
      stationId: "dev_test",
      repositorySlug: "example/payments",
      destinationRoot: sourceRoot,
    }, [configured], "dev_test", [sourceRoot], async (_policy, stagingCheckout) => {
      await mkdir(stagingCheckout);
      preservedFile = join(stagingCheckout, "unrelated.txt");
      await writeFile(preservedFile, "preserve me");
      await writeFile(
        join(dirname(stagingCheckout), ".faultline-owned.json"),
        "foreign marker",
      );
      throw new Error("provider failed after marker replacement");
    })).rejects.toThrow(/ownership marker/i);

    expect(preservedFile).toBeDefined();
    expect(await readFile(preservedFile!, "utf8")).toBe("preserve me");
  });
});

async function temporarySourceRoot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-sources-"));
  temporaryDirectories.push(directory);
  return directory;
}

function policy(slug: string): RepositoryPolicy {
  return RepositoryPolicySchema.parse({
    slug,
    defaultBranch: "main",
    testCommands: [],
    setupDocs: ["AGENTS.md"],
    associations: { services: [], processes: [], logPaths: [] },
  });
}
