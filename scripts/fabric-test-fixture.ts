import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeData } from "../services/broker/src/store-data.js";

// Only for the stopped, disposable JSON broker in the fabric integration tests.
// Legacy enrollment creates an agent. Loading the store materializes its Device
// and endpoint, which a signed installer would normally finish setting up.
export async function finalizeFixtureEndpoints(directory: string, agentIds: string[]) {
  const path = join(directory, "broker.json");
  const data = normalizeData(JSON.parse(await readFile(path, "utf8")));
  for (const id of agentIds) {
    const agent = data.agents.find((candidate) => candidate.id === id);
    const endpoint = data.deviceEndpoints.find((candidate) => candidate.endpointId === id);
    const device = data.devices.find((candidate) => candidate.deviceId === endpoint?.deviceId);
    if (agent?.status !== "active" || !endpoint || !device) {
      throw new Error("Expected an active test agent with a Device and endpoint.");
    }
    for (const record of [agent, endpoint, device]) {
      record.lifecycleState = "active";
      record.healthState = "healthy";
    }
    agent.readinessState = "ready";
    endpoint.readinessState = "ready";
  }
  const temporaryPath = `${path}.lifecycle.tmp`;
  await writeFile(temporaryPath, JSON.stringify(data), { mode: 0o600 });
  await rename(temporaryPath, path);
}
