import { MCP_SCOPE_DESCRIPTIONS, type McpScope } from "./scopes.js";

/**
 * Server-rendered authorization pages. They load nothing remote and cannot
 * be framed, and every value is escaped because client metadata is
 * attacker-controlled.
 */
export const CONSENT_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  // same-origin keeps the consent form POST's Origin header; no-referrer makes browsers send "null".
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
} as const;

export interface ConsentClient {
  clientName?: string;
  clientHost: string;
  redirectHost: string;
}

/**
 * Shown when the request arrives without the session cookie, typically the
 * cross-site redirect from the client. Continuing is a same-site navigation,
 * so the SameSite=Strict session is then available.
 */
export function renderContinuePage(input: {
  client: ConsentClient;
  requestToken: string;
  signInAvailable: boolean;
}): string {
  return page("Connect to Faultline", `
    <p class="lead"><strong>${escape(clientLabel(input.client))}</strong> wants to connect to Faultline.</p>
    <p>Continue to review exactly what it can do before anything is granted.</p>
    <form method="get" action="/oauth/consent">
      <input type="hidden" name="request" value="${escape(input.requestToken)}">
      <input type="hidden" name="step" value="review">
      <button class="primary" type="submit">Continue</button>
    </form>
    ${input.signInAvailable ? "" : "<p class=\"note\">Sign in to the Faultline console in this browser first, then continue.</p>"}
  `);
}

export function renderConsentPage(input: {
  client: ConsentClient;
  requestToken: string;
  scopes: readonly McpScope[];
  member: { displayName: string; organizationId: string; roles: readonly string[] };
}): string {
  const scopes = input.scopes.map((scope) => `
      <li><code>${escape(scope)}</code><span>${escape(MCP_SCOPE_DESCRIPTIONS[scope])}</span></li>`).join("");
  return page("Allow access to Faultline?", `
    <p class="lead"><strong>${escape(clientLabel(input.client))}</strong> is asking to act in Faultline as you.</p>
    <dl>
      <div><dt>Client</dt><dd>${escape(input.client.clientHost)}</dd></div>
      <div><dt>Returns to</dt><dd>${escape(input.client.redirectHost)}</dd></div>
      <div><dt>Signed in as</dt><dd>${escape(input.member.displayName)} · ${escape(input.member.organizationId)}</dd></div>
      <div><dt>Your roles</dt><dd>${escape(input.member.roles.join(", ") || "none")}</dd></div>
    </dl>
    <h2>Requested access</h2>
    <ul class="scopes">${scopes}
    </ul>
    <p class="note">Access never exceeds your current Faultline role, lasts at most 30 days, and ends if your membership is disabled or your roles change. Revoke it any time under Settings › Connected apps.</p>
    <form method="post" action="/oauth/consent" class="actions">
      <input type="hidden" name="request" value="${escape(input.requestToken)}">
      <button class="secondary" type="submit" name="decision" value="deny">Deny</button>
      <button class="primary" type="submit" name="decision" value="approve">Allow</button>
    </form>
  `);
}

export function renderErrorPage(message: string): string {
  return page("Authorization failed", `
    <p class="lead">${escape(message)}</p>
    <p>Return to the app and start connecting again.</p>
  `);
}

function clientLabel(client: ConsentClient): string {
  return client.clientName ? `${client.clientName} (${client.clientHost})` : client.clientHost;
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escape(title)} · Faultline</title>
<style>
  :root { color-scheme: light dark; --bg: #f5f6f8; --panel: #fff; --text: #172033; --muted: #5b6577; --line: #d9dee7; --accent: #2f5bd3; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0f141c; --panel: #171e2a; --text: #e6ebf3; --muted: #9aa5b8; --line: #2a3446; --accent: #6d93ff; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 24px 16px; }
  main { width: 100%; max-width: 520px; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 28px; }
  .brand { font-weight: 700; letter-spacing: .02em; color: var(--muted); font-size: 13px; text-transform: uppercase; margin: 0 0 12px; }
  h1 { font-size: 22px; margin: 0 0 12px; }
  h2 { font-size: 15px; margin: 20px 0 8px; }
  .lead { font-size: 16px; margin: 0 0 12px; overflow-wrap: anywhere; }
  dl { margin: 16px 0; display: grid; gap: 8px; }
  dl div { display: grid; grid-template-columns: 120px 1fr; gap: 8px; }
  dt { color: var(--muted); }
  dd { margin: 0; overflow-wrap: anywhere; font-weight: 600; }
  .scopes { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
  .scopes li { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; display: grid; gap: 4px; }
  code { font-weight: 600; }
  .note { color: var(--muted); font-size: 13px; }
  .actions { display: flex; gap: 12px; justify-content: flex-end; margin-top: 20px; flex-wrap: wrap; }
  button { font: inherit; font-weight: 600; border-radius: 8px; padding: 10px 18px; cursor: pointer; border: 1px solid var(--line); min-height: 44px; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.secondary { background: transparent; color: var(--text); }
  button:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
  @media (max-width: 480px) { main { padding: 20px; } dl div { grid-template-columns: 1fr; gap: 0; } .actions button { flex: 1; } }
</style>
</head>
<body>
<main>
  <p class="brand">Faultline</p>
  <h1>${escape(title)}</h1>
  ${body}
</main>
</body>
</html>`;
}

function escape(value: string): string {
  return value.replace(/[&<>"'`]/g, (character) => `&#${character.charCodeAt(0)};`);
}
