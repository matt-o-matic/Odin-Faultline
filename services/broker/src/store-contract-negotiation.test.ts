import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  agentTokenProof,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("agent contract negotiation", () => {
  it("renegotiates a legacy rollback to its signed proof version", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-contract-"));
    directories.push(directory);
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const enrollment = await store.createEnrollmentToken({
      organizationId: "org_test",
      agentType: "developer",
      actor: "portal:Admin",
    });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const enrolled = await store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "Developer station",
      publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
      platform: { os: "macos", architecture: "arm64", version: "test" },
      capabilities: [],
      supportedContractVersions: [CONTRACT_VERSION, 1],
    });
    const agent = await store.setAgentStatus(
      "org_test",
      enrolled.id,
      "active",
      "portal:Admin",
    );
    expect(agent?.negotiatedContractVersion).toBe(CONTRACT_VERSION);

    const timestamp = new Date().toISOString();
    const nonce = "legacy-rollback-nonce";
    const token = await store.mintAgentAccessToken({
      agentId: enrolled.id,
      timestamp,
      nonce,
      signature: sign(
        null,
        Buffer.from(agentTokenProof(enrolled.id, timestamp, nonce, 1)),
        privateKey,
      ).toString("base64url"),
    });

    expect(token.agent.supportedContractVersions).toEqual([
      CONTRACT_VERSION,
      1,
    ]);
    expect(token.agent.negotiatedContractVersion).toBe(1);
  });

  it("lifts a station pinned below the contract its running build offers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-contract-"));
    directories.push(directory);
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const enrollment = await store.createEnrollmentToken({
      organizationId: "org_test",
      agentType: "developer",
      actor: "portal:Admin",
    });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const enrolled = await store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "Developer station",
      publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
      platform: { os: "linux", architecture: "x64", version: "test" },
      capabilities: [],
      supportedContractVersions: [1],
    });
    await store.setAgentStatus("org_test", enrolled.id, "active", "portal:Admin");

    // The station upgrades into a build that offers both contracts but
    // still signs with the version it last recorded.
    const pinned = await mintToken(store, enrolled.id, privateKey, "upgrade-1", {
      contractVersion: 1,
      supportedContractVersions: [CONTRACT_VERSION, 1],
    });

    expect(pinned.agent.negotiatedContractVersion).toBe(CONTRACT_VERSION);
    expect(pinned.agent.supportedContractVersions).toEqual([
      CONTRACT_VERSION,
      1,
    ]);
  });

  it("keeps a station at the only contract its build offers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-contract-"));
    directories.push(directory);
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const enrollment = await store.createEnrollmentToken({
      organizationId: "org_test",
      agentType: "developer",
      actor: "portal:Admin",
    });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const enrolled = await store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "Legacy station",
      publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
      platform: { os: "linux", architecture: "x64", version: "test" },
      capabilities: [],
      supportedContractVersions: [CONTRACT_VERSION, 1],
    });
    await store.setAgentStatus("org_test", enrolled.id, "active", "portal:Admin");

    const legacy = await mintToken(store, enrolled.id, privateKey, "legacy-1", {
      contractVersion: 1,
      supportedContractVersions: [1],
    });

    expect(legacy.agent.negotiatedContractVersion).toBe(1);
  });
});

async function mintToken(
  store: BrokerStore,
  agentId: string,
  privateKey: Parameters<typeof sign>[2],
  nonce: string,
  input: { contractVersion: number; supportedContractVersions: number[] },
) {
  const timestamp = new Date().toISOString();
  return store.mintAgentAccessToken({
    agentId,
    timestamp,
    nonce,
    contractVersion: input.contractVersion,
    supportedContractVersions: input.supportedContractVersions,
    signature: sign(
      null,
      Buffer.from(agentTokenProof(
        agentId,
        timestamp,
        nonce,
        input.contractVersion,
      )),
      privateKey,
    ).toString("base64url"),
  });
}
