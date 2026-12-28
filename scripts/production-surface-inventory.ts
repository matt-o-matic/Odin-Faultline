export type ProductionSurfaceClassification =
  | "production-real"
  | "non-production-only"
  | "unsupported";

export interface ProductionSurface {
  id: string;
  area: string;
  classification: ProductionSurfaceClassification;
  productionReachable: boolean;
  owner: string;
  evidence: string;
}

export const productionSurfaceInventory: readonly ProductionSurface[] = [
  {
    id: "broker-postgresql-state",
    area: "Broker system of record and durable queue",
    classification: "production-real",
    productionReachable: true,
    owner: "DB-001",
    evidence: "Production startup requires PostgresStateBackend; forced-RLS and restart suites cover it.",
  },
  {
    id: "compatibility-file-state",
    area: "JSON/file broker state and file backup/restore",
    classification: "non-production-only",
    productionReachable: false,
    owner: "OPS-REALNESS-001",
    evidence: "Production rejects missing PostgreSQL and any FAULTLINE_DATA_FILE selection.",
  },
  {
    id: "oidc-portal-identity",
    area: "Portal and client identity",
    classification: "production-real",
    productionReachable: true,
    owner: "OIDC-PRODUCTION-GATE-001",
    evidence: "Production requires same-origin HTTPS OIDC and durable opaque sessions.",
  },
  {
    id: "mcp-oauth-server",
    area: "MCP server and its OAuth authorization server for assistants",
    classification: "production-real",
    productionReachable: true,
    owner: "MCP-001",
    evidence: "Broker-issued scope-limited tokens over Keycloak sign-in; grants persist hashed in PostgreSQL and tools call allowlisted /api routes as the member.",
  },
  {
    id: "local-password-identity",
    area: "Local password compatibility identity",
    classification: "non-production-only",
    productionReachable: false,
    owner: "OIDC-PRODUCTION-GATE-001",
    evidence: "Broker construction omits PortalAuth and its setup/login routes in production.",
  },
  {
    id: "transactional-device-enrollment",
    area: "Device pairing and endpoint enrollment",
    classification: "production-real",
    productionReachable: true,
    owner: "BROKER-DEVICE-API-001",
    evidence: "The /api/v1 pairing transaction and Device-key proof are the production enrollment path.",
  },
  {
    id: "legacy-one-step-enrollment",
    area: "One-step Agent token enrollment",
    classification: "non-production-only",
    productionReachable: false,
    owner: "OPS-COMPAT-001",
    evidence: "Routes and one-step installer require explicit non-production compatibility mode.",
  },
  {
    id: "agent-fabric-control",
    area: "Broker-to-agent transport and configuration",
    classification: "production-real",
    productionReachable: true,
    owner: "BROKER-TRANSPORT-001",
    evidence: "Authenticated Device endpoints use event-driven WebSocket push, durable local command queues, and broker desired state.",
  },
  {
    id: "loopback-agent-control",
    area: "Internal-token loopback Agent APIs",
    classification: "non-production-only",
    productionReachable: false,
    owner: "OPS-REALNESS-001",
    evidence: "Developer and Intake register loopback control routes only in explicit compatibility mode.",
  },
  {
    id: "first-release-source-adapters",
    area: "PM2, flat-file, and Azure Application Insights sources",
    classification: "production-real",
    productionReachable: true,
    owner: "SOURCE-PM2-001/SOURCE-FILE-001/SOURCE-APPINSIGHTS-001",
    evidence: "Adapters report bounded real collection outcomes and never manufacture success.",
  },
  {
    id: "deferred-native-sources",
    area: "systemd, Windows Event Log, macOS unified log, and container sources",
    classification: "unsupported",
    productionReachable: false,
    owner: "post-v1 adapter backlog",
    evidence: "The Hub reports these adapters as deferred and cannot publish them into desired state.",
  },
  {
    id: "provider-and-engine-adapters",
    area: "GitHub/Jira writes and Codex execution",
    classification: "production-real",
    productionReachable: true,
    owner: "PROVIDER-GITHUB-001/PROVIDER-JIRA-001/ENGINE-CODEX-001",
    evidence: "Adapters surface unavailable/failure states; provider dry-run is an intentional safety mode.",
  },
  {
    id: "artifact-storage",
    area: "Investigation and verification artifacts",
    classification: "production-real",
    productionReachable: true,
    owner: "DB-002",
    evidence: "Bounded local or S3 storage performs real writes, hashes content, and uses durable deletion jobs.",
  },
  {
    id: "signed-device-releases",
    area: "Device release publication and update",
    classification: "production-real",
    productionReachable: true,
    owner: "AGENT-UPDATE-001/WP9",
    evidence: "Only catalog-validated immutable Device artifacts are served; agents verify pinned signatures locally.",
  },
  {
    id: "legacy-agent-releases",
    area: "Per-Agent compatibility release downloads",
    classification: "non-production-only",
    productionReachable: false,
    owner: "OPS-COMPAT-001",
    evidence: "Legacy release routes return 404 unless non-production compatibility mode is active.",
  },
  {
    id: "demo-seed",
    area: "Synthetic incident seeding",
    classification: "non-production-only",
    productionReachable: false,
    owner: "OPS-REALNESS-001",
    evidence: "The seed command exits before reading credentials when NODE_ENV is production.",
  },
  {
    id: "operator-validation-event",
    area: "Tenant-admin synthetic validation event",
    classification: "production-real",
    productionReachable: true,
    owner: "HUB-OPERATIONS-INCIDENTS-001",
    evidence: "The authenticated operation writes a real, explicitly synthetic event through the normal incident pipeline and returns its real incident id.",
  },
  {
    id: "test-harnesses",
    area: "Mocks, simulations, and synthetic providers used by verification",
    classification: "non-production-only",
    productionReachable: false,
    owner: "repository verification",
    evidence: "Test providers and harnesses are absent from workspace production entrypoints and release manifests.",
  },
  {
    id: "mobile-push",
    area: "Native mobile push hints",
    classification: "production-real",
    productionReachable: true,
    owner: "MOBILE-FOUNDATION-001",
    evidence: "Expo responses are checked; unavailable/invalid delivery is reported rather than treated as success.",
  },
  {
    id: "smtp-email",
    area: "Hosted Hub email delivery",
    classification: "unsupported",
    productionReachable: false,
    owner: "DEPLOY-IDENTITY-MAIL-001",
    evidence: "No fake mailer exists. SMTP remains unavailable until the live deployment task adds and proves Odin delivery.",
  },
  {
    id: "strict-tls",
    area: "Hub, OIDC, provider, and agent TLS",
    classification: "production-real",
    productionReachable: true,
    owner: "OPS-REALNESS-001",
    evidence: "Production requires HTTPS and rejects disabled certificate validation or permissive product toggles.",
  },
] as const;

export function validateProductionSurfaceInventory(): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const surface of productionSurfaceInventory) {
    if (ids.has(surface.id)) errors.push(`Duplicate surface id: ${surface.id}`);
    ids.add(surface.id);
    if (!surface.owner.trim()) errors.push(`${surface.id} has no owner.`);
    if (!surface.evidence.trim()) errors.push(`${surface.id} has no evidence.`);
    if (
      surface.classification !== "production-real"
      && surface.productionReachable
    ) {
      errors.push(
        `${surface.id} is ${surface.classification} but production-reachable.`,
      );
    }
  }
  for (const required of [
    "broker-postgresql-state",
    "compatibility-file-state",
    "oidc-portal-identity",
    "local-password-identity",
    "legacy-one-step-enrollment",
    "loopback-agent-control",
    "demo-seed",
    "test-harnesses",
    "smtp-email",
    "strict-tls",
  ]) {
    if (!ids.has(required)) errors.push(`Missing required surface: ${required}`);
  }
  return errors;
}
