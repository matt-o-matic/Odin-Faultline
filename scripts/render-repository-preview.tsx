/**
 * Local synthetic acceptance harness for the real repository detail page.
 * Never served by the Hub. API calls and the realtime stream are stubbed
 * in the page so every tab renders without an authenticated stack.
 *
 * Usage: npx tsx scripts/render-repository-preview.tsx <output.html>
 * Open with `#empty` to render a repository with no runs or incidents.
 */
import { buildSync } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  RepositoryPolicySchema,
  StationPolicySchema,
  type ProviderRegistration,
  type RepositoryCatalogResponse,
} from "@faultline/contracts";

const at = "2026-10-06T12:00:00.000Z";
const slug = "acme-labs/acme-api";
const registrations: ProviderRegistration[] = [
  { id: "prg_github_main", organizationId: "org_preview", adapterId: "github", label: "GitHub · acme-labs", enabled: true, createdAt: at, updatedAt: at },
];
const policy = RepositoryPolicySchema.parse({
  slug,
  defaultBranch: "main",
  eligibleStationIds: ["dev_mac", "dev_linux"],
  scm: { adapterId: "github", registrationId: "prg_github_main" },
  tracker: { adapterId: "github", registrationId: "prg_github_main" },
  verification: { focused: [], fullSuite: [["npm", "run", "check"]], uiPaths: [], uiCommands: [] },
  publication: { mode: "live", issueApprovalRequired: false, changeRequestApprovalRequired: true, issueTags: ["faultline", "acme-api"] },
  associations: { processes: ["acme-api"], logPaths: [], services: ["acme"] },
});
const stationPolicies = [
  StationPolicySchema.parse({ stationId: "dev_mac", displayName: "Development Mac", maxConcurrentInvestigations: 2 }),
  StationPolicySchema.parse({ stationId: "dev_linux", displayName: "Linux build box" }),
  // Release rollout writes a policy for every active device, Intake included.
  StationPolicySchema.parse({ stationId: "mon_prod_web", displayName: "Intake · prod-web-1" }),
];
const github = (registrationId: string) => ({ adapterId: "github" as const, registrationId, capabilities: [], authenticated: true, accountLabel: "developer", detail: "Authenticated" });
const stations: NonNullable<RepositoryCatalogResponse["stations"]> = [
  {
    id: "dev_mac", label: "Development Mac", connected: true, sourceFolders: ["/Users/operator/source"],
    checkouts: [{ stationId: "dev_mac", repositorySlug: slug, status: "available", sourceFolders: ["/Users/operator/source"], path: "/Users/operator/source/acme-api", observedAt: at }],
    providerAuthentication: [github("prg_github_main")],
    repositoryReadiness: [{ repositorySlug: slug, stationId: "dev_mac", label: "Development Mac", eligible: true, reason: "Ready to claim investigations.", activeInvestigations: 0, maximumConcurrent: 2 }],
  },
  {
    id: "dev_linux", label: "Linux build box", connected: false, sourceFolders: ["/srv/source"],
    checkouts: [{ stationId: "dev_linux", repositorySlug: slug, status: "checkout-required", sourceFolders: ["/srv/source"], observedAt: at }],
    providerAuthentication: [],
    repositoryReadiness: [{ repositorySlug: slug, stationId: "dev_linux", label: "Linux build box", eligible: false, reason: "The station is offline and has no checkout of this repository." }],
  },
];
const fixture = {
  repository: { slug, description: "Acme customer API", isPrivate: true, url: `https://github.com/${slug}`, defaultBranch: "main", pushedAt: "2026-10-05T18:00:00.000Z", viewerPermission: "ADMIN" },
  policy, policies: [policy], registrations, stationPolicies, stations,
  processes: [{ name: "acme-api", status: "online", logs: [{ path: "/var/log/acme-api.log", label: "acme-api.log" }] }],
  monitorSources: [],
};
const incident = (index: number) => ({
  id: `inc_preview_${index}`, organizationId: "org_preview", state: index === 2 ? "investigating" : "open", status: index === 2 ? "running" : "queued",
  severity: index === 0 ? "high" : "medium", title: ["TypeError: Cannot read properties of undefined (reading 'customerId')", "Timeout calling billing service", "Unhandled rejection in webhook retry"][index]!,
  occurrences: [42, 3, 1][index]!, firstSeenAt: "2026-10-01T09:00:00.000Z", lastSeenAt: new Date(Date.parse(at) - (index + 1) * 3_600_000).toISOString(),
  error: { service: "acme-api", message: "", attributes: {}, repository: { slug } },
});
const run = (index: number) => ({
  id: `job_preview_${index}`, organizationId: "org_preview", incidentId: `inc_preview_${index}`, state: index === 0 ? "complete" : "running-engine",
  createdAt: at, updatedAt: at, repositorySlug: slug, providerReferences: [], message: "", engineWorkspace: { status: "retained", stationId: "dev_mac", retainedAt: at, baselineRevision: "abc" },
  incident: { id: `inc_preview_${index}`, title: incident(index).title, service: "acme-api", repository: slug, severity: "medium" },
  workspaceOwner: { stationId: "dev_mac", label: "Development Mac" },
});
const lists = {
  incidents: { items: [0, 1, 2].map(incident), page: 1, pageSize: 12, total: 3 },
  runs: { items: [0, 1].map(run), page: 1, pageSize: 12, total: 2 },
};

