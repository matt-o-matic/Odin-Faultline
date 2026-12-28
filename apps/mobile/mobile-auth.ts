export interface MobileAuthConfig {
  issuer: string;
  clientId: string;
  scopes: string[];
  audience: string;
}

export interface MobileTokenResponse {
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  tokenType?: string;
  scope?: string;
  issuedAt?: number;
  expiresIn?: number;
}

export interface StoredMobileToken {
  schemaVersion: 1;
  issuer: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  tokenType: "bearer";
  scope?: string;
  issuedAt: number;
  expiresAt: number;
}

export interface SecureKeyValueStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

export interface MobileAuthorizationCallback {
  type: "success" | "error" | "cancel" | "dismiss" | "locked";
  code?: string;
  state?: string;
}

export interface MobileAuthorizationContext {
  state: string;
  codeVerifier: string;
  redirectUri: string;
}

export interface MobileCodeExchangeInput {
  clientId: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

export interface MobileRefreshInput {
  clientId: string;
  refreshToken: string;
}

export class MobileCredentialStore {
  constructor(
    private readonly secureStore: SecureKeyValueStore,
    private readonly key: string,
  ) {}

  async load(): Promise<StoredMobileToken | undefined> {
    const serialized = await this.secureStore.getItemAsync(this.key);
    if (!serialized) return undefined;
    const parsed = parseStoredMobileToken(serialized);
    if (parsed) return parsed;
    await this.secureStore.deleteItemAsync(this.key);
    return undefined;
  }

  async save(token: StoredMobileToken): Promise<void> {
    const validated = validateStoredMobileToken(token);
    if (!validated) {
      throw new Error("Mobile identity response is not safe to store.");
    }
    await this.secureStore.setItemAsync(
      this.key,
      JSON.stringify(validated),
    );
  }

