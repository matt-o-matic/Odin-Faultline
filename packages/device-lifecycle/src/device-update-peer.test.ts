import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceInstallationRecord } from "./installation-record.js";
import { prepareInstalledUpdatePeer } from "./device-update-peer.js";

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("installed Device update peer", () => {
  it("treats a temporarily unavailable peer as not ready", async () => {
    const record = await installation();

    await expect(prepareInstalledUpdatePeer(
      record,
      "developer",
      request(),
      async () => {
        throw new TypeError("fetch failed");
      },
    )).resolves.toBe(false);
  });

  it("allows a bounded minute for peer drain state to flush", async () => {
    const record = await installation();
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);

    await expect(prepareInstalledUpdatePeer(
      record,
      "developer",
      request(),
      async () => new Response(
        JSON.stringify({ ready: true }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    )).resolves.toBe(true);

    expect(timeout).toHaveBeenCalledWith(60_000);
  });
});

async function installation(): Promise<DeviceInstallationRecord> {
  const root = await mkdtemp(join(tmpdir(), "faultline-update-peer-"));
  directories.push(root);
  const identityPath = join(root, "developer", "identity.json");
  await mkdir(join(root, "developer", "data"), { recursive: true });
  await writeFile(
    join(root, "developer", "data", "internal-token"),
    "token\n",
  );
  return {
    endpoints: [{ role: "developer", identityPath }],
  } as DeviceInstallationRecord;
}

function request() {
  return {
    operationId: "upd_12345678",
    desiredVersion: "0.1.11",
    updatePolicy: "drain",
  } as const;
}
