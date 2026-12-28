/**
 * Renders the run workspace in every banner mode as a static HTML
 * gallery using the real components and stylesheet, so the console's
 * run presentation can be visually validated at desktop and
 * portrait-mobile widths without an authenticated stack.
 *
 * Usage: npx tsx scripts/render-run-banner-preview.tsx <output.html> <light|dark>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { RunWorkspace } from "../apps/console/src/screens/runs/RunWorkspace.js";
import { prBabysittingFixtureStates, runBannerFixtureStates } from "../apps/console/src/screens/runs/run-banner-fixtures.js";

const states = [...runBannerFixtureStates, ...prBabysittingFixtureStates];

const noopAsync = async () => {};
const noop = () => {};
const activeTab = process.argv[4] === "t3" ? "codex" : "overview";

const styles = readFileSync(
  resolve(import.meta.dirname, "../apps/console/src/styles.css"),
  "utf8",
);

const sections = states.map(({ label, detail: runDetail }) => {
  const markup = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(RunWorkspace, {
        detail: runDetail,
        loading: false,
        activeTab,
        onAction: noop,
        onApprovalDecision: noop,
        onCleanup: noop,
        onDuplicateDecision: noop,
        onPriority: noopAsync,
        onSteer: noopAsync,
        onFollowUp: noopAsync,
        onPrBabysitting: noopAsync,
        onRevalidate: noopAsync,
        onAcceptVerification: noopAsync,
        onSubmitCurrentWork: noopAsync,
        onWorkspaceCleanup: noop,
        onArchive: noop,
        onDelete: noop,
        onTab: noop,
        onRetryLoad: noop,
      }),
    ),
  );
  return `<section class="preview-state"><h1 class="preview-label">${label}</h1>${markup}</section>`;
}).join("\n");

// The console's palette lives entirely under :root[data-theme="…"].
// The gallery must declare a theme or every colour variable is
// undefined and the page renders unreadable default-black text.
const theme = process.argv[3] === "dark" ? "dark" : "light";

const html = `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Run banner gallery — ${theme} — ${activeTab === "codex" ? "t3" : activeTab}</title>
<style>${styles}</style>
<style>
body { margin: 0; padding: 1rem; background: var(--background); color: var(--text); }
.preview-state { margin: 0 0 2rem; padding: 1rem; border: 0.0625rem dashed var(--line); background: var(--background); }
.preview-label { font: 700 0.8rem/1.2 Inter, system-ui, sans-serif; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-subtle); margin: 0 0 0.75rem; }
</style>
</head>
<body>${sections}</body>
</html>`;

const output = process.argv[2] ?? `run-banner-gallery-${theme}.html`;
writeFileSync(output, html);
console.log(`Wrote ${output} (${states.length} states, ${theme} theme)`);
