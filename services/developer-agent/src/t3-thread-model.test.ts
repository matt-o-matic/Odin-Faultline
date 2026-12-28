import { describe, expect, it } from "vitest";
import { adapter, FixtureT3Transport, route, runRequest } from "./t3-engine-test-harness.js";

describe("T3 thread model switching", () => {
  it("lists the thread provider's models and switches with thread.model-selection.set", async () => {
    const transport = new FixtureT3Transport();
    const t3 = adapter(transport);
    const result = await t3.run(runRequest(route()));

    await expect(t3.threadModelOptions(result.sessionId!)).resolves.toMatchObject({
      providerId: "provider_fixture",
      current: { instanceId: "provider_fixture", model: "gpt-5.6-luna" },
      models: [{ modelId: "gpt-5.6-luna", reasoningEfforts: ["low", "medium", "high", "max"], defaultReasoningEffort: "medium" }],
    });
    const switched = await t3.setThreadModel(result.t3Session!, { modelId: "gpt-5.6-luna", reasoningEffort: "high" });
    expect(transport.commands.at(-1)).toMatchObject({
      type: "thread.model-selection.set",
      threadId: result.sessionId,
      modelSelection: { instanceId: "provider_fixture", model: "gpt-5.6-luna", options: [{ id: "reasoningEffort", value: "high" }] },
    });
    expect(switched).toMatchObject({ modelId: "gpt-5.6-luna", reasoningEffort: "high" });
    expect(transport.projection?.thread.modelSelection).toMatchObject({ options: [{ id: "reasoningEffort", value: "high" }] });
    await expect(t3.setThreadModel(result.t3Session!, { modelId: "unknown-model" })).rejects.toThrow(/does not offer/);
  });
});
