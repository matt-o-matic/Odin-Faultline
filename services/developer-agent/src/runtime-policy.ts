export interface DeveloperRuntimeEnvironment {
  NODE_ENV?: string;
  FAULTLINE_SETUP_ONLY?: string;
  FAULTLINE_COMPATIBILITY_MODE?: string;
  FAULTLINE_AGENT_TRANSPORT?: string;
  FAULTLINE_ENROLLMENT_TOKEN?: string;
}

export interface DeveloperRuntimePolicy {
  setupOnly: boolean;
  production: boolean;
  compatibilityMode: boolean;
  fabricRequired: boolean;
  legacyBrokerAllowed: boolean;
  legacyEnrollmentAllowed: boolean;
}

export function resolveDeveloperRuntimePolicy(
  environment: DeveloperRuntimeEnvironment,
  identityExists: boolean,
): DeveloperRuntimePolicy {
  const setupOnly = environment.FAULTLINE_SETUP_ONLY === "true";
  const production = environment.NODE_ENV === "production";
  const compatibilityRequested =
    environment.FAULTLINE_COMPATIBILITY_MODE === "true";
  if (production && compatibilityRequested) {
    throw new Error(
      "FAULTLINE_COMPATIBILITY_MODE cannot be enabled in production.",
    );
  }
  const compatibilityMode = !production && compatibilityRequested;
  const legacyEnrollmentRequested =
    Boolean(environment.FAULTLINE_ENROLLMENT_TOKEN?.trim());
  if (legacyEnrollmentRequested && !compatibilityMode) {
    throw new Error(
      "Legacy enrollment tokens require explicit non-production compatibility mode.",
    );
  }
  const fabricExplicitlyRequested =
    environment.FAULTLINE_AGENT_TRANSPORT === "fabric"
    || identityExists
    || legacyEnrollmentRequested;
  const fabricRequired =
    !setupOnly && (!compatibilityMode || fabricExplicitlyRequested);
  const legacyBrokerAllowed =
    !setupOnly && compatibilityMode && !fabricRequired;

  return {
    setupOnly,
    production,
    compatibilityMode,
    fabricRequired,
    legacyBrokerAllowed,
    legacyEnrollmentAllowed: compatibilityMode,
  };
}
