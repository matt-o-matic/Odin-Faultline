import type {
  MobileDeviceRegistrationView,
  MobileNotificationPreferences,
} from "@faultline/contracts";
import {
  describe,
  expect,
  it,
} from "vitest";
import type { SecureKeyValueStore } from "./mobile-auth.js";
import {
  MobileInstallationStore,
  parseMobileInstallationState,
  registerMobileInstallation,
  revokeMobileInstallation,
  type MobileRegistrationClient,
} from "./mobile-registration.js";

const installationId =
  "mdi_00000000-0000-4000-8000-000000000030" as const;
const preferences: MobileNotificationPreferences = {
  incidents: true,
  runs: false,
  approvals: true,
  agentHealth: false,
};

describe("mobile installation registration lifecycle", () => {
  it("creates one stable identity and erases malformed state", async () => {
    const memory = new Map([["installation", "{\"partial\":true}"]]);
    const store = new MobileInstallationStore(
      memoryStore(memory),
      "installation",
      () => "00000000-0000-4000-8000-000000000030",
    );

    const created = await store.loadOrCreate();
    expect(created.installationId).toBe(installationId);
    expect(await store.loadOrCreate()).toEqual(created);
    expect(parseMobileInstallationState(
      memory.get("installation")!,
    )).toEqual(created);
  });

  it("retains its identity while rotating a push token", async () => {
    const store = installationStore();
    const calls: unknown[] = [];
    const client = clientFixture({
      register: async (id, platform, pushToken, nextPreferences) => {
        calls.push({ id, platform, pushToken, nextPreferences });
        return view("mob_stable", id, nextPreferences);
      },
    });

    const first = await registerMobileInstallation(
      client,
      store,
      "android",
      "ExponentPushToken[first-mobile-token]",
      preferences,
    );
    const rotated = await registerMobileInstallation(
      client,
      store,
      "android",
      "ExponentPushToken[rotated-mobile-token]",
    );

    expect(first.registrationId).toBe("mob_stable");
    expect(rotated).toMatchObject({
      installationId,
      registrationId: "mob_stable",
      preferences,
    });
    expect(calls).toEqual([
      {
        id: installationId,
        platform: "android",
        pushToken: "ExponentPushToken[first-mobile-token]",
        nextPreferences: preferences,
      },
      {
        id: installationId,
        platform: "android",
        pushToken: "ExponentPushToken[rotated-mobile-token]",
        nextPreferences: preferences,
      },
    ]);
  });

  it("revokes the exact installation and keeps no registration id", async () => {
    const store = installationStore();
    const removed: string[] = [];
    const client = clientFixture({
      list: async () => [view("mob_recovered", installationId)],
      remove: async (id) => { removed.push(id); },
    });

    expect(await revokeMobileInstallation(client, store)).toBe(true);
    expect(removed).toEqual(["mob_recovered"]);
    expect(await store.load()).toMatchObject({
      installationId,
      registrationId: undefined,
    });
  });

  it("rejects a broker response for another installation", async () => {
    const store = installationStore();
    const client = clientFixture({
      register: async () => view(
        "mob_wrong",
        "mdi_00000000-0000-4000-8000-000000000031",
      ),
    });

    await expect(registerMobileInstallation(
      client,
      store,
      "ios",
      "ExponentPushToken[mismatched-mobile-token]",
    )).rejects.toThrow(/different mobile installation/i);
    expect((await store.load())?.registrationId).toBeUndefined();
  });

  it("treats an already removed broker registration as revoked", async () => {
    const store = installationStore();
    await store.record(view("mob_missing", installationId));
    const client = clientFixture({
      remove: async () => {
        throw { status: 404 };
      },
    });

    await expect(revokeMobileInstallation(client, store))
      .resolves.toBe(true);
    expect((await store.load())?.registrationId).toBeUndefined();
  });
});

function installationStore() {
  return new MobileInstallationStore(
    memoryStore(new Map()),
    "installation",
    () => "00000000-0000-4000-8000-000000000030",
  );
}

function memoryStore(memory: Map<string, string>): SecureKeyValueStore {
  return {
    async getItemAsync(key) {
      return memory.get(key) ?? null;
    },
    async setItemAsync(key, value) {
      memory.set(key, value);
    },
    async deleteItemAsync(key) {
      memory.delete(key);
    },
  };
}

function clientFixture(overrides: {
  list?: MobileRegistrationClient["mobileDevices"];
  register?: MobileRegistrationClient["registerMobileDevice"];
  remove?: MobileRegistrationClient["removeMobileDevice"];
} = {}): MobileRegistrationClient {
  return {
    mobileDevices: overrides.list ?? (async () => []),
    registerMobileDevice: overrides.register ?? (async (
      id,
      _platform,
      _token,
      nextPreferences,
    ) => view("mob_default", id, nextPreferences)),
    removeMobileDevice: overrides.remove ?? (async () => undefined),
  };
}

function view(
  id: string,
  currentInstallationId: MobileDeviceRegistrationView["installationId"],
  currentPreferences = preferences,
): MobileDeviceRegistrationView {
  return {
    id,
    organizationId: "org_alpha",
    userId: "oidc:alpha",
    installationId: currentInstallationId,
    platform: "android",
    enabled: true,
    preferences: currentPreferences,
    registeredAt: "2026-07-24T12:00:00.000Z",
    lastSeenAt: "2026-07-24T12:00:00.000Z",
  };
}
