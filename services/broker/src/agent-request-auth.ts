import {
  AGENT_TRANSPORT_VERSION,
  SUPPORTED_CONTRACT_VERSIONS,
  type AgentInventory,
} from "@faultline/contracts";
import type { AgentTokenService } from "./agent-token-service.js";
import type { BrokerStore } from "./store.js";

interface AgentRequestAuthenticationInput {
  authorization?: string;
  contractVersion?: string;
  transportVersion?: string;
  store: Pick<BrokerStore, "authenticateAgent">;
  agentTokens: Pick<AgentTokenService, "verify">;
}

export async function authenticateAgentRequest(
  input: AgentRequestAuthenticationInput,
): Promise<AgentInventory | undefined> {
  if (!input.authorization?.startsWith("Bearer ")) return undefined;
  const token = input.authorization.slice("Bearer ".length);
  const claims = input.agentTokens.verify(token);
  if (!claims) return undefined;
  const agent = await input.store.authenticateAgent(token, {
    organizationId: claims.organizationId,
    agentId: claims.sub,
  });
  if (
    !agent
    || claims.sub !== agent.id
    || claims.organizationId !== agent.organizationId
    || claims.agentType !== agent.type
  ) {
    return undefined;
  }
  const contractVersion = Number(input.contractVersion);
  const supported = SUPPORTED_CONTRACT_VERSIONS as readonly number[];
  if (
    !supported.includes(contractVersion)
    || !agent.supportedContractVersions.includes(contractVersion)
  ) {
    throw new AgentCompatibilityError(
      `Agent contract ${input.contractVersion ?? "missing"} is incompatible; broker supports ${supported.join(", ")} and this agent negotiated ${agent.negotiatedContractVersion ?? "none"}.`,
    );
  }
  if (Number(input.transportVersion) !== AGENT_TRANSPORT_VERSION) {
    throw new AgentCompatibilityError(
      `Agent transport ${input.transportVersion ?? "missing"} is incompatible; broker requires ${AGENT_TRANSPORT_VERSION}.`,
    );
  }
  return agent.negotiatedContractVersion === contractVersion
    ? agent
    : { ...agent, negotiatedContractVersion: contractVersion };
}

export class AgentCompatibilityError extends Error {
  readonly statusCode = 426;
  readonly code = "AGENT_UPGRADE_REQUIRED";

  constructor(message: string) {
    super(message);
    this.name = "AgentCompatibilityError";
  }
}
