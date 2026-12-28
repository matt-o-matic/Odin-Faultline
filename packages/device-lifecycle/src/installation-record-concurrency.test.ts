import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { faultlinePlatformPaths } from "@faultline/platform-paths";
import {
  installationRecordPath, mutateInstallationRecord, readInstallationRecord, writeInstallationRecords,
  type DeviceInstallationRecord,
} from "./installation-record.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("installation record hardware migration concurrency", () => {
  for (const scope of ["user", "machine"] as const) {
    it(`preserves adopted hardware when a stale ${scope} update finishes afterward`, async () => {
      const record = await fixture();
      const path = installationRecordPath(record.paths, scope);
      await writeInstallationRecords(record.paths, record, [scope]);
      const hardware = hardwareRecord(record);
      await mutateInstallationRecord(path, () => hardware, scope === "machine" ? 0o644 : 0o600);
      await writeInstallationRecords(record.paths, newerRelease(record), [scope]);
      const current = await readInstallationRecord(path);
      expect(current.releaseVersion).toBe("2.0.0");
      expect(current.lifecycleExecutable).toContain("2.0.0");
      expect(current.endpoints[0]?.installRoot).toContain("2.0.0");
      expect(current.bindingKeyId).toBe(hardware.bindingKeyId);
      expect(current.bindingPublicJwk).toEqual(hardware.bindingPublicJwk);
      expect(current.assuranceEvidence).toEqual(hardware.assuranceEvidence);
      expect(current.statusSeed).toMatchObject({ friendlyName: "Updated station", assuranceLevel: "hardware_bound", assuranceProvider: "macos_secure_enclave" });
      expect((await stat(path)).mode & 0o777).toBe(scope === "machine" ? 0o644 : 0o600);
    });
  }

  for (const first of ["hardware", "update"] as const) {
    it.skipIf(process.platform !== "darwin")(`serializes concurrent ${first}-first writes and gives the second mutation the latest record`, async () => {
      const record = await fixture();
      const path = installationRecordPath(record.paths, "user");
      await writeInstallationRecords(record.paths, record, ["user"]);
      const entered = deferred();
      const resume = deferred();
      const firstWrite = mutateInstallationRecord(path, async (current) => {
        entered.resolve();
        await resume.promise;
        return first === "hardware" ? hardwareRecord(current!) : newerRelease(current!);
      });
      await entered.promise;
      let secondEntered = false;
      const secondWrite = first === "hardware"
        ? writeInstallationRecords(record.paths, newerRelease(record), ["user"])
        : mutateInstallationRecord(path, (current) => {
          secondEntered = true;
          expect(current?.releaseVersion).toBe("2.0.0");
          return hardwareRecord(current!);
        });
      try {
        await new Promise((done) => setTimeout(done, 50));
        expect(secondEntered).toBe(false);
        expect((await readInstallationRecord(path)).releaseVersion).toBe("1.0.0");
      } finally { resume.resolve(); }
      await Promise.all([firstWrite, secondWrite]);
      expect(await readInstallationRecord(path)).toMatchObject({ releaseVersion: "2.0.0", bindingKeyId: "faultline-se-device-" + "1".repeat(32) });
    });
  }

  it.skipIf(process.platform !== "darwin")("holds the lock across processes and releases it when the holder crashes", async () => {
    const record = await fixture();
    const path = installationRecordPath(record.paths, "user");
    await writeInstallationRecords(record.paths, record, ["user"]);
    const helper = fileURLToPath(new URL("./installation-record-lock.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `import { lockInstallationRecord } from ${JSON.stringify(helper)}; await lockInstallationRecord(process.argv[1]); process.stdout.write('locked\\n'); setInterval(() => {}, 1000);`, path],
    { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"] });
    const ready = deferred();
    child.stdout.once("data", () => ready.resolve());
    child.once("error", ready.reject);
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    try {
      await ready.promise;
      let entered = false;
      const write = mutateInstallationRecord(path, (current) => { entered = true; return newerRelease(current!); });
      await new Promise((done) => setTimeout(done, 50));
      expect(entered).toBe(false);
      child.kill("SIGKILL");
      await exited;
      await write;
      expect(entered).toBe(true);
    } finally { child.kill("SIGKILL"); await exited; }
  });

  it("allows a different installation ownership and preserves old read validation", async () => {
    const record = await fixture();
    const path = installationRecordPath(record.paths, "user");
    await writeInstallationRecords(record.paths, hardwareRecord(record), ["user"]);
    const replacement = { ...record, installationOwnershipId: "install_replacement" };
    await writeInstallationRecords(record.paths, replacement, ["user"]);
    expect((await readInstallationRecord(path)).bindingKeyId).toBe(record.bindingKeyId);
    await writeFile(path, "{broken json", "utf8");
    await expect(writeInstallationRecords(record.paths, record, ["user"])).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("{broken json");
  });

  it.skipIf(process.platform !== "darwin")("rejects writable or linked lock files before mutating the record", async () => {
    const record = await fixture();
    const path = installationRecordPath(record.paths, "user");
    await writeInstallationRecords(record.paths, record, ["user"]);
    const before = await readFile(path, "utf8");
    await chmod(`${path}.mutation-lock`, 0o666);
    await expect(writeInstallationRecords(record.paths, newerRelease(record), ["user"])).rejects.toThrow(/lock permissions/);
    await rm(`${path}.mutation-lock`);
    await symlink(path, `${path}.mutation-lock`);
    await expect(writeInstallationRecords(record.paths, newerRelease(record), ["user"])).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(before);
  });
});

async function fixture(): Promise<DeviceInstallationRecord> {
  const root = await mkdtemp(join(tmpdir(), "faultline-record-concurrency-"));
  roots.push(root);
  const defaults = faultlinePlatformPaths({ platform: "macos", home: root });
  const paths = { ...defaults,
    machine: Object.fromEntries(Object.entries(defaults.machine).map(([key]) => [key, join(root, "machine", key)])) as typeof defaults.machine,
  };
  return {
    schemaVersion: 1, deviceId: "dvc_concurrency", organizationId: "org_concurrency", installationOwnershipId: "install_concurrency",
    releaseVersion: "1.0.0", brokerOrigin: "https://faultline.example.test", paths,
    bindingKeyId: "pkey_old", bindingPublicJwk: publicKey(), machineCommitment: "a".repeat(64),
    assuranceEvidence: { provider: "macos_keychain", hardwareBacked: false, attested: false },
    deviceCryptoRoot: join(paths.user.data, "crypto"), statusPath: join(paths.user.data, "status.json"),
    statusSeed: { hostname: "test", friendlyName: "Station", platform: { os: "macos", architecture: "arm64", version: "test" }, assuranceLevel: "reduced", assuranceProvider: "macos_keychain" },
    lifecycleExecutable: join(paths.machine.install, "1.0.0", "lifecycle.js"),
    endpoints: [{ endpointId: "dev_concurrency", role: "developer", identityPath: join(paths.user.data, "identity.json"),
      platformCryptoRoot: join(paths.user.data, "endpoint-crypto"), serviceStatePath: join(paths.user.data, "service.json"),
      installRoot: join(paths.user.developerInstall, "1.0.0") }],
    worktrees: [], updatedAt: new Date().toISOString(),
  };
}

function publicKey(): NonNullable<DeviceInstallationRecord["bindingPublicJwk"]> {
  return generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" }) as NonNullable<DeviceInstallationRecord["bindingPublicJwk"]>;
}

function hardwareRecord(record: DeviceInstallationRecord): DeviceInstallationRecord {
  return { ...record, bindingKeyId: "faultline-se-device-" + "1".repeat(32), bindingPublicJwk: publicKey(),
    assuranceEvidence: { provider: "macos_secure_enclave", hardwareBacked: true, attested: false },
    statusSeed: { ...record.statusSeed!, assuranceLevel: "hardware_bound", assuranceProvider: "macos_secure_enclave" },
  };
}

function newerRelease(record: DeviceInstallationRecord): DeviceInstallationRecord {
  return { ...record, releaseVersion: "2.0.0", lifecycleExecutable: record.lifecycleExecutable.replace("1.0.0", "2.0.0"),
    endpoints: record.endpoints.map((endpoint) => ({ ...endpoint, installRoot: endpoint.installRoot.replace("1.0.0", "2.0.0") })),
    statusSeed: { ...record.statusSeed!, friendlyName: "Updated station" },
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
