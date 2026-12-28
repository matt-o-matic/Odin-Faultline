export interface IntakeRuntimeEnvironment {
  NODE_ENV?: string;
  FAULTLINE_SETUP_ONLY?: string;
  FAULTLINE_COMPATIBILITY_MODE?: string;
  FAULTLINE_AGENT_TRANSPORT?: string;
  FAULTLINE_ENROLLMENT_TOKEN?: string;
}

export interface IntakeRuntimePolicy {
  setupOnly: boolean;
  production: boolean;
  compatibilityMode: boolean;
  fabricRequired: boolean;
  legacyBrokerAllowed: boolean;
  legacyConfigurationAllowed: boolean;
  legacyEnrollmentAllowed: boolean;
}

export function resolveIntakeRuntimePolicy(
  environment: IntakeRuntimeEnvironment,
  identityExists: boolean,
): IntakeRuntimePolicy {
  const setupOnly = environment.FAULTLINE_SETUP_ONLY === "true";
  const production = environment.NODE_ENV === "production";
  if (
    production
    && environment.FAULTLINE_COMPATIBILITY_MODE === "true"
  ) {
    throw new Error(
      "FAULTLINE_COMPATIBILITY_MODE cannot be enabled in production.",
    );
  }
  const compatibilityMode =
    !production && environment.FAULTLINE_COMPATIBILITY_MODE === "true";
  const legacyEnrollmentRequested =
    Boolean(environment.FAULTLINE_ENROLLMENT_TOKEN?.trim());
  if (legacyEnrollmentRequested && !compatibilityMode) {
    throw new Error(
      "Legacy enrollment tokens require explicit non-production compatibility mode.",
    );
  }
  const fabricExplicitlyRequested =
    environment.FAULTLINE_AGENT_TRANSPORT === "fabric"
    || legacyEnrollmentRequested
    || identityExists;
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
    legacyConfigurationAllowed: legacyBrokerAllowed,
    legacyEnrollmentAllowed: compatibilityMode,
  };
}

export function intakeSourcesMayRun(input: {
  policy: IntakeRuntimePolicy;
  endpointReady: boolean;
  desiredStateApplied: boolean;
  lifecycleReady: boolean;
  acceptingNewWork: boolean;
}): boolean {
  if (
    input.policy.setupOnly
    || !input.lifecycleReady
    || !input.acceptingNewWork
  ) {
    return false;
  }
  if (input.policy.legacyConfigurationAllowed) return true;
  return input.policy.fabricRequired
    && input.endpointReady
    && input.desiredStateApplied;
}

export type MonitorRuntimeEnvironment = IntakeRuntimeEnvironment;
export type MonitorRuntimePolicy = IntakeRuntimePolicy;
export const resolveMonitorRuntimePolicy = resolveIntakeRuntimePolicy;
export const monitorSourcesMayRun = intakeSourcesMayRun;
