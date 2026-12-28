export function compatibilityModeEnabled(
  setting: string | undefined,
  hasDatabase: boolean,
  nodeEnvironment: string | undefined,
): boolean {
  const normalized = setting?.trim().toLowerCase();
  if (nodeEnvironment === "production" && normalized === "true") {
    throw new Error(
      "FAULTLINE_COMPATIBILITY_MODE cannot be enabled in production.",
    );
  }
  if (nodeEnvironment === "production") return false;
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return !hasDatabase;
}

export function assertDurablePersistenceConfigured(
  nodeEnvironment: string | undefined,
  hasDatabase: boolean,
): void {
  if (nodeEnvironment === "production" && !hasDatabase) {
    throw new Error("DATABASE_URL or DATABASE_URL_FILE is required in production; the file state backend is compatibility-only.");
  }
}

export interface ProductionIdentityConfiguration {
  nodeEnvironment: string | undefined;
  compatibilityMode: boolean;
  hasDatabase: boolean;
  oidcIssuer: string | undefined;
  oidcClientId: string | undefined;
  oidcRedirectUri: string | undefined;
  sessionSecret: string | undefined;
  publicUrl: string | undefined;
}

export function assertProductionIdentityConfigured(
  configuration: ProductionIdentityConfiguration,
): void {
  if (configuration.nodeEnvironment !== "production") return;
  if (configuration.compatibilityMode) {
    throw new Error(
      "FAULTLINE_COMPATIBILITY_MODE cannot be enabled in production.",
    );
  }
  if (!configuration.hasDatabase) {
    throw new Error(
      "Production OIDC sessions require durable PostgreSQL state.",
    );
  }
  const issuer = requiredSetting(
    configuration.oidcIssuer,
    "FAULTLINE_OIDC_ISSUER",
  );
  requiredSetting(
    configuration.oidcClientId,
    "FAULTLINE_OIDC_CLIENT_ID",
  );
  const redirect = requiredSetting(
    configuration.oidcRedirectUri,
    "FAULTLINE_OIDC_REDIRECT_URI",
  );
  const publicUrl = requiredSetting(
    configuration.publicUrl,
    "FAULTLINE_PUBLIC_URL",
  );
  const sessionSecret = requiredSetting(
    configuration.sessionSecret,
    "FAULTLINE_SESSION_SECRET",
  );
  if (sessionSecret.length < 32) {
    throw new Error(
      "FAULTLINE_SESSION_SECRET must contain at least 32 characters.",
    );
  }
  productionHttpsUrl(
    issuer,
    "FAULTLINE_OIDC_ISSUER",
  );
  const redirectUrl = productionHttpsUrl(
    redirect,
    "FAULTLINE_OIDC_REDIRECT_URI",
  );
  const publicUrlValue = productionHttpsUrl(
    publicUrl,
    "FAULTLINE_PUBLIC_URL",
  );
  if (publicUrlValue.pathname !== "/"
    || publicUrlValue.search
    || publicUrlValue.hash) {
    throw new Error(
      "FAULTLINE_PUBLIC_URL must be an HTTPS origin without a path, query, or fragment.",
    );
  }
  if (redirectUrl.origin !== publicUrlValue.origin
    || redirectUrl.pathname !== "/api/auth/oidc/callback"
    || redirectUrl.search
    || redirectUrl.hash) {
    throw new Error(
      "FAULTLINE_OIDC_REDIRECT_URI must be the public Faultline origin plus /api/auth/oidc/callback.",
    );
  }
}

function requiredSetting(
  value: string | undefined,
  name: string,
): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw new Error(`${name} is required in production.`);
  }
  return normalized;
}

function productionHttpsUrl(value: string, name: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTPS URL.`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${name} must use HTTPS in production.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${name} cannot contain URL credentials.`);
  }
  return parsed;
}
