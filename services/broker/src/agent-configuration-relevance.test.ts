import {
  AgentInventorySchema,
  AgentObservedStateSchema,
  RepositoryDesiredStateSchema,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  agentConfigurationChanged,
  agentConfigurationIsCurrent,
} from "./agent-configuration-relevance.js";

const authoredAt = "2026-07-28T12:00:00.000Z";
const developerOne = AgentInventorySchema.parse({
  id: "dev_one",
  organizationId: "org_test",
  type: "developer",
  role: "developer",
  displayName: "Developer one",
  platform: { os: "linux", architecture: "x64", version: "test" },
  capabilities: [],
  status: "active",
  enrolledAt: authoredAt,
});
const developerTwo = AgentInventorySchema.parse({
  ...developerOne,
  id: "dev_two",
  displayName: "Developer two",
});
const monitor = AgentInventorySchema.parse({
  ...developerOne,
  id: "mon_one",
  type: "monitor",
  role: "intake",
  displayName: "Monitor one",
});
const initial = RepositoryDesiredStateSchema.parse({
  contractVersion: 1,
  organizationId: "org_test",
  revisionId: "rev_initial",
  authoredAt,
  authoredBy: "oidc:admin",
  configuration: {
    stations: [
      { stationId: developerOne.id, displayName: developerOne.displayName },
      { stationId: developerTwo.id, displayName: developerTwo.displayName },
      { stationId: monitor.id, displayName: monitor.displayName },
    ],
    repositories: [{
      slug: "acme/api",
      eligibleStationIds: [developerOne.id],
      associations: { services: ["api"], processes: [], logPaths: [] },
    }],
    monitorSources: [{
      id: "src_api",
      label: "API",
      environment: "production",
      enabled: true,
      monitorAgentIds: [monitor.id],
      adapterId: "pm2",
      processNames: ["api"],
    }],
  },
});

describe("agent configuration relevance", () => {
  it("routes repository verification changes only to assigned developers", () => {
    const revised = revision("rev_verification");
    revised.configuration.repositories[0]!.verification.fullSuite = [
      ["npm", "test"],
    ];

    expect(agentConfigurationChanged(initial, revised, developerOne)).toBe(true);
    expect(agentConfigurationChanged(initial, revised, developerTwo)).toBe(false);
    expect(agentConfigurationChanged(initial, revised, monitor)).toBe(false);
  });

  it("targets both developers when repository ownership moves", () => {
    const revised = revision("rev_assignment");
    revised.configuration.repositories[0]!.eligibleStationIds = [
      developerTwo.id,
    ];

    expect(agentConfigurationChanged(initial, revised, developerOne)).toBe(true);
    expect(agentConfigurationChanged(initial, revised, developerTwo)).toBe(true);
  });

  it("accepts an older applied revision when relevant configuration is unchanged", () => {
    const revised = revision("rev_monitor_unrelated");
    revised.configuration.repositories[0]!.verification.fullSuite = [
      ["npm", "test"],
    ];
    const observed = AgentObservedStateSchema.parse({
      organizationId: monitor.organizationId,
      agentId: monitor.id,
      observedAt: authoredAt,
      appliedRevisionId: initial.revisionId,
      appliedRevisionAuthor: initial.authoredBy,
      activeCommands: [],
    });

    expect(agentConfigurationIsCurrent(
      [initial, revised],
      revised,
      monitor,
      observed,
    )).toBe(true);

    revised.configuration.repositories[0]!.associations.logPaths.push(
      "/var/log/api.log",
    );
    expect(agentConfigurationIsCurrent(
      [initial, revised],
      revised,
      monitor,
      observed,
    )).toBe(false);
  });
});

function revision(revisionId: string) {
  return RepositoryDesiredStateSchema.parse({
    ...structuredClone(initial),
    revisionId,
    authoredAt: "2026-07-28T12:01:00.000Z",
  });
}
