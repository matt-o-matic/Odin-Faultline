export interface ProductionReadinessFinding {
  id: string;
  message: string;
}

type Environment = Record<string, string | undefined>;

export function productionReadinessFindings(
  environment: Environment,
): ProductionReadinessFinding[] {
  const findings: ProductionReadinessFinding[] = [];
  const add = (id: string, message: string) => {
    findings.push({ id, message });
  };

  if (environment.NODE_ENV !== "production") {
    add("runtime.mode", "NODE_ENV must be production.");
  }
  const databaseUrl = present(environment.DATABASE_URL);
  const databaseFile = present(environment.DATABASE_URL_FILE);
  if (!databaseUrl && !databaseFile) {
    add(
      "persistence.postgresql",
      "DATABASE_URL or DATABASE_URL_FILE is required.",
    );
  } else if (databaseUrl && databaseFile) {
    add(
      "persistence.ambiguous",
      "Configure only one of DATABASE_URL or DATABASE_URL_FILE.",
    );
  }
  if (present(environment.FAULTLINE_DATA_FILE)) {
    add(
      "persistence.compatibility-file",
      "FAULTLINE_DATA_FILE is compatibility-only and cannot be selected by a production deployment.",
    );
  }
  if (truthy(environment.FAULTLINE_COMPATIBILITY_MODE)) {
    add(
      "compatibility.enabled",
      "FAULTLINE_COMPATIBILITY_MODE cannot be enabled in production.",
    );
  }

  const publicUrl = httpsUrl(
    environment.FAULTLINE_PUBLIC_URL,
    "identity.public-url",
    "FAULTLINE_PUBLIC_URL",
    findings,
  );
  httpsUrl(
    environment.FAULTLINE_OIDC_ISSUER,
    "identity.issuer",
    "FAULTLINE_OIDC_ISSUER",
    findings,
  );
  const redirect = httpsUrl(
    environment.FAULTLINE_OIDC_REDIRECT_URI,
    "identity.redirect",
    "FAULTLINE_OIDC_REDIRECT_URI",
    findings,
  );
  requireSetting(
    environment,
    "FAULTLINE_OIDC_CLIENT_ID",
    "identity.client",
    findings,
  );
  requireSecret(
    environment,
    "FAULTLINE_SESSION_SECRET",
    "identity.session-secret",
    findings,
    32,
  );
  requireSecret(
    environment,
    "FAULTLINE_PAIRING_DISPLAY_SECRET",
    "enrollment.display-secret",
    findings,
  );
  if (publicUrl && (
    publicUrl.pathname !== "/"
    || publicUrl.search
    || publicUrl.hash
  )) {
    add(
      "identity.public-origin",
      "FAULTLINE_PUBLIC_URL must be an HTTPS origin without a path, query, or fragment.",
    );
  }
  if (publicUrl && redirect && (
    redirect.origin !== publicUrl.origin
    || redirect.pathname !== "/api/auth/oidc/callback"
    || redirect.search
    || redirect.hash
  )) {
    add(
      "identity.same-origin",
      "FAULTLINE_OIDC_REDIRECT_URI must use the public origin and /api/auth/oidc/callback.",
    );
  }

  if (environment.NODE_TLS_REJECT_UNAUTHORIZED?.trim() === "0") {
    add(
      "tls.validation-disabled",
      "NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden.",
    );
  }
  if (present(environment.FAULTLINE_RELEASE_SIGNING_PRIVATE_KEY)) {
    add(
      "release.signing-key-on-broker",
      "FAULTLINE_RELEASE_SIGNING_PRIVATE_KEY cannot be present in the broker runtime.",
    );
  }
  const pushEndpoint = environment.FAULTLINE_EXPO_PUSH_ENDPOINT?.trim();
  if (pushEndpoint && !validHttpsUrl(pushEndpoint)) {
    add(
      "notifications.insecure-provider",
      "FAULTLINE_EXPO_PUSH_ENDPOINT must use HTTPS.",
    );
  }
  const publicProtocol = environment.FAULTLINE_PUBLIC_PROTOCOL?.trim();
  if (publicProtocol && publicProtocol !== "https") {
    add(
      "tls.public-protocol",
      "FAULTLINE_PUBLIC_PROTOCOL must be https in production.",
    );
  }
  for (const [name, value] of Object.entries(environment)) {
    if (
      name.startsWith("FAULTLINE_")
      && /(INSECURE|SKIP.*TLS|ALLOW.*UNSIGNED|FAKE|MOCK|SIMULAT|DEMO|SEED)/.test(name)
      && truthy(value)
    ) {
      add(
        `unsafe-toggle.${name.toLowerCase()}`,
        `${name} is an unsafe production toggle.`,
      );
    }
  }
  return uniqueFindings(findings);
}

export function assertProductionReadinessEnvironment(
  environment: Environment,
): void {
  const findings = productionReadinessFindings(environment);
  if (!findings.length) return;
  throw new Error(
    `Production readiness failed: ${findings
      .map((finding) => `${finding.id}: ${finding.message}`)
      .join(" ")}`,
  );
}

function requireSetting(
  environment: Environment,
  name: string,
  id: string,
  findings: ProductionReadinessFinding[],
): void {
  if (!present(environment[name])) {
    findings.push({ id, message: `${name} is required.` });
  }
}

function requireSecret(
  environment: Environment,
  name: string,
  id: string,
  findings: ProductionReadinessFinding[],
  minimumLength = 1,
): void {
  const direct = environment[name]?.trim();
  const file = environment[`${name}_FILE`]?.trim();
  if (!direct && !file) {
    findings.push({ id, message: `${name} or ${name}_FILE is required.` });
  } else if (direct && direct.length < minimumLength) {
    findings.push({
      id,
      message: `${name} must contain at least ${minimumLength} characters.`,
    });
  }
}

function httpsUrl(
  value: string | undefined,
  id: string,
  name: string,
  findings: ProductionReadinessFinding[],
): URL | undefined {
  if (!present(value)) {
    findings.push({ id, message: `${name} is required.` });
    return undefined;
  }
  try {
    const parsed = new URL(value!.trim());
    if (
      parsed.protocol !== "https:"
      || parsed.username
      || parsed.password
    ) {
      throw new Error("unsafe URL");
    }
    return parsed;
  } catch {
    findings.push({
      id,
      message: `${name} must be an HTTPS URL without credentials.`,
    });
    return undefined;
  }
}

function validHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:"
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
}

function present(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(
    value?.trim().toLowerCase() ?? "",
  );
}

function uniqueFindings(
  findings: ProductionReadinessFinding[],
): ProductionReadinessFinding[] {
  const seen = new Set<string>();
  return findings.filter((finding) => {
    if (seen.has(finding.id)) return false;
    seen.add(finding.id);
    return true;
  });
}
