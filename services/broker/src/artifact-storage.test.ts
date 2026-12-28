import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalArtifactStorage } from "./artifact-storage.js";

describe("local artifact storage boundaries", () => {
  it("round-trips tenant-keyed content and rejects path escape keys", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-artifacts-"));
    try {
      const storage = new LocalArtifactStorage(root);
      const stored = await storage.put("org_alpha", Buffer.from("verification"), "text/plain");
      expect(stored.objectKey.startsWith("org_alpha/")).toBe(true);
      expect(Buffer.from(await storage.get(stored.objectKey)).toString("utf8")).toBe("verification");
      await expect(storage.get("../outside")).rejects.toThrow(/escapes/i);
      await expect(storage.get("org_alpha/../../outside")).rejects.toThrow(/escapes/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
