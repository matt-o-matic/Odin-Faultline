import type {
  MobileDeviceRegistrationView,
  MobileInstallationId,
  MobileNotificationPreferences,
} from "@faultline/contracts";
import {
  MobileInstallationIdSchema,
  MobileNotificationPreferencesSchema,
} from "@faultline/contracts";
import type { SecureKeyValueStore } from "./mobile-auth";

export const defaultMobileNotificationPreferences:
MobileNotificationPreferences = {
  incidents: true,
  runs: true,
  approvals: true,
  agentHealth: true,
};

export interface MobileInstallationState {
  schemaVersion: 1;
  installationId: MobileInstallationId;
  registrationId?: string;
  preferences: MobileNotificationPreferences;
}

export interface MobileRegistrationClient {
  mobileDevices(): Promise<MobileDeviceRegistrationView[]>;
  registerMobileDevice(
    installationId: MobileInstallationId,
    platform: "ios" | "android",
    pushToken: string,
    preferences?: MobileNotificationPreferences,
  ): Promise<MobileDeviceRegistrationView>;
  removeMobileDevice(id: string): Promise<void>;
}

export class MobileInstallationStore {
  constructor(
    private readonly secureStore: SecureKeyValueStore,
    private readonly key: string,
    private readonly randomUuid: () => string,
  ) {}

  async loadOrCreate(): Promise<MobileInstallationState> {
    const stored = await this.load();
    if (stored) return stored;
    const installationId = MobileInstallationIdSchema.parse(
      `mdi_${this.randomUuid()}`,
    );
    const created: MobileInstallationState = {
      schemaVersion: 1,
      installationId,
      preferences: defaultMobileNotificationPreferences,
    };
    await this.save(created);
    return created;
  }

  async load(): Promise<MobileInstallationState | undefined> {
    const serialized = await this.secureStore.getItemAsync(this.key);
    if (!serialized) return undefined;
    const parsed = parseMobileInstallationState(serialized);
    if (parsed) return parsed;
    await this.secureStore.deleteItemAsync(this.key);
    return undefined;
  }

  async record(
    registration: MobileDeviceRegistrationView,
  ): Promise<MobileInstallationState> {
    const current = await this.loadOrCreate();
    if (registration.installationId !== current.installationId) {
      throw new Error(
        "Broker returned a different mobile installation identity.",
      );
    }
    const next = {
      ...current,
      registrationId: registration.id,
      preferences: registration.preferences,
    };
    await this.save(next);
    return next;
  }

  async clearRegistration(): Promise<MobileInstallationState> {
    const current = await this.loadOrCreate();
    const next = {
      schemaVersion: 1 as const,
      installationId: current.installationId,
      preferences: current.preferences,
    };
    await this.save(next);
    return next;
  }

  async updatePreferences(
    preferences: MobileNotificationPreferences,
  ): Promise<MobileInstallationState> {
    const current = await this.loadOrCreate();
    const next = {
      ...current,
      preferences: MobileNotificationPreferencesSchema.parse(preferences),
    };
    await this.save(next);
    return next;
  }

  private async save(state: MobileInstallationState): Promise<void> {
    const validated = validateMobileInstallationState(state);
    if (!validated) {
      throw new Error("Mobile installation state is invalid.");
    }
    await this.secureStore.setItemAsync(
      this.key,
      JSON.stringify(validated),
    );
  }
}

export async function registerMobileInstallation(
  client: MobileRegistrationClient,
  store: MobileInstallationStore,
  platform: "ios" | "android",
  pushToken: string,
  preferences?: MobileNotificationPreferences,
): Promise<MobileInstallationState> {
  const current = await store.loadOrCreate();
  const registration = await client.registerMobileDevice(
    current.installationId,
    platform,
    pushToken,
    preferences ?? current.preferences,
  );
  return store.record(registration);
}

export async function revokeMobileInstallation(
  client: MobileRegistrationClient,
  store: MobileInstallationStore,
): Promise<boolean> {
  const current = await store.loadOrCreate();
  let registrationId = current.registrationId;
  if (!registrationId) {
    const registrations = await client.mobileDevices();
    registrationId = registrations.find(
      (candidate) =>
        candidate.installationId === current.installationId,
    )?.id;
  }
  if (registrationId) {
    try {
      await client.removeMobileDevice(registrationId);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  await store.clearRegistration();
  return Boolean(registrationId);
}

export function parseMobileInstallationState(
  serialized: string,
): MobileInstallationState | undefined {
  try {
    return validateMobileInstallationState(JSON.parse(serialized));
  } catch {
    return undefined;
  }
}

function validateMobileInstallationState(
  value: unknown,
): MobileInstallationState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== 1) return undefined;
  const installationId = MobileInstallationIdSchema.safeParse(
    candidate.installationId,
  );
  const preferences = MobileNotificationPreferencesSchema.safeParse(
    candidate.preferences,
  );
  const registrationId = candidate.registrationId;
  if (!installationId.success
    || !preferences.success
    || (registrationId !== undefined
      && (typeof registrationId !== "string"
        || !/^mob_[\w.-]+$/.test(registrationId)
        || registrationId.length > 160))) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    installationId: installationId.data,
    registrationId: registrationId as string | undefined,
    preferences: preferences.data,
  };
}

function isNotFound(error: unknown): boolean {
  return error !== null
    && typeof error === "object"
    && "status" in error
    && (error as { status?: unknown }).status === 404;
}
