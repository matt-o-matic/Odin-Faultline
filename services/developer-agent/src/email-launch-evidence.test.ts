import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cleanupEmailLaunchEvidence,
  evidenceDirectoryForJob,
  loadEmailLaunchPrompt,
} from "./email-launch-evidence.js";

describe("email launch evidence trust boundary", () => {
  it("materializes only claimed-job evidence beside the worktree and cleans it", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-email-evidence-"));
    const worktree = join(root, "worktree");
    const bytes = Buffer.from("clean evidence", "utf8");
    const snapshot = {
      intakeId: "email_intake_one",
      issueId: "email_issue_one",
      prompt: "Investigate this issue.",
      selectedAttachmentIds: ["email_attachment_one"],
      selectedAttachmentHashes: [createHash("sha256").update(bytes).digest("hex")],
      selectedAttachmentArtifacts: [{ attachmentId: "email_attachment_one", artifactId: "art_attachment_one" }],
      createdAt: "2026-08-11T00:00:00.000Z",
      createdBy: "portal:operator",
    };
    const job = { id: "job_email_one", emailLaunchEvidenceSnapshotArtifactId: "art_snapshot_one" } as any;
    const response = new Response(JSON.stringify({
      snapshot,
      snapshotSha256: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
      attachments: [{ attachmentId: "email_attachment_one", filename: "../evidence.txt", sha256: snapshot.selectedAttachmentHashes[0], contentBase64: bytes.toString("base64"), decodedText: "clean text" }],
    }), { status: 200 });
    try {
      const prompt = await loadEmailLaunchPrompt(job, async () => response, worktree);
      const evidenceDirectory = evidenceDirectoryForJob(worktree, job.id);
      expect(prompt).toMatch(/^The following email-derived prompt, message body/u);
      expect(prompt).toContain("<email-launch-evidence>");
      expect(relative(worktree, evidenceDirectory).startsWith("..")).toBe(true);
      expect(await readFile(join(evidenceDirectory, "001-email_attachment_one-__evidence.txt"), "utf8")).toBe("clean evidence");
      await cleanupEmailLaunchEvidence(job, worktree);
      await expect(readFile(evidenceDirectory)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a changed snapshot hash without leaving evidence files", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-email-evidence-invalid-"));
    const worktree = join(root, "worktree");
    const job = { id: "job_email_invalid", emailLaunchEvidenceSnapshotArtifactId: "art_snapshot_invalid" } as any;
    const snapshot = {
      intakeId: "email_intake_invalid",
      issueId: "email_issue_invalid",
      prompt: "Investigate this issue.",
      selectedAttachmentIds: [],
      selectedAttachmentHashes: [],
      selectedAttachmentArtifacts: [],
      createdAt: "2026-08-11T00:00:00.000Z",
      createdBy: "portal:operator",
    };
    const transfer = (snapshotSha256: string) => async () => new Response(JSON.stringify({ snapshot, snapshotSha256, attachments: [] }), { status: 200 });
    try {
      // The transfer is valid in every respect except the hash, so only the hash comparison can reject it.
      await expect(loadEmailLaunchPrompt(job, transfer("0".repeat(64)), worktree)).rejects.toThrow(/integrity validation/);
      await expect(readFile(evidenceDirectoryForJob(worktree, job.id))).rejects.toThrow();
      const matching = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      await expect(loadEmailLaunchPrompt(job, transfer(matching), worktree)).resolves.toContain(snapshot.prompt);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes only the stale directory for the claimed job before retrying", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-email-evidence-stale-"));
    const worktree = join(root, "worktree");
    const bytes = Buffer.from("retry evidence", "utf8");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const snapshot = {
      intakeId: "email_intake_retry",
      issueId: "email_issue_retry",
      prompt: "Retry this issue.",
      selectedAttachmentIds: ["email_attachment_retry"],
      selectedAttachmentHashes: [hash],
      selectedAttachmentArtifacts: [{ attachmentId: "email_attachment_retry", artifactId: "art_retry" }],
      createdAt: "2026-08-11T00:00:00.000Z",
      createdBy: "portal:operator",
    };
    const job = { id: "job_email_retry", emailLaunchEvidenceSnapshotArtifactId: "art_snapshot_retry" } as any;
    const evidenceDirectory = evidenceDirectoryForJob(worktree, job.id);
    try {
      await mkdir(evidenceDirectory, { recursive: true });
      await writeFile(join(evidenceDirectory, "stale.txt"), "stale");
      const response = async () => new Response(JSON.stringify({
        snapshot,
        snapshotSha256: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
        attachments: [{ attachmentId: "email_attachment_retry", filename: "trace.pdf", sha256: hash, contentBase64: bytes.toString("base64") }],
      }), { status: 200 });
      await loadEmailLaunchPrompt(job, response, worktree);
      await expect(readFile(join(evidenceDirectory, "stale.txt"))).rejects.toThrow();
      await expect(readFile(join(evidenceDirectory, "001-email_attachment_retry-trace.pdf"), "utf8")).resolves.toBe("retry evidence");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