  async clear(): Promise<void> {
    await this.secureStore.deleteItemAsync(this.key);
  }
}

export function parseMobileAuthConfig(
  value: unknown,
): MobileAuthConfig {
  if (!isRecord(value)) {
    throw new Error("Broker mobile identity configuration is invalid.");
  }
  const issuer = secureOrigin(value.issuer, "OIDC issuer");
  const clientId = boundedText(value.clientId, 512);
  const audience = boundedText(value.audience, 512);
  const parsedScopes = Array.isArray(value.scopes)
    ? value.scopes.map((scope) => boundedText(scope, 160))
    : [];
  const scopes = [...new Set(parsedScopes)];
  if (!clientId
    || !audience
    || !scopes.includes("openid")
    || scopes.some((scope) => !scope)) {
    throw new Error("Broker mobile identity configuration is invalid.");
  }
  return { issuer, clientId, audience, scopes };
}

export function mobileTokenFromResponse(
  response: MobileTokenResponse,
  config: MobileAuthConfig,
  previous?: StoredMobileToken,
  nowMilliseconds = Date.now(),
): StoredMobileToken {
  const accessToken = bearerValue(response.accessToken);
  const tokenType = response.tokenType?.toLowerCase() ?? "bearer";
  if (!accessToken || tokenType !== "bearer") {
    throw new Error(
      "The identity provider returned no supported access token.",
    );
  }
  const issuedAt = response.issuedAt;
  const expiresIn = response.expiresIn;
  if (!Number.isSafeInteger(issuedAt)
    || issuedAt! < 1
    || issuedAt! * 1_000 > nowMilliseconds + 5 * 60_000
    || !Number.isSafeInteger(expiresIn)
    || expiresIn! < 1
    || expiresIn! > 30 * 24 * 60 * 60) {
    throw new Error(
      "The identity provider returned no trustworthy token lifetime.",
    );
  }
  const expiresAt = (issuedAt! + expiresIn!) * 1_000;
  if (expiresAt <= nowMilliseconds) {
    throw new Error("The identity provider returned an expired token.");
  }
  const sameIdentity = previous
    && previous.issuer === config.issuer
    && previous.clientId === config.clientId;
  const refreshToken = optionalBearerValue(response.refreshToken)
    ?? (sameIdentity ? previous.refreshToken : undefined);
  const idToken = optionalBearerValue(response.idToken)
    ?? (sameIdentity ? previous.idToken : undefined);
  const scope = optionalText(response.scope, 4_096)
    ?? (sameIdentity ? previous.scope : undefined);
  return {
    schemaVersion: 1,
    issuer: config.issuer,
    clientId: config.clientId,
    accessToken,
    refreshToken,
    idToken,
    tokenType: "bearer",
    scope,
    issuedAt: issuedAt! * 1_000,
    expiresAt,
  };
}

export async function completeMobileAuthorization(
  callback: MobileAuthorizationCallback,
  context: MobileAuthorizationContext,
  config: MobileAuthConfig,
  exchange: (
    input: MobileCodeExchangeInput,
  ) => Promise<MobileTokenResponse>,
  nowMilliseconds = Date.now(),
): Promise<StoredMobileToken | undefined> {
  if (callback.type === "cancel"
    || callback.type === "dismiss"
    || callback.type === "locked") {
    return undefined;
  }
  if (callback.type !== "success") {
    throw new Error("The identity provider did not complete sign-in.");
  }
  const state = authorizationValue(callback.state, 2_048);
  const expectedState = authorizationValue(context.state, 2_048);
  const code = authorizationValue(callback.code, 8_192);
  const codeVerifier = authorizationValue(
    context.codeVerifier,
    512,
  );
  const redirectUri = boundedText(context.redirectUri, 2_048);
  if (!state
    || !expectedState
    || state !== expectedState
    || !code
    || !codeVerifier
    || !redirectUri) {
    throw new Error("The identity provider returned an invalid callback.");
  }
  const response = await exchange({
    clientId: config.clientId,
    code,
    codeVerifier,
    redirectUri,
  });
  return mobileTokenFromResponse(
    response,
    config,
    undefined,
    nowMilliseconds,
  );
}

export async function refreshMobileAuthorization(
  current: StoredMobileToken,
  config: MobileAuthConfig,
  refresh: (
    input: MobileRefreshInput,
  ) => Promise<MobileTokenResponse>,
  nowMilliseconds = Date.now(),
): Promise<StoredMobileToken> {
  if (current.issuer !== config.issuer
    || current.clientId !== config.clientId) {
    throw new Error("The broker mobile identity configuration changed.");
  }
  if (!current.refreshToken) {
    throw new Error("The mobile session cannot be refreshed.");
  }
  const response = await refresh({
    clientId: config.clientId,
    refreshToken: current.refreshToken,
  });
  return mobileTokenFromResponse(
    response,
    config,
    current,
    nowMilliseconds,
  );
}

export function parseStoredMobileToken(
  value: string,
): StoredMobileToken | undefined {
  try {
    return validateStoredMobileToken(JSON.parse(value));
  } catch {
    return undefined;
  }
}

export function validateStoredMobileToken(
  value: unknown,
): StoredMobileToken | undefined {
  if (!isRecord(value)
    || value.schemaVersion !== 1
    || value.tokenType !== "bearer") {
    return undefined;
  }
  try {
    const issuer = secureOrigin(value.issuer, "OIDC issuer");
    const clientId = boundedText(value.clientId, 512);
    const accessToken = bearerValue(value.accessToken);
    const refreshToken = optionalBearerValue(value.refreshToken);
    const idToken = optionalBearerValue(value.idToken);
    const scope = optionalText(value.scope, 4_096);
    if (!clientId
      || !accessToken
      || !Number.isSafeInteger(value.issuedAt)
      || !Number.isSafeInteger(value.expiresAt)
      || (value.issuedAt as number) < 1
      || (value.expiresAt as number) <= (value.issuedAt as number)
      || (value.expiresAt as number) - (value.issuedAt as number)
        > 30 * 24 * 60 * 60_000) {
      return undefined;
    }
    return {
      schemaVersion: 1,
      issuer,
      clientId,
      accessToken,
      refreshToken,
      idToken,
      tokenType: "bearer",
      scope,
      issuedAt: value.issuedAt as number,
      expiresAt: value.expiresAt as number,
    };
  } catch {
    return undefined;
  }
}

export function mobileTokenNeedsRefresh(
  token: StoredMobileToken,
  nowMilliseconds = Date.now(),
  marginMilliseconds = 60_000,
): boolean {
  return token.expiresAt - nowMilliseconds <= marginMilliseconds;
}

export function normalizeBrokerUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.username
    || url.password
    || url.search
    || url.hash
    || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("Enter the broker origin without credentials or a path.");
  }
  if (url.protocol !== "https:"
    && !(url.protocol === "http:"
      && ["127.0.0.1", "localhost"].includes(url.hostname))) {
    throw new Error("Use HTTPS for a remote broker.");
  }
  return url.origin;
}

function secureOrigin(value: unknown, label: string): string {
  const text = boundedText(value, 2_048);
  if (!text) throw new Error(`${label} is missing.`);
  const url = new URL(text);
  if (url.username
    || url.password
    || url.search
    || url.hash
    || (url.protocol !== "https:"
      && !(url.protocol === "http:"
        && ["127.0.0.1", "localhost"].includes(url.hostname)))) {
    throw new Error(`${label} must be a secure origin.`);
  }
  return url.href.replace(/\/$/, "");
}

function bearerValue(value: unknown): string | undefined {
  if (typeof value !== "string"
    || value.length < 1
    || value.length > 131_072
    || /\s|[\u0000-\u001f\u007f]/.test(value)) {
    return undefined;
  }
  return value;
}

function authorizationValue(
  value: unknown,
  maximum: number,
): string | undefined {
  return typeof value === "string"
      && value.length > 0
      && value.length <= maximum
      && !/\s|[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

function optionalBearerValue(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const parsed = bearerValue(value);
  if (!parsed) {
    throw new Error("The identity provider returned malformed credentials.");
  }
  return parsed;
}

function boundedText(value: unknown, maximum: number): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text.length > 0
      && text.length <= maximum
      && !/[\u0000-\u001f\u007f]/.test(text)
    ? text
    : "";
}

function optionalText(
  value: unknown,
  maximum: number,
): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const parsed = boundedText(value, maximum);
  if (!parsed) {
    throw new Error("The identity provider returned malformed metadata.");
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value)
    && typeof value === "object"
    && !Array.isArray(value);
}
