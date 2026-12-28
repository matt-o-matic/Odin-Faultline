/**
 * Renders the incident clustering surfaces as an HTML gallery against
 * the real stylesheet: an interactive incident list group, and
 * the drawer grouping section (suggestion chip, collapsed-under
 * banner, grouping rationale with variants, mark-as-duplicate picker
 * trigger) in each of its states.
 *
 * Usage: npx tsx scripts/render-incident-preview.tsx <output.html> <light|dark>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildSync } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  Incident,
  IncidentDetail,
  IncidentListItem,
} from "@faultline/contracts";
import { IncidentGroupingSection } from "../apps/console/src/screens/incidents/IncidentGroupingSection.js";

const noop = () => {};
const performNoop = async () => {};

function incident(overrides: Partial<Incident>): Incident {
  return {
    id: "inc_preview",
    organizationId: "org_default",
    correlationId: "cor_preview",
    traceId: "trace_preview",
    fingerprint: "fp_preview_1234",
    state: "active",
    status: "investigating",
    severity: "critical",
    title: "NullReferenceException: Object reference not set — CheckoutService.submit",
    error: {
      organizationId: "org_default",
      source: "flat-file",
      service: "checkout-api",
      environment: "production",
      severity: "critical",
      message: "Object reference not set to an instance of an object",
      occurredAt: "2026-08-01T12:00:00.000Z",
      repository: { slug: "acme/payments" },
      attributes: {},
    },
    occurrences: 12,
    firstSeenAt: "2026-08-01T11:00:00.000Z",
    lastSeenAt: "2026-08-01T12:00:00.000Z",
    timeline: [],
    ...overrides,
  } as Incident;
}

const allow = (reason: string) => ({ allowed: true, reason });
const deny = (reason: string) => ({ allowed: false, reason });

function detailFor(
  subject: Incident,
  actions: Partial<IncidentDetail["actions"]> = {},
): IncidentDetail {
  return {
    incident: subject,
    manualStart: { allowed: false, reason: "An investigation is active." },
    verification: { fullSuiteConfigured: false },
    stationReadiness: [],
    actions: {
      merge: allow("Merge this incident into another that shares its root cause."),
      markDuplicate: allow("Collapse this incident under the primary it duplicates."),
      separate: deny("This incident is not collapsed under another incident and has no grouped variants."),
      dismissSuggestion: deny("There is no active possible-duplicate suggestion."),
      ...actions,
    },
  } as IncidentDetail;
}

const states: Array<{ label: string; detail: IncidentDetail }> = [
  {
    label: "Possible-duplicate suggestion chip",
    detail: detailFor(incident({
      duplicateSuggestion: {
        incidentId: "inc_primary",
        rationale: "Both failures dereference a null cart handle in CheckoutService.submit; the first lines differ only by request id.",
        createdAt: "2026-08-01T12:05:00.000Z",
      },
    }), {
      dismissSuggestion: allow("Dismiss the possible-duplicate suggestion."),
    }),
  },
  {
    label: "Collapsed under a primary",
    detail: detailFor(incident({
      duplicateOfIncidentId: "inc_primary",
      clusterAssessment: {
        verdict: "likely-duplicate",
        candidateIncidentId: "inc_primary",
        causalEvidence: "Same null cart dereference at CheckoutService.submit (checkout.ts:42).",
        rationale: "Identical failing frame and cause behind different first lines.",
        failOpen: false,
        classifiedAt: "2026-08-01T12:05:00.000Z",
      },
    }), {
      merge: deny("This incident is already collapsed under another incident; separate it first."),
      markDuplicate: deny("This incident is already collapsed under another incident; separate it first."),
      separate: allow("Restore this incident as its own top-level incident."),
    }),
  },
  {
    label: "Primary with grouped variants",
    detail: detailFor(incident({
      canonicalTitle: "Null cart dereference in CheckoutService.submit",
      clusterAssessment: {
        verdict: "likely-duplicate",
        candidateIncidentId: "inc_preview",
        causalEvidence: "Same null cart dereference at CheckoutService.submit (checkout.ts:42).",
        rationale: "One root cause observed through four telemetry shapes.",
        failOpen: false,
        classifiedAt: "2026-08-01T12:05:00.000Z",
      },
      variants: [
        {
          fingerprint: "fp_variant_a01234",
          occurrences: 4,
          firstSeenAt: "2026-08-01T11:10:00.000Z",
          lastSeenAt: "2026-08-01T11:55:00.000Z",
        },
        {
          fingerprint: "fp_variant_b56789",
          occurrences: 2,
          firstSeenAt: "2026-08-01T11:30:00.000Z",
          lastSeenAt: "2026-08-01T11:58:00.000Z",
        },
      ],
    }), {
      merge: deny("Other incidents are collapsed under this one; separate them first."),
      markDuplicate: deny("Other incidents are collapsed under this one; separate them first."),
      separate: allow("Detach a grouped fingerprint so its next occurrence opens a new incident."),
    }),
  },
];

// The exact production list component is bundled below with injected data so
// the interactive gallery cannot drift from its loading and paging behavior.
const listItems: IncidentListItem[] = [
  {
    ...incident({
      canonicalTitle: "Null cart dereference in CheckoutService.submit",
      priority: {
        computed: 82,
        severityScore: 40,
        recurrenceScore: 30,
        impactScore: 12,
      },
    }),
    aggregateOccurrences: 9_000,
    linkedDuplicateCount: 6_076,
  },
  incident({
    id: "inc_other",
    fingerprint: "fp_other_112233",
    title: "Error: request failed",
    severity: "warning",
    status: "new",
    occurrences: 3,
    error: {
      organizationId: "org_default",
      source: "flat-file",
      service: "email-sender",
      environment: "production",
      severity: "warning",
      message: "Error: request failed",
      occurredAt: "2026-08-01T11:00:00.000Z",
      repository: { slug: "acme/notifications" },
      attributes: {},
    },
  }),
];

const linkedDuplicateTemplate = incident({
  id: "inc_linked_template",
  fingerprint: "fp_linked_template",
  title: "Linked checkout failure",
  occurrences: 1,
  duplicateOfIncidentId: "inc_preview",
});

const clientSource = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { IncidentListPanel } from "./apps/console/src/screens/incidents/IncidentListPanel.tsx";

const listItems = ${JSON.stringify(listItems)};
const linkedDuplicateTemplate = ${JSON.stringify(linkedDuplicateTemplate)};

function IncidentListPreview() {
  const [selectedIds, setSelectedIds] = useState(new Set());
  return <IncidentListPanel
    items={listItems}
    loadLinkedDuplicates={async (_incidentId, page) => {
      await new Promise((resolve) => window.setTimeout(resolve, 150));
      const pageSize = 25;
      const total = 6_076;
      const start = (page - 1) * pageSize;
      return {
        items: Array.from(
          { length: Math.min(pageSize, Math.max(0, total - start)) },
          (_, offset) => {
            const number = start + offset + 1;
            return {
              ...linkedDuplicateTemplate,
              id: \`inc_linked_\${number}\`,
              fingerprint: \`fp_linked_\${String(number).padStart(4, "0")}\`,
              title: \`Linked checkout failure \${number}\`,
              occurrences: number,
            };
          },
        ),
        page,
        pageSize,
        total,
      };
    }}
    onOpen={(incident) => { document.body.dataset.openedIncident = incident.id; }}
    revisionToken={1}
    selectable
    selectedIds={selectedIds}
    onSelect={(incidentId, selected) => setSelectedIds((current) => {
      const next = new Set(current);
      if (selected) next.add(incidentId);
      else next.delete(incidentId);
      return next;
    })}
  />;
}

createRoot(document.getElementById("incident-list-preview")).render(<IncidentListPreview />);
`;
const clientBundle = buildSync({
  bundle: true,
  format: "iife",
  platform: "browser",
  stdin: {
    contents: clientSource,
    loader: "tsx",
    resolveDir: resolve(import.meta.dirname, ".."),
    sourcefile: "incident-preview-client.tsx",
  },
  write: false,
}).outputFiles[0]!.text.replaceAll("</script>", "<\\/script>");

const listMarkup = `
<section class="list-panel" aria-label="Incident queue">
  <div class="list-heading incident-grid"><span>Signal</span><span>Service</span><span>Status</span><span>State</span><span>Last seen</span></div>
  <div id="incident-list-preview"></div>
</section>`;

const styles = readFileSync(
  resolve(import.meta.dirname, "../apps/console/src/styles.css"),
  "utf8",
) + readFileSync(
  resolve(import.meta.dirname, "../apps/console/src/incidents.css"),
  "utf8",
);

const sections = [
  `<section class="preview-state"><h1 class="preview-label">Incident list — collapsed cluster</h1>${listMarkup}</section>`,
  ...states.map(({ label, detail }) => {
    const markup = renderToStaticMarkup(
      createElement(IncidentGroupingSection, {
        detail,
        busy: false,
        perform: performNoop,
        onOpenIncident: noop,
      }),
    // The gallery is static; open every expander so its content is
    // visible for review.
    ).replaceAll("<details", "<details open");
    return `<section class="preview-state"><h1 class="preview-label">${label}</h1><div class="preview-drawer">${markup}</div></section>`;
  }),
].join("\n");

const theme = process.argv[3] === "dark" ? "dark" : "light";

const html = `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" href="data:," />
<title>Incident clustering gallery — ${theme}</title>
<style>${styles}</style>
<style>
body { margin: 0; padding: 1rem; background: var(--background); color: var(--text); }
.preview-state { margin: 0 0 2rem; padding: 1rem; border: 0.0625rem dashed var(--line); background: var(--background); }
.preview-label { font: 700 0.8rem/1.2 Inter, system-ui, sans-serif; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-subtle); margin: 0 0 0.75rem; }
.preview-drawer { max-width: 30rem; padding: 1rem; border: 0.0625rem solid var(--line); border-radius: 0.55rem; background: var(--surface-raised); }
</style>
</head>
<body>${sections}<script>${clientBundle}</script></body>
</html>`;

const output = process.argv[2] ?? `incident-gallery-${theme}.html`;
writeFileSync(output, html);
console.log(`Wrote ${output} (${states.length + 1} states, ${theme} theme)`);
