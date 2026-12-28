import { randomUUID } from "node:crypto";
import { type Incident, ProviderBindingSchema } from "@faultline/contracts";
import { JiraTrackerAdapter } from "../services/developer-agent/src/jira.js";

const baseUrl = process.env.FAULTLINE_JIRA_TEST_BASE_URL?.trim();
const projectKey = process.env.FAULTLINE_JIRA_TEST_PROJECT?.trim();
if (!baseUrl || !projectKey) {
  throw new Error(
    "Set FAULTLINE_JIRA_TEST_BASE_URL and FAULTLINE_JIRA_TEST_PROJECT to a read-accessible Jira Cloud project.",
  );
}

const binding = ProviderBindingSchema.parse({
  adapterId: "jira",
  baseUrl,
  projectKey,
});
const adapter = new JiraTrackerAdapter();
const authentication = await adapter.probeAuthentication();
if (!authentication.authenticated) {
  throw new Error(authentication.detail);
}

const probeId = randomUUID();
const occurredAt = new Date().toISOString();
const incident: Incident = {
  id: `inc_jira_read_${probeId}`,
  organizationId: "org_read_probe",
  correlationId: `cor_jira_read_${probeId}`,
  traceId: `trace_jira_read_${probeId}`,
  fingerprint: `jira-read-probe-${probeId}`,
  state: "open",
  status: "triaged",
  severity: "warning",
  title: `Faultline unique Jira read probe ${probeId}`,
  error: {
    organizationId: "org_read_probe",
    source: "flat-file",
    service: "faultline-read-probe",
    environment: "test",
    severity: "warning",
    message: `Faultline unique Jira read probe ${probeId}`,
    occurredAt,
    repository: { slug: "faultline/read-probe" },
    attributes: {},
  },
  occurrences: 1,
  firstSeenAt: occurredAt,
  lastSeenAt: occurredAt,
  timeline: [],
};
const duplicate = await adapter.searchDuplicates(incident, binding);

process.stdout.write(`${JSON.stringify({
  authenticated: true,
  account: authentication.accountLabel,
  site: new URL(baseUrl).origin,
  project: projectKey.toUpperCase(),
  duplicateSearch: duplicate.outcome,
  writesAttempted: false,
})}\n`);
