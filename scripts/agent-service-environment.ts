export type ManagedAgentType = "monitor" | "developer";

const commonEnvironmentNames = [
  "FAULTLINE_AGENT_TYPE",
  "FAULTLINE_AGENT_TRANSPORT",
  "FAULTLINE_BROKER_URL",
  "FAULTLINE_RELEASE_ENDPOINT",
  "FAULTLINE_UPDATE_PUBLIC_KEY_FILE",
  "FAULTLINE_AGENT_INSTALL_ROOT",
  "FAULTLINE_AGENT_IDENTITY_FILE",
  "FAULTLINE_PROJECT_ROOT",
  "FAULTLINE_WINDOWS_DPAPI_SCOPE",
] as const;

const developerEnvironmentNames = [
  "CODEX_HOME", "GH_CONFIG_DIR", "PATH",
  "T3_SERVER_URL", "T3_URL", "T3_ACCESS_TOKEN_FILE",
  "T3_PROJECT_ID",
  "T3_RAW_SESSION_RETENTION_DAYS", "T3_SESSION_ROLLUP_RETENTION_DAYS",
] as const;

export function managedAgentEnvironment(
  agentType: ManagedAgentType,
  environment: NodeJS.ProcessEnv,
): Array<[string, string]> {
  const names = [
    ...commonEnvironmentNames,
    ...(agentType === "monitor" ? ["FAULTLINE_AZURE_CREDENTIALS_FILE"] : []),
    ...(agentType === "developer" ? developerEnvironmentNames : []),
  ];
  return names.flatMap((name) => environment[name]
    ? [[name, environment[name]!] as [string, string]]
    : []);
}

export function environmentLinesForAgent(
  agentType: ManagedAgentType,
  environment: NodeJS.ProcessEnv,
  format: "xml" | "env" | "plist",
): string {
  return managedAgentEnvironment(agentType, environment).map(([name, value]) => {
    if (format === "xml") return `  <env name="${name}" value="${xmlEscape(value)}"/>`;
    if (format === "plist") return `<key>${name}</key><string>${xmlEscape(value)}</string>`;
    return `${name}="${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\$/g, "\\$")}"`;
  }).join(format === "plist" ? "" : "\n");
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