const source = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { AuthProvider } from "./apps/console/src/auth.tsx";
import { SystemProvider } from "./apps/console/src/system.tsx";
import { RepositoryDrawer } from "./apps/console/src/screens/repositories/RepositoryDrawer.tsx";
const fixture = ${JSON.stringify(fixture)};
function Preview() {
  const [stationId, setStationId] = useState("dev_mac");
  return <MemoryRouter><AuthProvider><SystemProvider>
    <RepositoryDrawer repository={fixture.repository} policy={fixture.policy} checkout={fixture.stations.find((s) => s.id === stationId)?.checkouts[0]}
      policies={fixture.policies} processes={fixture.processes} providerRegistrations={fixture.registrations}
      stations={fixture.stationPolicies} stationStatuses={fixture.stations} monitorSources={fixture.monitorSources}
      selectedStationId={stationId} expectedRevisionId="rev_preview" onClose={() => {}} onChooseClone={() => {}}
      onSelectStation={setStationId} onSaved={() => {}} onRemoved={() => {}} />
  </SystemProvider></AuthProvider></MemoryRouter>;
}
createRoot(document.getElementById("root")).render(<Preview />);
`;
const stub = `const lists = ${JSON.stringify(lists)};
const empty = location.hash === "#empty";
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
window.fetch = async (input) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.includes("/auth/session")) return json({ state: "authenticated", method: "local", user: { displayName: "Preview admin", roles: ["tenant-admin"] } });
  if (url.includes("/incidents?")) return json(empty ? { items: [], page: 1, pageSize: 12, total: 0 } : lists.incidents);
  if (url.includes("/jobs?")) return json(empty ? { items: [], page: 1, pageSize: 12, total: 0 } : lists.runs);
  return json({});
};
window.EventSource = class { constructor() { this.readyState = 0; } addEventListener() {} removeEventListener() {} close() {} };
`;
const bundle = buildSync({ bundle: true, format: "iife", platform: "browser", write: false,
  outfile: "repository-preview.js", loader: { ".woff2": "dataurl", ".svg": "dataurl" },
  stdin: { contents: source, loader: "tsx", resolveDir: resolve(import.meta.dirname, "..") } });
const js = bundle.outputFiles.find((file) => file.path.endsWith(".js"))!.text.replaceAll("</script>", "<\\/script>");
// Match main.tsx's import order so the page inherits the same cascade.
const css = ["styles.css", "incidents.css", "auth.css", "repositories.css", "styles-settings.css", "sources.css", "devices.css", "workspace-cleanup.css", "cost.css"]
  .map((file) => readFileSync(resolve(import.meta.dirname, `../apps/console/src/${file}`), "utf8")).join("\n")
  + bundle.outputFiles.filter((file) => file.path.endsWith(".css")).map((file) => file.text).join("\n");
const html = `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Repository detail · synthetic acceptance</title><script>${stub}</script><style>${css}</style></head><body><div class="app-shell"><nav class="navigation" aria-label="Primary"><div class="brand">FAULTLINE</div><div class="nav-items"><a href="#">Incidents</a><a href="#">Runs</a><a href="#">Reports</a><a class="active" href="#">Repos</a><a href="#">Sources</a><a href="#">Devices</a><a href="#">Settings</a></div></nav><main class="workspace"><div id="root"></div></main></div><script>${js}</script></body></html>`;
const output = process.argv[2] ?? "output/repository-preview.html";
writeFileSync(output, html);
console.log(`Wrote ${output}`);
