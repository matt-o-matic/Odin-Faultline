import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as tar from "tar";
import { releaseManifestPayload, type AgentReleaseManifest } from "@faultline/contracts";
import { AgentUpdater, compareAgentVersions } from "./updater.js";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))));

describe("AgentUpdater", () => {
  it("orders stable and prerelease versions using semantic version precedence", () => {
    expect(compareAgentVersions("0.2.0", "0.1.9")).toBeGreaterThan(0);
    expect(compareAgentVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareAgentVersions("1.0.0-beta.2", "1.0.0-beta.11")).toBeLessThan(0);
    expect(compareAgentVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareAgentVersions("1.0.0+build.9", "1.0.0+build.2")).toBe(0);
  });

  it("stages only a correctly signed bundle and retains the running version after a failed preflight", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-updater-"));
    directories.push(directory);
    const artifact = await releaseArchive(directory, "new-agent");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const unsigned = {
      schemaVersion: 1,
      version: "0.2.0",
      agentType: "developer",
      platform: "linux",
      architecture: "x64",
      artifactUrl: "https://releases.test/agent.tgz",
      sha256: createHash("sha256").update(artifact).digest("hex"),
      minimumBrokerContractVersion: 1,
      rollback: { strategy: "previous-installed", healthTimeoutSeconds: 60 },
      signedAt: "2026-07-22T12:00:00.000Z",
      signature: "placeholder-signature-value-that-is-long-enough",
    } satisfies AgentReleaseManifest;
    const manifest = { ...unsigned, signature: sign(null, Buffer.from(releaseManifestPayload(unsigned)), privateKey).toString("base64url") };
    const fetcher: typeof fetch = async (input) => new URL(input instanceof URL ? input : String(input)).pathname.endsWith("manifest.json")
      ? new Response(JSON.stringify(manifest), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(Uint8Array.from(artifact).buffer, { status: 200 });
    const updater = new AgentUpdater({
      agentType: "developer",
      platform: { os: "linux", architecture: "x64", version: "test" },
      currentVersion: "0.1.0",
      releaseEndpoint: "https://releases.test/",
      pinnedPublicKey: publicKey.export({ format: "jwk" }),
      installRoot: join(directory, "install"),
      stagingDirectory: join(directory, "stage"),
      fetch: fetcher,
      selfCheck: async () => false,
    });
    expect(await updater.apply("0.2.0", 0)).toMatchObject({ state: "rolled-back", version: "0.1.0" });
    await expect(readFile(join(directory, "install", "pending-update.json"), "utf8")).rejects.toThrow();
  });

  it("stages a verified bundle for supervisor promotion", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-updater-"));
    directories.push(directory);
    const artifact = await releaseArchive(directory, "new-agent");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const unsigned = {
      schemaVersion: 1, version: "0.2.0", agentType: "monitor", platform: "linux", architecture: "x64",
      artifactUrl: "https://releases.test/agent.tgz", sha256: createHash("sha256").update(artifact).digest("hex"), minimumBrokerContractVersion: 1,
      rollback: { strategy: "previous-installed", healthTimeoutSeconds: 60 },
      signedAt: "2026-07-22T12:00:00.000Z", signature: "placeholder-signature-value-that-is-long-enough",
    } satisfies AgentReleaseManifest;
    const manifest = { ...unsigned, signature: sign(null, Buffer.from(releaseManifestPayload(unsigned)), privateKey).toString("base64url") };
    const updater = new AgentUpdater({
      agentType: "monitor", platform: { os: "linux", architecture: "x64", version: "test" }, currentVersion: "0.1.0",
      releaseEndpoint: "https://releases.test/", pinnedPublicKey: publicKey.export({ format: "jwk" }), installRoot: join(directory, "install"),
      stagingDirectory: join(directory, "stage"), fetch: async (input) => new URL(input instanceof URL ? input : String(input)).pathname.endsWith("manifest.json")
        ? new Response(JSON.stringify(manifest), { status: 200 }) : new Response(Uint8Array.from(artifact).buffer, { status: 200 }), selfCheck: async () => true,
    });
    expect(await updater.apply("0.2.0", 0)).toMatchObject({ state: "staged", version: "0.2.0", restartRequired: true });
    expect(JSON.parse(await readFile(join(directory, "install", "pending-update.json"), "utf8"))).toMatchObject({ previousVersion: "0.1.0", requestedVersion: "0.2.0" });
    expect(await readFile(join(directory, "install", "versions", "0.2.0", "agent.js"), "utf8")).toBe("new-agent");
  });

  it("rejects a tampered signature without staging a release", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-updater-"));
    directories.push(directory);
    const { publicKey } = generateKeyPairSync("ed25519");
    const manifest = {
      schemaVersion: 1, version: "0.2.0", agentType: "developer", platform: "linux", architecture: "x64",
      artifactUrl: "https://releases.test/agent.tgz", sha256: "0".repeat(64), minimumBrokerContractVersion: 1,
      rollback: { strategy: "previous-installed", healthTimeoutSeconds: 60 },
      signedAt: "2026-07-22T12:00:00.000Z", signature: Buffer.alloc(64).toString("base64url"),
    } as const;
    const updater = new AgentUpdater({
      agentType: "developer", platform: { os: "linux", architecture: "x64", version: "test" }, currentVersion: "0.1.0",
      releaseEndpoint: "https://releases.test/", pinnedPublicKey: publicKey.export({ format: "jwk" }), installRoot: join(directory, "install"),
      stagingDirectory: join(directory, "stage"), fetch: async () => new Response(JSON.stringify(manifest), { status: 200 }),
    });
    expect(await updater.apply("0.2.0", 0)).toMatchObject({ state: "failed", detail: expect.stringMatching(/signature/i) });
    await expect(readFile(join(directory, "install", "pending-update.json"), "utf8")).rejects.toThrow();
  });

  it("covers nested rollback policy fields with the release signature", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-updater-"));
    directories.push(directory);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const unsigned = {
      schemaVersion: 1, version: "0.2.0", agentType: "developer", platform: "linux", architecture: "x64",
      artifactUrl: "https://releases.test/agent.tgz", sha256: "0".repeat(64), minimumBrokerContractVersion: 1,
      rollback: { strategy: "previous-installed", healthTimeoutSeconds: 60 },
      signedAt: "2026-07-22T12:00:00.000Z", signature: "placeholder-signature-value-that-is-long-enough",
    } satisfies AgentReleaseManifest;
    const signed = { ...unsigned, signature: sign(null, Buffer.from(releaseManifestPayload(unsigned)), privateKey).toString("base64url") };
    const tampered = { ...signed, rollback: { ...signed.rollback, healthTimeoutSeconds: 61 } };
    const updater = new AgentUpdater({
      agentType: "developer", platform: { os: "linux", architecture: "x64", version: "test" }, currentVersion: "0.1.0",
      releaseEndpoint: "https://releases.test/", pinnedPublicKey: publicKey.export({ format: "jwk" }), installRoot: join(directory, "install"),
      stagingDirectory: join(directory, "stage"), fetch: async () => new Response(JSON.stringify(tampered), { status: 200 }),
    });
    expect(await updater.apply("0.2.0", 0)).toMatchObject({ state: "failed", detail: expect.stringMatching(/signature/i) });
  });

  it("drains active work and refuses downgrade requests before downloading anything", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-updater-"));
    directories.push(directory);
    const { publicKey } = generateKeyPairSync("ed25519");
    let requests = 0;
    const updater = new AgentUpdater({
      agentType: "developer", platform: { os: "linux", architecture: "x64", version: "test" }, currentVersion: "1.0.0",
      releaseEndpoint: "https://releases.test/", pinnedPublicKey: publicKey.export({ format: "jwk" }), installRoot: join(directory, "install"),
      stagingDirectory: join(directory, "stage"), fetch: async () => { requests += 1; return new Response(undefined, { status: 500 }); },
    });
    expect(await updater.apply("1.1.0", 2)).toMatchObject({ state: "draining" });
    expect(await updater.apply("0.9.0", 0)).toMatchObject({ state: "failed", detail: expect.stringMatching(/downgrade/i) });
    expect(requests).toBe(0);
  });
});

async function releaseArchive(directory: string, source: string): Promise<Buffer> {
  const contents = join(directory, "archive-contents");
  await mkdir(contents, { recursive: true });
  await writeFile(join(contents, "agent.js"), source, "utf8");
  await writeFile(join(contents, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  const archive = join(directory, `agent-${Date.now()}.tgz`);
  await tar.c({ cwd: contents, file: archive, gzip: true }, ["agent.js", "package.json"]);
  return readFile(archive);
}
