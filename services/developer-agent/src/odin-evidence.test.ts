import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadOdinImages } from "./odin-evidence.js";
import type { ClaimedJob } from "./worker-support.js";
import { adapter, FixtureT3Transport, route, runRequest } from "./t3-engine-test-harness.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY1kAAAAASUVORK5CYII=";
const job = {
  id: "job_odin", incident: { error: { attributes: { ingestion: "odin", reportId: "report_one" } } },
} as unknown as ClaimedJob;
function response(evidence: unknown, overrides: Record<string, unknown> = {}) {
  const body = JSON.stringify({ reportId: "report_one", evidence, ...overrides });
  return new Response(body, {
    headers: { "x-faultline-evidence-sha256": createHash("sha256").update(body).digest("hex") },
  });
}

describe("Odin investigation image delivery", () => {
  it("delivers the annotated screenshot to T3 as an image rather than an artifact ID", async () => {
    const request = vi.fn(async () => response({ screenshot: png, original: "unused original" }));
    const images = await loadOdinImages(job, request);
    expect(request).toHaveBeenCalledWith("/api/agent/jobs/job_odin/odin-evidence", { signal: undefined });
    expect(images).toEqual([{
      type: "image", name: "odin-screenshot-1.png", mimeType: "image/png",
      sizeBytes: Buffer.from(png, "base64").byteLength, dataUrl: `data:image/png;base64,${png}`,
    }]);
    const transport = new FixtureT3Transport();
    await adapter(transport).run({ ...runRequest(route()), imageAttachments: images });
    // T3 stores the images first; the prompt carries its attachment references.
    const dispatch = transport.commands.find((command) => command.type === "message.dispatch");
    expect(transport.persisted).toEqual([{ messageId: dispatch?.messageId, uploaded: images, attachments: dispatch?.attachments }]);
  });

  it("uses an original when there is no annotated screenshot and deduplicates additional images", async () => {
    const images = await loadOdinImages(job, async () => response({
      original: png, screenshots: [`data:image/png;base64,${png}`],
    }));
    expect(images).toHaveLength(1);
  });

  it("does not request Odin evidence for another source", async () => {
    const request = vi.fn();
    await expect(loadOdinImages({ incident: { error: {} } } as ClaimedJob, request)).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it("cancels evidence retrieval with the investigation", async () => {
    const controller = new AbortController();
    const reason = new Error("Investigation cancelled");
    const result = loadOdinImages(job, async (_path, init) => {
      expect(init?.signal).toBe(controller.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }, controller.signal);
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
  });

  it.each([
    "https://attacker.invalid/image.png", "/tmp/image.png", "not base64",
    Buffer.from("not an image").toString("base64"), `data:image/jpeg;base64,${png}`,
  ])("rejects malformed images and external references: %s", async (screenshot) => {
    await expect(loadOdinImages(job, async () => response({ screenshot }))).rejects.toThrow(/screenshot/);
  });

  it("rejects changed report identity or bytes and unavailable evidence", async () => {
    await expect(loadOdinImages(job, async () => response({ screenshot: png }, { reportId: "other" })))
      .rejects.toThrow(/claimed report/);
    await expect(loadOdinImages(job, async () => new Response("{}"))).rejects.toThrow(/integrity/);
    await expect(loadOdinImages(job, async () => new Response("missing", { status: 404 })))
      .rejects.toThrow(/404/);
  });

  it("fails explicitly when image bounds would silently omit evidence", async () => {
    await expect(loadOdinImages(job, async () => response({ screenshots: Array(9).fill(png) })))
      .rejects.toThrow(/eight screenshots/);
    const large = Buffer.alloc(10 * 1024 * 1024 + 1);
    Buffer.from(png, "base64").copy(large);
    await expect(loadOdinImages(job, async () => response({ screenshot: large.toString("base64") })))
      .rejects.toThrow(/10 MiB/);
  });
});
