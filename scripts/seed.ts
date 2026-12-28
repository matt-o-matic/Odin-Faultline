import { DEFAULT_ORGANIZATION_ID, PORTS, type ObservedError } from "@faultline/contracts";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

if (process.env.NODE_ENV === "production") {
  throw new Error("Demo seed data is disabled in production.");
}

const now = Date.now();
const internalToken = (await readFile(resolve("data/internal-token"), "utf8")).trim();
const events: ObservedError[] = [
  {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "app-insights",
    service: "checkout-api",
    environment: "production",
    severity: "critical",
    message: "TypeError: Cannot read properties of undefined (reading 'total')",
    stack: "TypeError: Cannot read properties of undefined (reading 'total')\n    at calculateOrder (src/orders/total.ts:84:17)\n    at submitOrder (src/orders/submit.ts:31:9)",
    occurredAt: new Date(now - 2 * 60_000).toISOString(),
    repository: { slug: "example/checkout-api" },
    attributes: { synthetic: "true", region: "east-us" },
  },
  {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "pm2",
    service: "identity-worker",
    environment: "staging",
    severity: "error",
    message: "TokenRefreshError: refresh token was rejected by upstream",
    stack: "TokenRefreshError: refresh token was rejected by upstream\n    at refreshSession (src/auth/session.ts:119:11)",
    occurredAt: new Date(now - 18 * 60_000).toISOString(),
    repository: { slug: "example/identity-worker" },
    attributes: { synthetic: "true", pm2Process: "identity-worker-0" },
  },
  {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "invoice-jobs",
    environment: "production",
    severity: "warning",
    message: "InvoiceExportError: renderer exceeded its configured deadline",
    occurredAt: new Date(now - 70 * 60_000).toISOString(),
    repository: { slug: "example/invoice-jobs" },
    attributes: { synthetic: "true" },
  },
];

for (const event of [...events, { ...events[0]!, occurredAt: new Date().toISOString() }]) {
  const response = await fetch(`http://127.0.0.1:${PORTS.broker}/api/events/errors`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${internalToken}` },
    body: JSON.stringify(event),
  });
  if (!response.ok) throw new Error(`Seed failed with ${response.status}: ${await response.text()}`);
}

console.log(`Seeded ${events.length} incidents and one deduplicated occurrence.`);
