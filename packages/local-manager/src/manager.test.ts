import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import { SoftwarePlatformCryptoProvider } from "@faultline/platform-crypto";
import { LocalDoctor } from "./doctor.js";
import { BoundedLogReader } from "./log-reader.js";
import { LocalStatusRepository } from "./status-repository.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("LocalManager", () => {
  it("tails only configured Faultline-owned logs, bounds output, and redacts credentials", async () => {
    const directory = await temporaryDirectory();
    const logRoot = join(directory, "logs");
    const logPath = join(logRoot, "developer.log");
    await mkdir(logRoot, { recursive: true });
    await writeFile(
      logPath,
      `${"x".repeat(2_048)}\nauthorization=secret-value\nBearer abcdefghijklmnopqrstuvwxyz\n`,
      "utf8",
    );
    const reader = new BoundedLogReader([
      { component: "developer", path: logPath, ownedRoot: logRoot },
    ]);

    const [excerpt] = await reader.read("developer", 1_024);
    expect(excerpt?.file).toBe("developer.log");
    expect(excerpt?.truncated).toBe(true);
    expect(excerpt?.content).toContain("authorization=[redacted]");
    expect(excerpt?.content).toContain("Bearer [redacted]");
    expect(excerpt?.content).not.toContain("secret-value");

    const escaping = new BoundedLogReader([
      { component: "developer", path: join(directory, "outside.log"), ownedRoot: logRoot },
    ]);
    await expect(escaping.read()).rejects.toThrow(/outside/i);
  });

  it("runs read-only identity, broker, disk, and service diagnostics without leaking failures", async () => {
    const directory = await temporaryDirectory();
    const doctor = new LocalDoctor({
      brokerOrigin: "https://faultline.test",
      requiredPaths: [directory, join(directory, "missing")],
      minimumFreeBytes: 1,
      services: [
        { id: "developer", probe: async () => ({ healthy: true, detail: "Ready." }) },
        { id: "intake", probe: async () => ({ healthy: false, detail: "Stopped." }) },
      ],
      crypto: new SoftwarePlatformCryptoProvider(
        join(directory, "crypto"),
        undefined,
        { storagePlatform: "linux" },
      ),
      fetch: async (input) => {
        expect(new URL(input instanceof URL ? input : String(input)).pathname).toBe("/health");
        return new Response(undefined, { status: 204 });
      },
    });

    const results = await doctor.run();
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "device-identity", state: "warning" }),
      expect.objectContaining({ id: "broker", state: "pass" }),
      expect.objectContaining({ id: "filesystem-1", state: "pass" }),
      expect.objectContaining({ id: "filesystem-2", state: "fail", repairable: true }),
      expect.objectContaining({ id: "service-developer", state: "pass" }),
      expect.objectContaining({ id: "service-intake", state: "fail", repairable: true }),
    ]));
  });

  it("writes status atomically without leaving temporary files in the projection", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "status.json");
    const repository = new LocalStatusRepository(path);
    const writes = Array.from({ length: 20 }, (_, index) => ({
      ...testStatus(),
      friendlyName: `Workstation ${index}`,
    }));

    await Promise.all(writes.map((status) => repository.write(status)));

    const persisted = await repository.read();
    expect(writes.map((status) => status.friendlyName)).toContain(persisted?.friendlyName);
    expect(await readdir(directory)).toEqual(["status.json"]);
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-local-manager-"));
  temporaryDirectories.push(directory);
  return directory;
}

function testStatus(): LocalDeviceStatusProjection {
  return {
    schemaVersion: 1,
    deviceId: "dvc_local-manager",
    hostname: "workstation",
    friendlyName: "Workstation",
    platform: { os: "linux", architecture: "x64", version: "test" },
    enrollmentState: "active",
    assuranceLevel: "reduced",
    assuranceProvider: "linux_restricted_file",
    managerVersion: "0.1.0",
    updateState: "idle",
    endpoints: [],
    brokerOrigin: "https://faultline.test",
    brokerConnection: "online",
    updatedAt: new Date().toISOString(),
  };
}
