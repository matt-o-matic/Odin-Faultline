import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("production Hub configuration", () => {
  it("publishes only loopback application ports and keeps PostgreSQL private", async () => {
    const compose = await readFile(
      "deploy/ubuntu/compose.production.yml",
      "utf8",
    );
    expect(compose).toContain('"127.0.0.1:9680:9680"');
    expect(compose).toContain('"127.0.0.1:9681:9681"');
    expect(compose).toContain('"127.0.0.1:9682:8080"');
    expect(compose).not.toMatch(/^\s*-\s*["']?968[012]:(?:968[012]|8080)/mu);
    const postgresBlock = compose.slice(
      compose.indexOf("  postgres:"),
      compose.indexOf("\n  identity:"),
    );
    expect(postgresBlock).not.toContain("ports:");
    expect(compose).toContain("internal: true");
    expect(compose).toContain("  edge:");
    expect(compose).toContain("no-new-privileges:true");
    expect(compose).toContain(
      "postgres:17.12-bookworm@sha256:b05ed042e6779f57c6a9b67eb475035c254a7ac8b6dfb1280491aa5bd83da3b8",
    );
    expect(compose.match(/logging: (?:&bounded-logs|\*bounded-logs)/gu)).toHaveLength(4);
    expect(compose).toContain("max-size: 10m");
    expect(compose).toContain('max-file: "5"');
  });

  it("keeps steady-state healthchecks rare and free of Node start-up", async () => {
    const compose = await readFile(
      "deploy/ubuntu/compose.production.yml",
      "utf8",
    );
    const healthchecks = compose.split("\n    healthcheck:").slice(1)
      .map((block) => block.slice(0, block.indexOf("\n    ", block.indexOf("start_interval:"))));
    expect(healthchecks).toHaveLength(4);
    for (const healthcheck of healthchecks) {
      expect(healthcheck).toContain("interval: 60s");
      expect(healthcheck).toMatch(/start_interval: [12]s/u);
      expect(healthcheck).not.toMatch(/- node\b|CMD-SHELL/u);
    }
  });

  it("runs an internally persisted, loopback-only OIDC provider", async () => {
    const compose = await readFile(
      "deploy/ubuntu/compose.production.yml",
      "utf8",
    );
    expect(compose).toContain(
      "quay.io/keycloak/keycloak:26.8.4@sha256:"
      + "d6fa62cdbf02f731d58ecc23d26dc90d3696a7bd839d6452189ad19b454bb165",
    );
    expect(compose).toContain("KC_HTTP_RELATIVE_PATH: /identity");
    expect(compose).toContain("KC_HTTP_MANAGEMENT_RELATIVE_PATH: /");
    expect(compose).toContain(
      "KC_HOSTNAME: https://faultline.example.com/identity",
    );
    expect(compose).toContain("KC_PROXY_HEADERS: xforwarded");
    expect(compose).toContain("KC_HEALTH_ENABLED: \"true\"");
    expect(compose).toContain("condition: service_healthy");
    expect(compose).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
  });

  it("returns completed identity actions to the Faultline portal", async () => {
    const [renderer, reconciler, activation, installer, compose, deployer] = await Promise.all([
      readFile("deploy/ubuntu/render-runtime-config.py", "utf8"),
      readFile("deploy/ubuntu/reconcile-keycloak.py", "utf8"),
      readFile("deploy/ubuntu/configure-and-start.sh", "utf8"),
      readFile("deploy/ubuntu/install-release.sh", "utf8"),
      readFile("deploy/ubuntu/compose.production.yml", "utf8"),
      readFile("scripts/deployment/production-hub-deploy.ts", "utf8"),
    ]);
    for (const setting of [
      '"rootUrl": PUBLIC_ORIGIN',
      '"baseUrl": f"{PUBLIC_ORIGIN}/"',
      '"adminUrl": f"{PUBLIC_ORIGIN}/"',
      '"optionalClientScopes": ["offline_access"]',
      '"loginTheme": "faultline"',
      '"realmRoles": ["offline_access"]',
      'MAIL_ENV = SECRET_ROOT / "smtp.env"',
      'mail = load_dotenv(MAIL_ENV)',
    ]) {
      expect(renderer).toContain(setting);
    }
    expect(reconciler).toContain(
      'PASSWORD_PATH = Path("/etc/faultline/secrets/keycloak_bootstrap_password")',
    );
    expect(reconciler).toContain(
      'f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}/clients?{query}"',
    );
    expect(reconciler).toContain('client["baseUrl"] = f"{PUBLIC_ORIGIN}/"');
    expect(reconciler).toContain('"offline_access"');
    expect(reconciler).toContain('realm["loginTheme"] = "faultline"');
    expect(reconciler).toContain(
      'f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}/roles/offline_access"',
    );
    expect(reconciler).toContain('"/role-mappings/realm"');
    expect(reconciler).toContain('"/role-mappings/realm/composite"');
    expect(compose).toContain("/opt/keycloak/themes/faultline");
    expect(reconciler).not.toContain("print(password");
    expect(reconciler).not.toContain("print(token");
    expect(activation).toContain(
      `python3 "\${release_path}/deploy/ubuntu/reconcile-keycloak.py" \\
  --administrator-email "\${initial_admin_email}"`,
    );
    expect(activation).toContain(
      '"${release_path}/deploy/ubuntu/compose.production.yml"',
    );
    expect(activation).toContain(
      'mv -- "${CONFIG_ROOT}/compose.yml.next" "${CONFIG_ROOT}/compose.yml"',
    );
    expect(installer).toContain("deploy/ubuntu/reconcile-keycloak.py");
    expect(deployer).toContain(
      '`${profile.paths.releaseRoot}/${deployment.releaseId}`',
    );
    expect(deployer).not.toContain(
      '"/opt/faultline/bin/configure-and-start.sh"',
    );
  });

  it("requires production persistence, identity, and file-backed secrets", async () => {
    const compose = await readFile(
      "deploy/ubuntu/compose.production.yml",
      "utf8",
    );
    for (const setting of [
      "NODE_ENV: production",
      "DATABASE_URL_FILE: /run/secrets/database_url",
      "FAULTLINE_SESSION_SECRET_FILE: /run/secrets/session_secret",
      "FAULTLINE_OIDC_CLIENT_SECRET_FILE: /run/secrets/oidc_client_secret",
      "FAULTLINE_PAIRING_DISPLAY_SECRET_FILE: /run/secrets/pairing_display_secret",
      "FAULTLINE_EMAIL_CLASSIFIER_API_KEY_FILE: /run/secrets/email_classifier_api_key",
      "FAULTLINE_EMAIL_CREDENTIAL_KEY_FILE: /run/secrets/email_credential_key",
      "FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET_FILE: /run/secrets/gmail_oauth_client_secret",
      "FAULTLINE_CLAMD_SOCKET: /run/clamav/clamd.ctl",
      "FAULTLINE_ARTIFACT_DIR: /app/data/artifacts",
      "FAULTLINE_DEVICE_RELEASE_ROOT: /app/data/device-releases",
      "FAULTLINE_PUBLIC_PROTOCOL: https",
    ]) {
      expect(compose).toContain(setting);
    }
    expect(compose).not.toContain("FAULTLINE_DATA_FILE");
    expect(compose).not.toContain("FAULTLINE_COMPATIBILITY_MODE");
    expect(compose).toContain(
      "/var/lib/faultline/device-releases:/app/data/device-releases:ro",
    );
    expect(compose).toContain("/run/clamav:/run/clamav:ro");
  });

  it("routes API, releases, streaming, and portal traffic through one TLS host", async () => {
    const [http, https, activation] = await Promise.all([
      readFile("deploy/ubuntu/apache/faultline-http.conf", "utf8"),
      readFile("deploy/ubuntu/apache/faultline-ssl.conf", "utf8"),
      readFile("deploy/ubuntu/lib/apache-activation.sh", "utf8"),
    ]);
    expect(http).toContain("ServerName faultline.example.com");
    expect(http).toContain("/.well-known/acme-challenge/");
    expect(http).toContain("[R=308,L,NE]");
    expect(https).toContain("<VirtualHost *:443>");
    expect(https).toContain("ProxyPass        /identity/");
    expect(https).toContain(
      '<LocationMatch "^/identity/(admin|realms/master)(?:/|$)">',
    );
    expect(https).toContain("Require local");
    expect(https).toContain("ProxyPass        /api/");
    expect(https).toContain("upgrade=websocket");
    expect(https).toContain("ProxyPass        /releases/");
    expect(https).toContain("ProxyPass        / http://127.0.0.1:9680/");
    // MCP and its OAuth endpoints reach the broker before the portal catch-all,
    // and the in-process MCP principal header never crosses the edge.
    const portalCatchAll = https.indexOf("ProxyPass        / http://127.0.0.1:9680/");
    for (const rule of [
      'ProxyPassMatch   "^(/mcp)$" "http://127.0.0.1:9681$1"',
      "ProxyPass        /oauth/ http://127.0.0.1:9681/oauth/",
      'ProxyPassMatch   "^(/[.]well-known/oauth-(?:protected-resource(?:/mcp)?|authorization-server))$" "http://127.0.0.1:9681$1"',
    ]) {
      expect(https.indexOf(rule)).toBeGreaterThan(-1);
      expect(https.indexOf(rule)).toBeLessThan(portalCatchAll);
    }
    // A ProxyPassMatch target without the captured path makes Apache append it
    // again (/mcp/mcp), and a plain ProxyPass prefix only matches at a "/".
    for (const line of https.split("\n").filter((value) => value.trim().startsWith("ProxyPassMatch"))) {
      expect(line).toContain("$1");
    }
    expect(https).not.toMatch(/^\s*ProxyPass\s+\S*[^/\s]\s+http/m);
    expect(https).toContain("RequestHeader unset X-Faultline-Mcp-Principal early");
    expect(https).toContain('SetEnvIf Request_URI "^/oauth/" faultline_oauth');
    expect(https).toContain('Header always set Referrer-Policy "no-referrer" env=!faultline_oauth');
    expect(https).toContain('SetEnvIf Request_URI "^/mcp$" no-gzip=1');
    expect(https).toContain("AddOutputFilterByType DEFLATE application/json");
    expect(https).toContain(
      'SetEnvIf Request_URI "^/api/(v1/)?agent/(commands|socket)" no-gzip=1',
    );
    expect(activation).toContain("a2enmod deflate filter headers");
    expect(https).toContain('RequestHeader set X-Forwarded-Proto "https"');
    expect(https).toContain("Strict-Transport-Security");
    expect(https).not.toContain("options-ssl-apache.conf");
    expect(https).toContain("SSLProtocol -all +TLSv1.2 +TLSv1.3");
  });

  it("pins the production Node image for both build stages and runtimes", async () => {
    const files = await Promise.all([
      readFile("deploy/docker/Dockerfile.broker", "utf8"),
      readFile("deploy/docker/Dockerfile.portal", "utf8"),
    ]);
    const pinned = "node:22.24.0-bookworm-slim@sha256:"
      + "bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070";
    for (const file of files) {
      expect(file.match(new RegExp(pinned, "gu"))).toHaveLength(2);
      expect(file).not.toMatch(/^FROM node:22-bookworm-slim(?:\s|$)/mu);
      expect(file).toContain("npm ci --ignore-scripts");
    }
    expect(files[0]).toContain("npm prune --omit=dev --ignore-scripts");
  });

  it("uses Certbot webroot issuance without allowing Certbot to rewrite Apache", async () => {
    const certificate = await readFile(
      "deploy/ubuntu/lib/certificate-activation.sh",
      "utf8",
    );
    expect(certificate).toContain("certbot certonly");
    expect(certificate).toContain("--webroot-path");
    expect(certificate).toContain("preflight_http_challenge");
    expect(certificate).toContain("renewal-hooks/deploy");
    expect(certificate).toContain("apache2ctl configtest");
    expect(certificate).not.toMatch(/certbot\s+(?:run|install).*(?:--apache|apache:)/su);
  });

  it("verifies existing TLS without reissuing certificates during routine deploys", async () => {
    const [runner, bootstrap, certificate] = await Promise.all([
      readFile("scripts/deployment/production-hub-deploy.ts", "utf8"),
      readFile("deploy/ubuntu/bootstrap.sh", "utf8"),
      readFile("deploy/ubuntu/lib/certificate-activation.sh", "utf8"),
    ]);
    expect(runner).toContain('"--verify-tls"');
    expect(runner).not.toContain('"--activate-tls"');
    expect(runner).not.toContain('"--certbot-email"');
    expect(bootstrap).toContain('--verify-tls)');
    const verificationBlock = bootstrap.slice(
      bootstrap.indexOf('if [[ "${verify_tls}" == "true" ]]'),
      bootstrap.indexOf('[[ -f "${script_root}/compose.production.yml"'),
    );
    expect(verificationBlock).toContain("faultline_verify_certificate");
    expect(verificationBlock).toContain("exit 0");
    expect(verificationBlock).not.toContain("ensure_owned_root");
    expect(verificationBlock).not.toContain("faultline_activate_tls_site");
    expect(certificate).toContain("faultline_verify_certificate()");
    expect(certificate).toContain("systemctl is-active --quiet certbot.timer");
    expect(certificate).toContain("https://${PUBLIC_DOMAIN}/health");
  });

  it("separates private preparation from public Apache activation", async () => {
    const [bootstrap, packages] = await Promise.all([
      readFile("deploy/ubuntu/bootstrap.sh", "utf8"),
      readFile("deploy/ubuntu/lib/packages.sh", "utf8"),
    ]);
    expect(bootstrap).toContain("--prepare-private");
    const privateBlock = bootstrap.slice(
      bootstrap.indexOf('if [[ "${prepare_private}" == "true" ]]'),
      bootstrap.indexOf('if [[ "${prepare_http}" == "true"'),
    );
    expect(privateBlock).toContain("faultline_install_private_packages");
    expect(privateBlock).toContain("publish-device-release.sh");
    expect(privateBlock).not.toContain("faultline_activate_http_site");
    expect(privateBlock).not.toContain("faultline_issue_and_activate_certificate");
    expect(packages).toContain("faultline_install_private_packages()");
    expect(packages).toContain("faultline_install_public_packages()");
  });

  it("does not confuse Ubuntu's idle shutdown helper with an active upgrade", async () => {
    const preflight = await readFile(
      "deploy/ubuntu/lib/host-preflight.sh",
      "utf8",
    );
    expect(preflight).not.toContain("pgrep -x unattended-upgr");
    expect(preflight).toContain("/usr/bin/unattended-upgrade");
    expect(preflight).toContain("pgrep -x apt");
    expect(preflight).toContain("pgrep -x apt-get");
    expect(preflight).toContain("pgrep -x dpkg");
  });

  it("preserves release and image artifacts during routine activation", async () => {
    const activation = await readFile(
      "deploy/ubuntu/configure-and-start.sh",
      "utf8",
    );
    expect(activation).toContain('>"${ACTIVE_MARKER}"');
    expect(activation).not.toMatch(/\brm\s+-[a-z]*r|\bdocker\s+rmi\b|\bdocker\s+(?:image|system)\s+prune\b/u);
  });

  it("never treats a reboot marker as a deploy prerequisite or lets deploy automation reboot production", async () => {
    const paths = [
      "deploy/ubuntu/bootstrap.sh",
      "deploy/ubuntu/configure-and-start.sh",
      "deploy/ubuntu/lib/host-preflight.sh",
      "scripts/deploy-hub-production.ts",
      "scripts/deployment/private-hub-stage.ts",
      "scripts/deployment/production-hub-deploy.ts",
    ];
    const sources = await Promise.all(paths.map((path) => readFile(path, "utf8")));
    const preflight = sources[2]!;
    expect(preflight).not.toContain("/run/reboot-required");
    expect(preflight).not.toContain("/var/run/reboot-required");
    for (const source of sources) {
      expect(source).not.toMatch(/\b(?:reboot|poweroff|halt)\b/u);
      expect(source).not.toMatch(/\bshutdown\s+.*-r\b/u);
    }
  });
});
