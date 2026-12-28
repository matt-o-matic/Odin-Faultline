import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ORGANIZATION_ID,
  CONTRACT_VERSION,
  type AgentInventory,
  type ObservedError,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BrokerStore } from "./store.js";
import { StoreContext } from "./store-context.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("workspace cleanup", () => {
  it("uses the run's original repository for workspace cleanup after an incident is remapped", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    const job = (await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID))!;
    await store.updateJob(job.id, {
      state: "complete",
      engineWorkspace: { status: "retained", stationId: agent.id, retainedAt: new Date().toISOString() },
    });
    const context = new StoreContext(store.backend);
    await context.mutate((data) => {
      data.incidents.find((incident) => incident.id === recorded.incident.id)!.error.repository = { slug: "acme/other" };
    });

    expect(await store.getWorkspaceJob(agent, job.id)).toMatchObject({
      job: { repositorySlug: "acme/payments" },
      incident: { error: { repository: { slug: "acme/payments" } } },
    });
    expect((await store.getIncident(recorded.incident.id))?.error.repository?.slug).toBe("acme/other");
    expect(await store.getWorkspaceJob({ ...agent, id: "agt_other" }, job.id)).toBeUndefined();
    expect(await store.getWorkspaceJob({ ...agent, organizationId: "org_other" }, job.id)).toBeUndefined();

    await context.mutate((data) => {
      data.jobs.find((candidate) => candidate.id === job.id)!.repositorySlug = undefined;
    });
    expect((await store.getWorkspaceJob(agent, job.id))?.incident.error.repository?.slug).toBe("acme/other");
  });

});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-runs-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

async function activeTestAgent(store: BrokerStore): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "oidc:test:admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Developer station",
    publicKeyJwk: publicKey.export({
      format: "jwk",
    }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      { id: "developer.status", version: 1 },
      { id: "developer.investigation.revalidate", version: 1 },
      { id: "engine.codex", version: 1 },
    ],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    DEFAULT_ORGANIZATION_ID,
    enrolled.id,
    "active",
    "oidc:test:admin",
  ))!;
}

function observedError(
  overrides: Partial<ObservedError> = {},
): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments",
    environment: "production",
    severity: "error",
    message: "Settlement timed out",
    occurredAt: "2026-07-24T18:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
    ...overrides,
  };
}
