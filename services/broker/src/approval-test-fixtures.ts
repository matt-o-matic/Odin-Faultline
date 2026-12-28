import { generateKeyPairSync } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type AgentInventory,
  type ObservedError,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";

export async function temporaryTestStore(
  temporaryDirectories: string[],
): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-approvals-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

export async function activeTestAgent(
  store: BrokerStore,
): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "portal:Admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const agent = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Developer station",
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      { id: "developer.status", version: 1 },
      { id: "developer.investigation.revalidate", version: 1 },
      { id: "developer.investigation.submit-current-work", version: 1 },
      { id: "engine.codex", version: 1 },
      { id: "provider.github", version: 1 },
      { id: "tracker.github", version: 1 },
    ],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    DEFAULT_ORGANIZATION_ID,
    agent.id,
    "active",
    "portal:Admin",
  ))!;
}

export function observedTestError(): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments",
    environment: "production",
    severity: "critical",
    message: `Settlement timed out ${Math.random()}`,
    occurredAt: "2026-07-21T20:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
  };
}

export async function claimedTestJob(
  store: BrokerStore,
  agent: AgentInventory,
) {
  const recorded = await store.recordError(observedTestError());
  const queued = await store.createJob(
    recorded.incident.id,
    agent.organizationId,
  );
  return (await store.claimNextJob(
    agent.id,
    new Set(["acme/payments"]),
    agent.organizationId,
    45,
    10,
    { jobId: queued!.id },
  ))!;
}
