/** Local synthetic acceptance harness for the real Reports components. Never served by the Hub. */
import { buildSync } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ReportsResponse } from "../apps/console/src/api-reports.js";

const fixture: ReportsResponse = {
  generatedAt: "2026-09-28T12:00:00Z", dateBasis: "incident-first-seen",
  coverage: { incidentLimit: 2_000, runLimit: 5_000, truncated: false,
    notes: ["Synthetic local acceptance data, not production results.", "Incident-first-seen cohorts with lifetime outcomes.", "Complexity is derived from retained change evidence."] },
  incidents: [], runs: [],
};
for (let index = 0; index < 48; index++) {
  const modelId = ["gpt-6-astra", "gpt-6-sol", "claude-opus-5-5"][index % 3]!;
  const effort = ["low", "medium", "high", "xhigh"][Math.floor(index / 3) % 4]!;
  const score = [100, 380, 950, 2_700][Math.floor(index / 12)]! + index;
  const id = `synthetic-${index}`;
  const firstSeenAt = `2026-09-${String(1 + index % 24).padStart(2, "0")}T12:00:00Z`;
  const repository = index % 2 ? "example/payments" : "example/console";
  fixture.incidents.push({ id, title: `Synthetic task ${index + 1}`, firstSeenAt,
    sourceId: `source-${index % 2}`, sourceLabel: index % 2 ? "Email" : "Odin", repository });
  const estimatedUsd = Number((0.5 + (index % 9) * 0.35 + score / 1000).toFixed(2));
  fixture.runs.push({ id: `run-${index}`, incidentId: id, incidentIds: [id], createdAt: firstSeenAt,
    repository, deviceId: `device-${index % 2}`, deviceLabel: index % 2 ? "Linux Developer" : "Mac Developer",
    sessions: [{ sessionId: `session-${index}`, modelId, effort, estimatedUsd }], costUsd: estimatedUsd,
    costComplete: true, followUps: index % 6, followUpsComplete: true,
    pullRequests: [{ key: `github:example/${index}`, url: `https://github.com/example/console/pull/${index + 1}`,
      status: "MERGED", mergedAt: new Date(Date.parse(firstSeenAt) + (index + 1) * 3_600_000).toISOString() }],
    complexity: { score, band: score < 150 ? "low" : score < 600 ? "medium" : score < 2_000 ? "high" : "xhigh",
      additions: score - 75, deletions: 25, files: 2, capturedAt: firstSeenAt, basis: "retained-manifest" },
    landscapeExclusion: null });
}
// One route with a realistic spread for the complexity profile: an outlier, a $0 cost, an empty band and excluded runs.
const spread = [30, 45, 60, 80, 95, 120, 130, 140, 170, 210, 260, 320, 400, 480, 550, 650, 720, 880, 1_200, 1_500, 1_800, 2_400, 3_100, 9_500];
spread.forEach((score, index) => {
  const id = `profile-${index}`;
  const firstSeenAt = `2026-09-${String(1 + index % 24).padStart(2, "0")}T08:00:00Z`;
  fixture.incidents.push({ id, title: `Profile task ${index + 1}`, firstSeenAt, sourceId: "source-0", sourceLabel: "Odin", repository: "example/console" });
  const estimatedUsd = index === 3 ? 0 : index === 7 ? 14.5 : Number((0.4 + score / 600 + (index % 4) * 0.3).toFixed(2));
  const unmerged = index === 20, unscored = index === 21, unknownEffort = index === 22;
  fixture.runs.push({ id: `profile-run-${index}`, incidentId: id, incidentIds: [id], createdAt: firstSeenAt, repository: "example/console",
    deviceId: "device-0", deviceLabel: "Mac Developer",
    sessions: [{ sessionId: `profile-session-${index}`, modelId: "claude-opus-5-5", effort: unknownEffort ? null : "high", estimatedUsd }],
    costUsd: estimatedUsd, costComplete: true, followUps: Math.round(score / 700) + (index % 3) + (index === 7 ? 6 : 0), followUpsComplete: true,
    pullRequests: [{ key: `github:example/profile-${index}`, url: `https://github.com/example/console/pull/${900 + index}`,
      status: unmerged ? "OPEN" : "MERGED", mergedAt: unmerged ? null : new Date(Date.parse(firstSeenAt) + 7_200_000).toISOString() }],
    complexity: unscored ? null : { score, band: score < 150 ? "low" : score < 600 ? "medium" : score < 2_000 ? "high" : "xhigh",
      additions: Math.max(0, score - 50), deletions: 25, files: 1, capturedAt: firstSeenAt, basis: "retained-manifest" },
    landscapeExclusion: unmerged ? "PR not merged" : unknownEffort ? "Actual model or effort unavailable" : unscored ? "Incomplete change-size evidence" : null });
});
const source = `
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {ReportsContent} from './apps/console/src/screens/ReportsScreen.tsx';
const data = ${JSON.stringify(fixture)};
function Preview() {
  const [empty, setEmpty] = useState(false);
  const [many, setMany] = useState(false);
  return <MemoryRouter><header className="workspace-header"><div><h1>Reports</h1><p>Synthetic local acceptance data</p></div>
    <div className="header-actions"><button className="button secondary" onClick={()=>setEmpty(!empty)}>{empty?'Show populated data':'Show empty data'}</button>
    <button className="button secondary" onClick={()=>setMany(!many)}>{many?'Show normal models':'Show many models'}</button>
    <button className="button secondary" onClick={()=>{document.documentElement.dataset.theme=document.documentElement.dataset.theme==='dark'?'light':'dark'}}>Toggle theme</button></div></header>
    <ReportsContent data={empty ? {...data, incidents:[],runs:[]} : many ? {...data, runs:data.runs.map((run,index)=>({...run,sessions:run.sessions.map(session=>({...session,modelId:session.modelId+'-fixture-'+index}))}))} : data}/></MemoryRouter>;
}
createRoot(document.getElementById('root')).render(<Preview/>);
`;
const bundle = buildSync({ bundle: true, format: "iife", platform: "browser", write: false,
  outfile: "reports-preview.js", loader: { ".woff2": "dataurl", ".svg": "dataurl" },
  stdin: { contents: source, loader: "tsx", resolveDir: resolve(import.meta.dirname, "..") } });
const js = bundle.outputFiles.find((file) => file.path.endsWith(".js"))!.text.replaceAll("</script>", "<\\/script>");
const css = readFileSync(resolve(import.meta.dirname, "../apps/console/src/styles.css"), "utf8")
  + bundle.outputFiles.filter((file) => file.path.endsWith(".css")).map((file) => file.text).join("\n");
const html = `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reports implementation · synthetic acceptance</title><style>${css}</style></head><body><div class="app-shell"><nav class="navigation" aria-label="Primary"><div class="brand">FAULTLINE</div><div class="nav-items"><a href="#">Incidents</a><a href="#">Runs</a><a class="active" href="#">Reports</a><a href="#">Repos</a><a href="#">Sources</a><a href="#">Devices</a><a href="#">Settings</a></div></nav><main class="workspace"><div id="root"></div></main></div><script>${js}</script></body></html>`;
const output = process.argv[2] ?? "output/reports-review-v1/implementation.html";
writeFileSync(output, html);
console.log(`Wrote ${output}; 48 synthetic landscape tasks plus ${spread.length} complexity-profile runs.`);
