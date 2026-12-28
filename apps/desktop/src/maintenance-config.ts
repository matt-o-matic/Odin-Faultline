import {
  faultlinePlatformPaths,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import {
  desktopPayloadRoot,
  embeddedDesktopReleaseTrust,
} from "./enrollment-config.js";
import { DesktopMaintenanceExecutor } from "./maintenance-executor.js";
import type { PrivilegeNarrator } from "./privilege-narration.js";

export function createDesktopMaintenanceExecutor(
  resourcesPath: string,
  paths: FaultlinePlatformPaths = faultlinePlatformPaths(),
  privilegeNarrator?: PrivilegeNarrator,
): DesktopMaintenanceExecutor | undefined {
  const trust = embeddedDesktopReleaseTrust();
  return trust
    ? new DesktopMaintenanceExecutor(
        paths,
        desktopPayloadRoot(resourcesPath),
        trust,
        undefined,
        privilegeNarrator,
      )
    : undefined;
}
