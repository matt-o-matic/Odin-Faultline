import { resolve } from "node:path";
import {
  DeviceEnrollmentSession,
  parseEmbeddedReleaseTrust,
} from "@faultline/device-lifecycle";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { DesktopEnrollmentController } from "./enrollment-controller.js";
import { MacosEnrollmentPrivilegeBoundary } from "./macos-elevation.js";
import { WindowsEnrollmentPrivilegeBoundary } from "./windows-elevation.js";
import type { PrivilegeNarrator } from "./privilege-narration.js";

declare const __FAULTLINE_DEVICE_RELEASE_TRUST__: string;
declare const __FAULTLINE_BROKER_ORIGIN__: string;

export function createDesktopEnrollmentController(
  resourcesPath: string,
  options: {
    enableWindowsElevation?: boolean;
    enableMacosElevation?: boolean;
    allowPayloadOverride?: boolean;
    machineScopeOnly?: boolean;
    paths?: FaultlinePlatformPaths;
    privilegeNarrator?: PrivilegeNarrator;
    macosUserId?: number;
    macosUserName?: string;
  } = {},
): DesktopEnrollmentController {
  const enableWindowsElevation = options.enableWindowsElevation ?? true;
  const enableMacosElevation = options.enableMacosElevation ?? true;
  const allowPayloadOverride =
    options.allowPayloadOverride ?? (process.defaultApp === true);
  const trust = embeddedDesktopReleaseTrust();
  if (!trust) {
    return new DesktopEnrollmentController(
      undefined,
      "This development build has no embedded release trust. Use a signed Faultline installer to enroll this machine.",
    );
  }
  const payloadOverride = allowPayloadOverride
    ? process.env.FAULTLINE_DESKTOP_PAYLOAD_ROOT?.trim()
    : undefined;
  const payloadRoot = payloadOverride || desktopPayloadRoot(resourcesPath);
  try {
    return new DesktopEnrollmentController(
      new DeviceEnrollmentSession({
        payloadRoot,
        brokerOrigin: embeddedBrokerOrigin(),
        releaseTrust: trust,
        machineScopeOnly: options.machineScopeOnly,
        paths: options.paths,
        macosUserId: options.macosUserId,
        macosUserName: options.macosUserName,
      }),
      undefined,
      enableWindowsElevation && process.platform === "win32"
        ? new WindowsEnrollmentPrivilegeBoundary(
            process.execPath,
            process.defaultApp !== true,
            undefined,
            undefined,
            undefined,
            undefined,
            options.privilegeNarrator,
          )
        : enableMacosElevation && process.platform === "darwin"
          ? new MacosEnrollmentPrivilegeBoundary(
              process.defaultApp !== true,
              undefined,
              undefined,
              undefined,
              undefined,
              options.privilegeNarrator,
            )
          : undefined,
    );
  } catch {
    return new DesktopEnrollmentController(
      undefined,
      "The signed enrollment payload configuration is invalid.",
    );
  }
}

export function embeddedDesktopReleaseTrust() {
  const value = typeof __FAULTLINE_DEVICE_RELEASE_TRUST__ === "string"
    && __FAULTLINE_DEVICE_RELEASE_TRUST__.trim()
    ? __FAULTLINE_DEVICE_RELEASE_TRUST__
    : undefined;
  return value ? parseEmbeddedReleaseTrust(value) : undefined;
}

export function desktopPayloadRoot(resourcesPath: string): string {
  return resolve(resourcesPath, "device-payload");
}

export function embeddedBrokerOrigin(): string {
  const value = typeof __FAULTLINE_BROKER_ORIGIN__ === "string"
    ? __FAULTLINE_BROKER_ORIGIN__
    : "http://127.0.0.1:9680/";
  const url = new URL(value);
  if (url.protocol !== "https:"
    && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("Faultline enrollment requires an HTTPS Hub origin.");
  }
  return url.toString();
}
