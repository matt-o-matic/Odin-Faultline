import { describe, expect, it } from "vitest";
import {
  adapter, completeTurn, FixtureT3Transport, route, runRequest,
} from "./t3-engine-test-harness.js";
import { T3CommandRejectedError } from "./t3-client.js";

describe("T3 thread naming", () => {
  it("seeds T3 automatic naming with the prefixed run fallback", async () => {
    const transport = new FixtureT3Transport();
    const request = runRequest(route());
    await adapter(transport).run(request);
    const fallback = `[Faultline] - ${request.runId ?? request.incident.id}`;
    expect(transport.commands.find((command) => command.type === "thread.create"))
      .toMatchObject({ title: fallback });
    expect(transport.commands.find((command) => command.type === "message.dispatch"))
      .toMatchObject({ titleSeed: fallback });
  });

  it.each([
    { title: "Fix checkout discovery", expected: "[Faultline] - Fix checkout discovery" },
    { title: "[Faultline] - Already named", expected: undefined },
    { title: "Pending name", pending: true, expected: undefined },
    { title: "Failed rename", reject: true, expected: "[Faultline] - Failed rename" },
  ])("prefixes the title T3 generates for $title without interrupting the turn", async ({ title, pending, reject, expected }) => {
    const fixture = new FixtureT3Transport({
      ...(reject
        ? { rejectCommandType: "thread.metadata.update", rejectWith: new T3CommandRejectedError("T3 rejected thread.metadata.update: busy.", "thread.metadata.update") }
        : {}),
      turns: [[
        (transport) => {
          transport.emit("thread.metadata-updated", {
            ...transport.projection!.thread,
            title,
            titleRegeneration: pending ? { requestId: "pending-title" } : null,
          });
          return undefined;
        },
        ...completeTurn("Investigation finished"),
      ]],
    });
    const result = await adapter(fixture).run(runRequest(route()));
    expect(result.finalResponse).toBe("Investigation finished");
    const renames = fixture.commands.filter((command) => command.type === "thread.metadata.update");
    expect(renames).toHaveLength(expected ? 1 : 0);
    if (expected) expect(renames[0]).toMatchObject({ title: expected });
  });
});
