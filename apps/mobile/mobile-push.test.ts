import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { SecureKeyValueStore } from "./mobile-auth.js";
import {
  MobileInstallationStore,
  type MobileRegistrationClient,
} from "./mobile-registration.js";
import {
  establishMobilePush,
  pushAvailability,
  revokeMobilePush,
  type MobilePushRuntime,
} from "./mobile-push.js";

describe("mobile push foundation", () => {
  it("reports unsupported environments without requesting permission", async () => {
    const runtime = runtimeFixture({
      physicalDevice: false,
      projectId: undefined,
    });
    expect(pushAvailability(runtime)).toMatchObject({
      state: "unavailable",
      message: expect.stringMatching(/physical/i),
    });
    expect(await establishMobilePush(
      clientFixture(),
      storeFixture(),
      runtime,
    )).toMatchObject({ state: "unavailable" });
    expect(runtime.requestPermission).not.toHaveBeenCalled();
  });

  it("registers the stable installation after explicit permission", async () => {
    const registered: unknown[] = [];
    const client = clientFixture({
      async registerMobileDevice(
        installationId,
        platform,
        pushToken,
        preferences,
      ) {
        registered.push({
          installationId,
          platform,
          pushToken,
          preferences,
        });
        const now = "2026-07-24T12:00:00.000Z";
        return {
          id: "mob_push",
          organizationId: "org_alpha",
          userId: "oidc:alpha",
          installationId,
          platform,
          enabled: true,
          preferences: preferences!,
          registeredAt: now,
          lastSeenAt: now,
        };
      },
    });
    const status = await establishMobilePush(
      client,
      storeFixture(),
      runtimeFixture(),
    );

    expect(status).toMatchObject({
      state: "registered",
      registrationId: "mob_push",
    });
    expect(registered).toEqual([
      expect.objectContaining({
        installationId:
          "mdi_00000000-0000-4000-8000-000000000040",
        platform: "ios",
        pushToken: "ExponentPushToken[push-runtime-token]",
      }),
    ]);
  });

  it("keeps investigations usable when permission or push fails", async () => {
    const denied = await establishMobilePush(
      clientFixture(),
      storeFixture(),
      runtimeFixture({ permission: "denied" }),
    );
    expect(denied).toMatchObject({
      state: "permission-denied",
    });
    const failed = await establishMobilePush(
      clientFixture(),
      storeFixture(),
      runtimeFixture({ tokenError: true }),
    );
    expect(failed).toMatchObject({
      state: "error",
      message: expect.stringMatching(/broker state remains available/i),
    });
  });

  it("always unregisters natively and retains retry state on broker failure", async () => {
    const nativeUnregister = vi.fn(async () => undefined);
    const store = storeFixture();
    const client = clientFixture({
      mobileDevices: async () => {
        throw new Error("offline");
      },
    });
    const result = await revokeMobilePush(
      client,
      store,
      runtimeFixture({ nativeUnregister }),
    );

    expect(result).toMatchObject({ state: "error" });
    expect(nativeUnregister).toHaveBeenCalledOnce();
    expect((await store.load())?.installationId).toBe(
      "mdi_00000000-0000-4000-8000-000000000040",
    );
  });
});

function runtimeFixture(overrides: {
  physicalDevice?: boolean;
  projectId?: string;
  permission?: string;
  tokenError?: boolean;
  nativeUnregister?: () => Promise<void>;
} = {}): MobilePushRuntime & {
  requestPermission: ReturnType<typeof vi.fn>;
} {
  return {
    physicalDevice: overrides.physicalDevice ?? true,
    platform: "ios",
    projectId: Object.hasOwn(overrides, "projectId")
      ? overrides.projectId
      : "project-id",
    requestPermission: vi.fn(async () =>
      overrides.permission ?? "granted"),
    async expoPushToken() {
      if (overrides.tokenError) throw new Error("vendor details");
      return "ExponentPushToken[push-runtime-token]";
    },
    unregisterNative:
      overrides.nativeUnregister ?? (async () => undefined),
  };
}

function clientFixture(
  overrides: Partial<MobileRegistrationClient> = {},
): MobileRegistrationClient {
  return {
    mobileDevices: overrides.mobileDevices ?? (async () => []),
    registerMobileDevice:
      overrides.registerMobileDevice ?? (async () => {
        throw new Error("unexpected register");
      }),
    removeMobileDevice:
      overrides.removeMobileDevice ?? (async () => undefined),
  };
}

function storeFixture() {
  const memory = new Map<string, string>();
  const secureStore: SecureKeyValueStore = {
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
  return new MobileInstallationStore(
    secureStore,
    "installation",
    () => "00000000-0000-4000-8000-000000000040",
  );
}
