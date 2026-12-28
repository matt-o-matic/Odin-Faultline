/**
 * Renders the Developer station policy editor — every subtab, plus the
 * grouped capability controls — as a static HTML gallery using the real
 * components and stylesheets, so the device configuration screen can be
 * visually validated at desktop and portrait-mobile widths without an
 * authenticated stack.
 *
 * Usage: npx tsx scripts/render-station-policy-preview.tsx <output.html> <light|dark>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { AgentInventory } from "@faultline/contracts";
import { StationPolicyEditor } from "../apps/console/src/screens/devices/StationPolicyDrawer.js";

// Match main.tsx's import order so the gallery inherits the same cascade.
const styles = ["styles.css", "repositories.css", "styles-settings.css", "devices.css"]
  .map((file) => readFileSync(
    resolve(import.meta.dirname, `../apps/console/src/${file}`),
    "utf8",
  ))
  .join("\n");

const agent = {
  id: "dev_preview",
  organizationId: "org_preview",
  deviceId: "dvc_preview",
  type: "developer",
  displayName: "build-mac.local Developer",
  status: "active",
  supportedContractVersions: [1],
  platform: { os: "macos", architecture: "arm64", version: "25.5.0" },
  capabilities: [
    "agent.status",
    "developer.configuration",
    "developer.investigation",
    "developer.investigation.approval-parking",
    "developer.investigation.pause-after-turn",
    "developer.investigation.resume-automation",
    "developer.investigation.revalidate",
    "developer.investigation.route-override",
    "developer.investigation.stop-now",
    "developer.investigation.submit-current-work",
    "developer.investigation.sync-session",
    "developer.repositories",
    "developer.repository.clone",
    "developer.status",
    "engine.classification.duplicate",
    "engine.classification.mini",
    "engine.classification.nano",
    "engine.codex",
    "engine.t3",
    "provider.github",
    "tracker.azure-devops",
    "tracker.github",
    "tracker.issue-tags",
    "tracker.jira",
  ].map((id) => ({ id, version: 1 })),
} as unknown as AgentInventory;

const states: Array<{ label: string; search: string }> = [
  { label: "General · grouped capabilities", search: "?tab=general" },
  { label: "Developer · Checkout", search: "?tab=engine&section=checkout" },
  { label: "Developer · Engine", search: "?tab=engine&section=engine" },
  { label: "Developer · Model routing", search: "?tab=engine&section=routing" },
  { label: "Developer · Escalation", search: "?tab=engine&section=escalation" },
  {
    label: "Developer · Effective routes",
    search: "?tab=engine&section=effective",
  },
];

const sections = states.map(({ label, search }) => {
  const markup = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: [`/devices/dvc_preview/developer/configuration${search}`] },
      createElement(StationPolicyEditor, {
        agent,
        expectedRevisionId: "rev_preview",
        onSaved: () => undefined,
      }),
    ),
  );
  return `<section class="preview-state"><h1 class="preview-label">${label}</h1>${markup}</section>`;
}).join("\n");

// The console's palette lives entirely under :root[data-theme="…"].
const theme = process.argv[3] === "dark" ? "dark" : "light";

const html = `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Station policy gallery — ${theme}</title>
<style>${styles}</style>
<style>
body { margin: 0; padding: 1rem; background: var(--background); color: var(--text); }
.preview-state { margin: 0 0 2rem; padding: 1rem; border: 0.0625rem dashed var(--line); background: var(--background); }
.preview-label { font: 700 0.8rem/1.2 Inter, system-ui, sans-serif; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-subtle); margin: 0 0 0.75rem; }
</style>
</head>
<body>${sections}</body>
</html>`;

const output = process.argv[2] ?? `station-policy-gallery-${theme}.html`;
writeFileSync(output, html);
console.log(`Wrote ${output} (${states.length} states, ${theme} theme)`);
