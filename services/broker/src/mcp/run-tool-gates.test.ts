import type { RunDetail } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  prBabysittingFixtureStates,
  runBannerFixtureStates,
} from "../../../../apps/console/src/screens/runs/run-banner-fixtures.js";
import type { BridgeRequest, BridgeResponse } from "./bridge.js";
import { RUN_TOOL_ACTIONS, runToolAvailability } from "./run-tool-gates.js";
import type { McpToolContext } from "./tool-kit.js";
import { runTools } from "./tools-runs.js";

const fixtures = [...runBannerFixtureStates, ...prBabysittingFixtureStates];

function response(status: number, body: unknown): BridgeResponse {
  const bytes = Buffer.from(JSON.stringify(body));
  return { status, contentType: "application/json", body: bytes, json: <T>() => JSON.parse(bytes.toString()) as T };
}

/** A context whose run read returns the fixture and which records any write. */
function fixtureContext(detail: RunDetail) {
  const writes: BridgeRequest[] = [];
  const context: McpToolContext = {
    principal: {} as McpToolContext["principal"],
    mutationKey: (key) => `mcp:test:${key}`,
    receiptExists: async () => false,
    async call(request) {
      if (request.method === "GET" && request.route === "/api/jobs/:id") return response(200, detail);
      writes.push(request);
      return response(202, { accepted: true });
    },
  };
  return { context, writes };
}

const extraInput: Partial<Record<keyof typeof RUN_TOOL_ACTIONS, Record<string, unknown>>> = {
  set_run_priority: { priority: 10 },
  steer_run: { message: "Check the settlement retry path." },
  queue_follow_up: { message: "Add a regression test." },
};

describe("run tool gates", () => {
  it.each(fixtures.map((fixture) => [fixture.label, fixture.detail] as const))(
    "offers exactly the server-allowed actions: %s",
    async (_label, detail) => {
      const availability = new Map(runToolAvailability(detail).map((entry) => [entry.tool, entry]));
      for (const [tool, action] of Object.entries(RUN_TOOL_ACTIONS) as Array<[keyof typeof RUN_TOOL_ACTIONS, keyof RunDetail["actions"]]>) {
        const expected = detail.actions[action]?.allowed === true;
        expect(availability.get(tool)?.allowed, `${tool} availability`).toBe(expected);
        const definition = runTools.find((candidate) => candidate.name === tool)!;
        const { context, writes } = fixtureContext(detail);
        const result = await definition.run(context, definition.input.parse({
          runId: detail.job.id,
          idempotencyKey: `gate-${tool}`,
          ...extraInput[tool],
        }) as Record<string, unknown>);
        expect(writes.length, `${tool} wrote`).toBe(expected ? 1 : 0);
        if (!expected) {
          const reason = detail.actions[action]?.reason ?? "The server does not offer this action for this run.";
          expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ error: reason, refused: true });
        } else {
          expect(writes[0]!.idempotencyKey).toBe(`mcp:test:gate-${tool}`);
        }
      }
    },
  );

  it("builds the verification repair prompt from the failed run like the console", async () => {
    const failed = runBannerFixtureStates.find((fixture) => fixture.detail.mode === "failed")!.detail;
    const definition = runTools.find((candidate) => candidate.name === "request_verification_repair")!;
    const { context, writes } = fixtureContext(failed);
    await definition.run(context, { runId: failed.job.id, idempotencyKey: "repair-1" });
    expect(writes).toHaveLength(1);
    const message = (writes[0]!.body as { message: string }).message;
    expect(message).toContain("Fix the failed trusted verification");
    expect(message).toContain('Command: ["npm","run","ci"]');
    expect(message.length).toBeLessThanOrEqual(4_000);
    const working = runBannerFixtureStates.find((fixture) => fixture.detail.mode === "working")!.detail;
    const refused = fixtureContext(working);
    await definition.run(refused.context, { runId: working.job.id, idempotencyKey: "repair-2" });
    expect(refused.writes).toHaveLength(0);
  });

  it("separates the failed-test override from publication approval", () => {
    const approval = runBannerFixtureStates.find((fixture) => fixture.detail.mode === "decision-approval")!.detail;
    const availability = new Map(runToolAvailability(approval).map((entry) => [entry.tool, entry.allowed]));
    expect(availability.get("decide_publication_approval")).toBe(true);
    expect(availability.get("accept_failed_verification")).toBe(false);
    const failed = runBannerFixtureStates.find((fixture) => fixture.detail.mode === "failed")!.detail;
    const failedAvailability = new Map(runToolAvailability(failed).map((entry) => [entry.tool, entry.allowed]));
    expect(failedAvailability.get("accept_failed_verification")).toBe(true);
    expect(failedAvailability.get("decide_publication_approval")).toBe(false);
  });
});
