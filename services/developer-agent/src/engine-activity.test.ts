import {
  type EngineActivityEvent,
  type JobUpdate,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { createEngineActivityPublisher } from "./engine-activity.js";

describe("engine activity publication", () => {
  it("passes cancellation through to a stalled broker update", async () => {
    const updates: JobUpdate[] = [];
    const publish = createEngineActivityPublisher(
      [],
      async (update, signal) => {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal?.reason);
          if (signal?.aborted) {
            abort();
            return;
          }
          signal?.addEventListener("abort", abort, { once: true });
          if (update.engineActivity?.at(-1)?.summary === "Second event") {
            resolve();
          }
        });
        updates.push(update);
      },
    );
    const controller = new AbortController();
    const first = publish(activity("First event"), controller.signal);
    controller.abort(new DOMException(
      "Activity delivery timed out.",
      "TimeoutError",
    ));

    await expect(first).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(publish(activity("Second event"))).resolves.toBeUndefined();
    expect(updates.at(-1)?.engineActivity?.map((event) => event.summary))
      .toEqual(["First event", "Second event"]);
  });

  it("preserves conversation messages when bounded activity is compacted", async () => {
    let latest: JobUpdate | undefined;
    const publish = createEngineActivityPublisher(
      [
        {
          ...activity("Original prompt"),
          kind: "user",
        },
        {
          ...activity("Original response"),
          kind: "assistant",
        },
      ],
      async (update) => {
        latest = update;
      },
    );

    for (let index = 0; index < 105; index += 1) {
      await publish(activity(`Tool event ${index}`));
    }

    expect(latest?.engineActivity).toHaveLength(100);
    expect(latest?.engineActivity).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "user", summary: "Original prompt" }),
      expect.objectContaining({
        kind: "assistant",
        summary: "Original response",
      }),
    ]));
  });

  it("updates a streamed T3 message in place instead of duplicating it", async () => {
    let latest: JobUpdate | undefined;
    const publish = createEngineActivityPublisher([], async (update) => {
      latest = update;
    });
    const first = { ...activity("Draft"), id: "eng_evt_message_fixture" };

    await publish(first);
    await publish({ ...first, summary: "Completed message" });

    expect(latest?.message).toBeUndefined();
    expect(latest?.engineActivity).toEqual([
      expect.objectContaining({
        id: "eng_evt_message_fixture",
        summary: "Completed message",
      }),
    ]);
  });
});

function activity(summary: string): EngineActivityEvent {
  return {
    id: `eng_evt_${summary.replaceAll(" ", "_")}`,
    occurredAt: "2026-07-27T12:00:00.000Z",
    kind: "status",
    summary,
    threadId: "thread_fixture",
    turnId: "turn_fixture",
  };
}
