import {
  redactCredentials,
  type Incident,
  type ProviderObjectReference,
  type VerificationResult,
  type WorktreeManifest,
} from "@faultline/contracts";
import { runCommand } from "./process.js";
import {
  assertPreparedWorktree,
  type PreparedWorktree,
} from "./worktree.js";

const maximumPublishedFiles = 500;

export async function commitVerifiedChange(
  worktree: PreparedWorktree,
  incident: Incident,
  investigationId: string,
  signal?: AbortSignal,
): Promise<string> {
  await assertPreparedWorktree(worktree);
  signal?.throwIfAborted();
  await runCommand("git", ["add", "-A"], {
    cwd: worktree.path,
    signal,
  });
  const staged = (await runCommand("git", [
    "diff",
    "--cached",
    "--name-only",
    "-z",
  ], {
    cwd: worktree.path,
    signal,
  })).stdout.split("\0").filter(Boolean);
  if (!staged.length) {
    return await publicationRevision(worktree, signal);
  }
  await runCommand("git", [
    "-c",
    "user.name=Faultline Agent",
    "-c",
    "user.email=faultline@localhost.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-gpg-sign",
    "-m",
    `fix: ${singleLine(incident.title, 68) || "investigation fix"}`,
    "-m",
    `Faultline-Investigation: ${singleLine(investigationId, 160)}`,
    "-m",
    `Faultline-Incident: ${singleLine(incident.id, 160)}`,
    "-m",
    `Faultline-Incident-Fingerprint: ${singleLine(
      incident.fingerprint,
      240,
    )}`,
  ], {
    cwd: worktree.path,
    signal,
  });
  return await publicationRevision(worktree, signal);
}

async function publicationRevision(
  worktree: PreparedWorktree,
  signal?: AbortSignal,
): Promise<string> {
  const revision = (await runCommand("git", ["rev-parse", "HEAD"], {
    cwd: worktree.path,
    signal,
  })).stdout.trim();
  if (!/^[0-9a-f]{40,64}$/i.test(revision)) {
    throw new Error("Git returned an invalid publication commit.");
  }
  return revision.toLowerCase();
}

export function buildPullRequestBody(input: {
  incident: Incident;
  engineSummary: string;
  manifest: WorktreeManifest;
  verification: VerificationResult;
  providerReferences: ProviderObjectReference[];
}): string {
  const files = input.manifest.files.slice(0, maximumPublishedFiles)
    .map((file) =>
      `- ${file.state}: ${markdownText(JSON.stringify(file.path), 4_200)}`);
  if (input.manifest.files.length > maximumPublishedFiles) {
    files.push(
      `- ${input.manifest.files.length - maximumPublishedFiles} additional file(s) are recorded in the run artifact.`,
    );
  }
  const preexisting = input.manifest.preexistingFiles
    .slice(0, maximumPublishedFiles)
    .map((file) =>
      `- ${file.state}: ${markdownText(JSON.stringify(file.path), 4_200)}`);
  const verification = input.verification.commandResults.map((result) => {
    const duration = Math.max(
      0,
      Date.parse(result.completedAt) - Date.parse(result.startedAt),
    );
    return `- ${result.passed ? "PASS" : "FAIL"} (${duration} ms): ${markdownText(
      JSON.stringify(result.command),
      4_200,
    )}`;
  });
  const references = input.providerReferences.map((reference) =>
    `- ${markdownText(reference.kind, 120)}: ${markdownText(
      reference.url,
      2_000,
    )}`);
  return [
    "## Incident",
    "",
    markdownText(input.incident.title, 1_000),
    "",
    `- Service: ${markdownText(input.incident.error.service, 240)}`,
    `- Environment: ${markdownText(input.incident.error.environment, 120)}`,
    `- Fingerprint: ${markdownText(input.incident.fingerprint, 500)}`,
    `- Occurrences: ${input.incident.occurrences}`,
    "",
    "## Investigation and root cause",
    "",
    markdownText(
      input.engineSummary.trim()
        || "The engine did not provide a narrative summary.",
      12_000,
      true,
    ),
    "",
    "## Material changes",
    "",
    markdownText(input.manifest.diffSummary, 20_000, true),
    "",
    "## Pre-publication worktree manifest",
    "",
    "Every file listed here was dirty in the isolated worktree immediately before Faultline committed and pushed the verified change. Faultline attributes the complete published change to this investigation and does not infer per-line human-versus-engine authorship.",
    "",
    ...(files.length ? files : ["- No files recorded"]),
    "",
    "### Files already dirty when this run began or resumed",
    "",
    ...(preexisting.length
      ? preexisting
      : ["- None; the assigned worktree began clean."]),
    "",
    "## Independent station verification",
    "",
    markdownText(input.verification.summary, 20_000, true),
    "",
    ...(verification.length
      ? verification
      : input.verification.commands.map((command) =>
          `- PASS: ${markdownText(JSON.stringify(command), 4_200)}`)),
    "",
    "## Provider references",
    "",
    ...(references.length ? references : ["- None"]),
    "",
    "> Faultline created this request for review and will never merge it.",
  ].join("\n").slice(0, 450_000);
}

export function publicationTitle(incident: Incident): string {
  return `Fix: ${singleLine(incident.title, 220) || "investigation fix"}`;
}

function singleLine(value: string, maximum: number): string {
  return redactCredentials(value)
    .replace(/[\0-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maximum);
}

function markdownText(
  value: string,
  maximum: number,
  preserveLines = false,
): string {
  const normalized = redactCredentials(value)
    .replace(/\0/g, "\uFFFD")
    .replace(/\r\n?/g, "\n")
    .slice(0, maximum);
  const escaped = normalized
    .replace(/\\/g, "\\\\")
    .replace(/([`*_[\]<>#])/g, "\\$1")
    .replace(/@/g, "&#64;");
  return preserveLines
    ? escaped
    : escaped.replace(/\s+/g, " ").trim();
}
