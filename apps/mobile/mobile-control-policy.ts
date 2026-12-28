import {
  portalRolesAllow,
  type PortalPermission,
} from "@faultline/contracts";
import { BrokerRequestError } from "@faultline/broker-client";

export type MobileControlTab =
  | "Signals"
  | "Runs"
  | "Commands"
  | "Agents"
  | "Approvals"
  | "Config";

export interface MobileControlAccess {
  incidentsView: boolean;
  incidentsAcknowledge: boolean;
  investigationsView: boolean;
  investigationsManage: boolean;
  approvalsView: boolean;
  issuePublicationApprove: boolean;
  changeRequestPublicationApprove: boolean;
  agentsView: boolean;
  commandsView: boolean;
  commandsCreate: boolean;
  configurationView: boolean;
  configurationManage: boolean;
  monitorConfigurationManage: boolean;
  notificationsManage: boolean;
}

export type MobileActionFailureKind =
  | "denied"
  | "stale"
  | "unavailable"
  | "unauthorized"
  | "failed";

export interface MobileActionFailure {
  kind: MobileActionFailureKind;
  message: string;
  refreshRequired: boolean;
}

const tabPermissions: Readonly<
  Record<MobileControlTab, PortalPermission>
> = {
  Signals: "incidents:view",
  Runs: "investigations:view",
  Commands: "commands:view",
  Agents: "agents:view",
  Approvals: "approvals:view",
  Config: "configuration:view",
};

export function mobileControlAccess(
  roles: readonly string[],
): MobileControlAccess {
  const allowed = (permission: PortalPermission) =>
    portalRolesAllow(roles, [permission]);
  return {
    incidentsView: allowed("incidents:view"),
    incidentsAcknowledge: allowed("incidents:acknowledge"),
    investigationsView: allowed("investigations:view"),
    investigationsManage: allowed("investigations:manage"),
    approvalsView: allowed("approvals:view"),
    issuePublicationApprove:
      allowed("approvals:issue-publication"),
    changeRequestPublicationApprove:
      allowed("approvals:change-request-publication"),
    agentsView: allowed("agents:view"),
    commandsView: allowed("commands:view"),
    commandsCreate: allowed("commands:create"),
    configurationView: allowed("configuration:view"),
    configurationManage: allowed("configuration:manage"),
    monitorConfigurationManage:
      allowed("monitor-configuration:manage"),
    notificationsManage: allowed("notifications:manage"),
  };
}

export function visibleMobileTabs(
  roles: readonly string[],
): MobileControlTab[] {
  return (Object.entries(tabPermissions) as Array<
    [MobileControlTab, PortalPermission]
  >)
    .filter(([, permission]) =>
      portalRolesAllow(roles, [permission]))
    .map(([tab]) => tab);
}

export function classifyMobileActionFailure(
  error: unknown,
): MobileActionFailure {
  if (error instanceof BrokerRequestError) {
    if (error.status === 401) {
      return {
        kind: "unauthorized",
        message: "Your session expired. Sign in again to continue.",
        refreshRequired: false,
      };
    }
    if (error.status === 403) {
      return {
        kind: "denied",
        message: "Your tenant permissions do not allow this action.",
        refreshRequired: false,
      };
    }
    if ([409, 412, 428].includes(error.status)) {
      return {
        kind: "stale",
        message: `${error.message} Refreshing authoritative broker state is required.`,
        refreshRequired: true,
      };
    }
    if (error.status === 429 || error.status >= 500) {
      return {
        kind: "unavailable",
        message: error.message,
        refreshRequired: true,
      };
    }
    return {
      kind: "failed",
      message: error.message,
      refreshRequired: false,
    };
  }
  return {
    kind: "unavailable",
    message: error instanceof Error
      ? error.message
      : "The broker action could not be completed.",
    refreshRequired: true,
  };
}
