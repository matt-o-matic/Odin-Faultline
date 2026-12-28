import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Incident } from "@faultline/contracts";
import { GitHubProviderAdapter } from "../services/developer-agent/src/github.js";
import { runCommand } from "../services/developer-agent/src/process.js";

const root = resolve(import.meta.dirname, "..");
const configured = process.env.FAULTLINE_GITHUB_TEST_REPOSITORY?.trim();
const repository = configured || (await runCommand(
  "gh",
  ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
  { cwd: root, timeoutMs: 15_000, maxBuffer: 64 * 1024 },
)).stdout.trim();
if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) {
  throw new Error("A valid read-only GitHub test repository could not be resolved.");
}

const adapter = new GitHubProviderAdapter();
const authentication = await adapter.probeAuthentication();
if (!authentication.authenticated || !authentication.accountLabel) {
  throw new Error(authentication.detail);
}
const resolved = await adapter.resolveRepository(
  { adapterId: "github" },
  { slug: repository },
);
const nonce = randomUUID().replace(/-/g, "");
const incident = readOnlyIncident(repository, nonce);
const duplicate = await adapter.searchDuplicates(incident, { adapterId: "github" });

process.stdout.write(`${JSON.stringify({
  authenticated: true,
  account: authentication.accountLabel,
  repository: resolved.slug,
  defaultBranch: resolved.defaultBranch,
  duplicateSearch: duplicate.outcome,
  writesAttempted: false,
})}\n`);

function readOnlyIncident(repositorySlug: string, nonce: string): Incident {
  const occurredAt = new Date().toISOString();
  return {
    id: `inc_read_${nonce.slice(0, 16)}`,
    organizationId: "org_read_only",
    correlationId: `cor_${nonce.slice(0, 16)}`,
    traceId: `trace_${nonce.slice(0, 16)}`,
    fingerprint: `read-only-${nonce}`,
    state: "active",
    status: "investigating",
    severity: "error",
    title: `Faultline read-only provider probe ${nonce}`,
    error: {
      organizationId: "org_read_only",
      source: "flat-file",
      service: "provider-probe",
      environment: "development",
      severity: "error",
      message: `Faultline read-only provider probe ${nonce}`,
      occurredAt,
      repository: { slug: repositorySlug },
      attributes: {},
    },
    occurrences: 1,
    firstSeenAt: occurredAt,
    lastSeenAt: occurredAt,
    timeline: [],
  };
}
