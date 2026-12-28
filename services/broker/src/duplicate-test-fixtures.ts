import { generateKeyPairSync } from "node:crypto";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type AgentInventory,
} from "@faultline/contracts";
import type { BrokerStore } from "./store.js";

/**
 * Enrolls and activates a developer station that advertises duplicate
 * classification, satisfying the semantic-clustering activation gate in
 * clustering test fixtures.
 */
export async function enrollCapableDeveloper(
  store: BrokerStore,
  displayName = "Clustering-capable station",
  options: { duplicateCapability?: boolean } = {},
): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "portal:Admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const agent = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName,
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      { id: "developer.status", version: 1 },
      { id: "engine.codex", version: 1 },
      { id: "engine.classification.nano", version: 1 },
      { id: "engine.classification.mini", version: 1 },
      ...(options.duplicateCapability === false
        ? []
        : [{ id: "engine.classification.duplicate", version: 1 }]),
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
