import type { MobileNotificationPreferences } from "@faultline/contracts";
import {
  registerMobileInstallation,
  revokeMobileInstallation,
  type MobileInstallationStore,
  type MobileRegistrationClient,
} from "./mobile-registration";

export type MobilePushStatus =
  | { state: "checking"; message: string }
  | { state: "registered"; message: string; registrationId: string }
  | {
      state: "unavailable" | "permission-denied" | "error" | "revoked";
      message: string;
    };

export interface MobilePushRuntime {
  physicalDevice: boolean;
  platform?: "ios" | "android";
  projectId?: string;
  requestPermission(): Promise<string>;
  expoPushToken(
    projectId: string,
    devicePushToken?: unknown,
  ): Promise<string>;
  unregisterNative(): Promise<void>;
}

export async function establishMobilePush(
  client: MobileRegistrationClient,
  store: MobileInstallationStore,
  runtime: MobilePushRuntime,
  preferences?: MobileNotificationPreferences,
  devicePushToken?: unknown,
): Promise<MobilePushStatus> {
  const unavailable = pushAvailability(runtime);
  if (unavailable) return unavailable;
  try {
    const permission = await runtime.requestPermission();
    if (permission !== "granted") {
      return {
        state: "permission-denied",
        message:
          "Notifications are off for Faultline in operating-system settings.",
      };
    }
    const pushToken = await runtime.expoPushToken(
      runtime.projectId!,
      devicePushToken,
    );
    if (!validExpoPushToken(pushToken)) {
      throw new Error("Push provider returned an unsupported token.");
    }
    const registration = await registerMobileInstallation(
      client,
      store,
      runtime.platform!,
      pushToken,
      preferences,
    );
    return {
      state: "registered",
      registrationId: registration.registrationId!,
      message:
        "Push hints are enabled. Opening one always reloads broker state.",
    };
  } catch (error) {
    return {
      state: "error",
      message: safePushError(error),
    };
  }
}

export async function revokeMobilePush(
  client: MobileRegistrationClient,
  store: MobileInstallationStore,
  runtime: MobilePushRuntime,
): Promise<MobilePushStatus> {
  let brokerError: unknown;
  try {
    await revokeMobileInstallation(client, store);
  } catch (error) {
    brokerError = error;
  }
  try {
    await runtime.unregisterNative();
  } catch {
    // Broker revocation is authoritative. Native unregister is defense in
    // depth and must not prevent local sign-out.
  }
  return brokerError
    ? {
        state: "error",
        message:
          "Signed out locally, but the broker registration could not be removed. It will be disabled when the provider rejects its old token.",
      }
    : {
        state: "revoked",
        message: "This installation no longer receives push hints.",
      };
}

export function pushAvailability(
  runtime: MobilePushRuntime,
): MobilePushStatus | undefined {
  if (!runtime.physicalDevice) {
    return {
      state: "unavailable",
      message:
        "Push notifications require a physical iOS or Android device.",
    };
  }
  if (!runtime.platform) {
    return {
      state: "unavailable",
      message: "Push notifications are not supported on this platform.",
    };
  }
  if (!runtime.projectId
    || runtime.projectId === "SET_WITH_EAS_INIT") {
    return {
      state: "unavailable",
      message:
        "This build has no EAS project identity, so push is unavailable.",
    };
  }
  return undefined;
}

function validExpoPushToken(value: string): boolean {
  return /^Expo(?:nent)?PushToken\[[^\]\s]{1,4000}\]$/.test(value);
}

function safePushError(error: unknown): string {
  if (!(error instanceof Error)) {
    return "Push registration failed. Broker state remains available.";
  }
  if (/another tenant identity/i.test(error.message)) {
    return "This installation is still linked to another tenant identity. Sign in there and sign out cleanly before relinking it.";
  }
  return "Push registration failed. Broker state remains available.";
}
