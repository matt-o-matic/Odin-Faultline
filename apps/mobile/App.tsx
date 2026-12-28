import {
  BrokerClient,
  type BrokerSessionView,
} from "@faultline/broker-client";
import type { MobileNotificationPreferences } from "@faultline/contracts";
import * as AuthSession from "expo-auth-session";
import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { StatusBar } from "expo-status-bar";
import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  Pressable,
  SafeAreaView,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";

import {
  Action,
  Agents,
  Approvals,
  Centered,
  Commands,
  Configuration,
  mobileRouteTarget,
  Runs,
  Signals,
  type DeepLinkTarget,
  type MobilePushControls,
  type Tab,
} from "./screens";
import {
  MobileCredentialStore,
  completeMobileAuthorization,
  mobileTokenNeedsRefresh,
  normalizeBrokerUrl,
  parseMobileAuthConfig,
  refreshMobileAuthorization,
  type MobileAuthConfig,
  type StoredMobileToken,
} from "./mobile-auth";
import {
  defaultMobileNotificationPreferences,
  MobileInstallationStore,
} from "./mobile-registration";
import {
  mobileControlAccess,
  visibleMobileTabs,
} from "./mobile-control-policy";
import {
  establishMobilePush,
  revokeMobilePush,
  type MobilePushRuntime,
  type MobilePushStatus,
} from "./mobile-push";
import { styles } from "./styles";

WebBrowser.maybeCompleteAuthSession();
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldPlaySound: false,
    shouldSetBadge: true,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

const brokerKey = "faultline.broker-url";
const tokenKey = "faultline.oidc-token";
const installationKey = "faultline.mobile-installation";
const secureStore = {
  getItemAsync: (key: string) =>
    SecureStore.getItemAsync(key, {
      keychainAccessible:
        SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }),
  setItemAsync: (key: string, value: string) =>
    SecureStore.setItemAsync(key, value, {
      keychainAccessible:
        SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }),
  deleteItemAsync: (key: string) =>
    SecureStore.deleteItemAsync(key, {
      keychainAccessible:
        SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }),
};
const credentialStore = new MobileCredentialStore(
  secureStore,
  tokenKey,
);
const installationStore = new MobileInstallationStore(
  secureStore,
  installationKey,
  Crypto.randomUUID,
);
export default function App() {
  const dark = useColorScheme() === "dark";
  const [brokerUrl, setBrokerUrl] = useState<string>();
  const [token, setToken] = useState<StoredMobileToken>();
  const [starting, setStarting] = useState(true);
  useEffect(() => {
    void Promise.all([
      secureStore.getItemAsync(brokerKey),
      credentialStore.load(),
    ])
      .then(async ([broker, stored]) => {
        if (broker) {
          try {
            setBrokerUrl(normalizeBrokerUrl(broker));
          } catch {
            await secureStore.deleteItemAsync(brokerKey);
          }
        }
        if (stored
          && (stored.expiresAt > Date.now()
            || stored.refreshToken)) {
          setToken(stored);
        } else if (stored) {
          await credentialStore.clear();
        }
      })
      .finally(() => setStarting(false));
  }, []);
  if (starting)
    return (
      <Centered dark={dark}>
        <ActivityIndicator />
      </Centered>
    );
  if (!brokerUrl)
    return (
      <BrokerSetup
        dark={dark}
        onSave={async (value) => {
          const normalized = normalizeBrokerUrl(value);
          await secureStore.setItemAsync(brokerKey, normalized);
          setBrokerUrl(normalized);
        }}
      />
    );
  if (!token)
    return (
      <OidcLogin
        dark={dark}
        brokerUrl={brokerUrl}
        onAuthenticated={async (next) => {
          await credentialStore.save(next);
          setToken(next);
        }}
        onChangeBroker={async () => {
          await secureStore.deleteItemAsync(brokerKey);
          setBrokerUrl(undefined);
        }}
      />
    );
  return (
    <FabricApp
      dark={dark}
      brokerUrl={brokerUrl}
      token={token}
      onToken={async (next) => {
        await credentialStore.save(next);
        setToken(next);
      }}
      onLogout={async () => {
        await credentialStore.clear();
        setToken(undefined);
      }}
    />
  );
}

function BrokerSetup({
  dark,
  onSave,
}: {
  dark: boolean;
  onSave(value: string): Promise<void>;
}) {
  const [value, setValue] = useState("https://");
  const [error, setError] = useState<string>();
  return (
    <SafeAreaView style={[styles.safe, dark && styles.safeDark]}>
      <View style={styles.setup}>
        <Text style={[styles.wordmark, dark && styles.textDark]}>
          FAULTLINE
        </Text>
        <Text style={[styles.hero, dark && styles.textDark]}>
          Connect to your hub
        </Text>
        <Text style={[styles.copy, dark && styles.mutedDark]}>
          Your credentials stay with the identity provider. Enter the HTTPS
          address of your tenant's broker.
        </Text>
        <TextInput
          accessibilityLabel="Broker URL"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          style={[styles.input, dark && styles.inputDark]}
          value={value}
          onChangeText={setValue}
        />
        <Action
          label="Continue"
          onPress={async () => {
            try {
              await onSave(normalizeBrokerUrl(value));
            } catch (caught) {
              setError(
                caught instanceof Error
                  ? caught.message
                  : "Enter a valid broker URL.",
              );
            }
          }}
        />
        {error && <Text style={styles.error}>{error}</Text>}
      </View>
    </SafeAreaView>
  );
}

function OidcLogin({
  dark,
  brokerUrl,
  onAuthenticated,
  onChangeBroker,
}: {
  dark: boolean;
  brokerUrl: string;
  onAuthenticated(token: StoredMobileToken): Promise<void>;
  onChangeBroker(): Promise<void>;
}) {
  const [config, setConfig] = useState<MobileAuthConfig>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    void fetch(`${brokerUrl}/api/v1/mobile/auth/config`, {
      signal: AbortSignal.timeout(10_000),
    })
      .then(async (response) => {
        if (!response.ok)
          throw new Error(
            ((await response.json().catch(() => ({}))) as { error?: string })
              .error ?? "OIDC unavailable",
          );
        setConfig(parseMobileAuthConfig(await response.json()));
      })
      .catch((caught) =>
        setError(
          caught instanceof Error
            ? caught.message
            : "Unable to load sign-in configuration",
        ),
      );
  }, [brokerUrl]);
  if (!config)
    return (
      <SafeAreaView style={[styles.safe, dark && styles.safeDark]}>
        <View style={styles.setup}>
          <Text style={[styles.wordmark, dark && styles.textDark]}>
            FAULTLINE
          </Text>
          {error ? (
            <>
              <Text style={styles.error}>{error}</Text>
              <Action
                label="Change broker"
                secondary
                onPress={() => void onChangeBroker()}
              />
            </>
          ) : (
            <ActivityIndicator />
          )}
        </View>
      </SafeAreaView>
    );
  return (
    <OidcLoginReady
      dark={dark}
      brokerUrl={brokerUrl}
      config={config}
      onAuthenticated={onAuthenticated}
      onChangeBroker={onChangeBroker}
    />
  );
}

function OidcLoginReady({
  dark,
  brokerUrl,
  config,
  onAuthenticated,
  onChangeBroker,
}: {
  dark: boolean;
  brokerUrl: string;
  config: MobileAuthConfig;
  onAuthenticated(token: StoredMobileToken): Promise<void>;
  onChangeBroker(): Promise<void>;
}) {
  const discovery = AuthSession.useAutoDiscovery(config.issuer);
  const redirectUri = AuthSession.makeRedirectUri({
    scheme: "faultline",
    path: "auth",
  });
  const [request, response, promptAsync] = AuthSession.useAuthRequest(
    {
      clientId: config.clientId,
      redirectUri,
      responseType: AuthSession.ResponseType.Code,
      scopes: config.scopes,
      usePKCE: true,
      extraParams: { audience: config.audience },
    },
    discovery,
  );
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const processedResponse = React.useRef<object | undefined>(undefined);
  useEffect(() => {
    if (!response || processedResponse.current === response) return;
    processedResponse.current = response;
    if (response.type === "cancel"
      || response.type === "dismiss"
      || response.type === "locked") {
      setBusy(false);
      return;
    }
    if (response.type !== "success") {
      setBusy(false);
      setError("The identity provider did not complete sign-in.");
      return;
    }
    if (!discovery || !request?.codeVerifier) {
      setBusy(false);
      setError("The identity provider returned an invalid callback.");
      return;
    }
    setBusy(true);
    void completeMobileAuthorization(
      {
        type: "success",
        code: response.params.code,
        state: response.params.state,
      },
      {
        state: request.state,
        codeVerifier: request.codeVerifier,
        redirectUri,
      },
      config,
      (input) => AuthSession.exchangeCodeAsync(
        {
          clientId: input.clientId,
          code: input.code,
          redirectUri: input.redirectUri,
          extraParams: {
            code_verifier: input.codeVerifier,
          },
        },
        discovery,
      ),
    )
      .then((result) =>
        result ? onAuthenticated(result) : undefined)
      .catch(() =>
        setError("Sign-in failed. Try the identity provider again."))
      .finally(() => setBusy(false));
  }, [response, discovery, request?.codeVerifier]);
  return (
    <SafeAreaView style={[styles.safe, dark && styles.safeDark]}>
      <View style={styles.setup}>
        <Text style={[styles.wordmark, dark && styles.textDark]}>
          FAULTLINE
        </Text>
        <Text style={[styles.hero, dark && styles.textDark]}>
          Operations, wherever you are.
        </Text>
        <Text style={[styles.copy, dark && styles.mutedDark]}>
          Sign in with the same organization identity used by the hosted portal.
        </Text>
        <Action
          label={busy ? "Signing in…" : "Sign in"}
          disabled={!request || busy}
          onPress={() => {
            setError(undefined);
            setBusy(true);
            void promptAsync().catch(() => {
              setBusy(false);
              setError("Unable to open the identity provider.");
            });
          }}
        />
        {error && <Text style={styles.error}>{error}</Text>}
        <Text style={[styles.endpoint, dark && styles.mutedDark]}>
          {brokerUrl}
        </Text>
        <Action
          label="Change broker"
          secondary
          onPress={() => void onChangeBroker()}
        />
      </View>
    </SafeAreaView>
  );
}

function FabricApp({
  dark,
  brokerUrl,
  token,
  onToken,
  onLogout,
}: {
  dark: boolean;
  brokerUrl: string;
  token: StoredMobileToken;
  onToken(token: StoredMobileToken): Promise<void>;
  onLogout(): Promise<void>;
}) {
  const [tab, setTab] = useState<Tab>("Signals");
  const [deepLinkTarget, setDeepLinkTarget] = useState<DeepLinkTarget>();
  const [revision, setRevision] = useState(0);
  const [session, setSession] = useState<
    Extract<BrokerSessionView, { state: "authenticated" }>
  >();
  const [sessionError, setSessionError] = useState<string>();
  const [pushStatus, setPushStatus] = useState<MobilePushStatus>({
    state: "checking",
    message: "Checking notification registration…",
  });
  const [pushPreferences, setPushPreferences] =
    useState<MobileNotificationPreferences>(
      defaultMobileNotificationPreferences,
    );
  const [pushBusy, setPushBusy] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const tokenRef = React.useRef(token);
  const refreshPromise = React.useRef<Promise<string> | undefined>(undefined);
  const pushPreferencesRef = React.useRef(pushPreferences);
  const unauthorizedShown = React.useRef(false);
  const pushRuntime = useMemo(createMobilePushRuntime, []);
  useEffect(() => { tokenRef.current = token; }, [token]);
  useEffect(() => {
    pushPreferencesRef.current = pushPreferences;
  }, [pushPreferences]);
  const currentAccessToken = React.useCallback(async () => {
    const current = tokenRef.current;
    if (!mobileTokenNeedsRefresh(current)) return current.accessToken;
    if (!current.refreshToken) {
      await onLogout();
      throw new Error("The mobile session expired and cannot be refreshed.");
    }
    refreshPromise.current ??= (async () => {
      try {
        const response = await fetch(`${brokerUrl}/api/v1/mobile/auth/config`, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error("Mobile identity configuration is unavailable.");
        const config = parseMobileAuthConfig(await response.json());
        const discovery = await AuthSession.fetchDiscoveryAsync(config.issuer);
        const next = await refreshMobileAuthorization(
          current,
          config,
          (input) => AuthSession.refreshAsync({
            clientId: input.clientId,
            refreshToken: input.refreshToken,
          }, discovery),
        );
        tokenRef.current = next;
        await onToken(next);
        return next.accessToken;
      } catch {
        await onLogout();
        throw new Error("Mobile session refresh failed. Sign in again.");
      } finally {
        refreshPromise.current = undefined;
      }
    })();
    return refreshPromise.current;
  }, [brokerUrl, onLogout, onToken]);
  const client = useMemo(
    () =>
      new BrokerClient({
        baseUrl: brokerUrl,
        accessToken: currentAccessToken,
        onUnauthorized: () => {
          if (unauthorizedShown.current) return;
          unauthorizedShown.current = true;
          void pushRuntime.unregisterNative().catch(() => undefined);
          Alert.alert("Session expired", "Sign in again to continue.", [
            { text: "OK", onPress: () => void onLogout() },
          ]);
        },
      }),
    [brokerUrl, currentAccessToken, onLogout, pushRuntime],
  );
  useEffect(() => {
    if (!token.refreshToken) return;
    const timer = setTimeout(
      () => void currentAccessToken().catch(() => undefined),
      Math.max(0, token.expiresAt - Date.now() - 60_000),
    );
    return () => clearTimeout(timer);
  }, [currentAccessToken, token.expiresAt, token.refreshToken]);
  const refreshSession = React.useCallback(async () => {
    try {
      const next = await client.session();
      if (next.state !== "authenticated") {
        await onLogout();
        return;
      }
      setSession(next);
      setSessionError(undefined);
    } catch {
      setSessionError("Broker identity check unavailable");
    }
  }, [client, onLogout]);
  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);
  const refreshPush = React.useCallback(async (
    preferences = pushPreferencesRef.current,
    devicePushToken?: unknown,
  ) => {
    setPushBusy(true);
    try {
      const status = await establishMobilePush(
        client,
        installationStore,
        pushRuntime,
        preferences,
        devicePushToken,
      );
      setPushStatus(status);
      if (status.state === "registered") {
        const stored = await installationStore.load();
        if (stored) {
          pushPreferencesRef.current = stored.preferences;
          setPushPreferences(stored.preferences);
        }
      }
    } finally {
      setPushBusy(false);
    }
  }, [client, pushRuntime]);
  useEffect(() => {
    const openRoute = (route: unknown) => {
      if (typeof route !== "string") return;
      const target = mobileRouteTarget(route);
      setTab(target.tab);
      setDeepLinkTarget(target);
      setRevision((value) => value + 1);
    };
    const subscription = Notifications.addNotificationResponseReceivedListener(
      (event) => openRoute(event.notification.request.content.data?.route),
    );
    const receivedSubscription =
      Notifications.addNotificationReceivedListener(
        () => setRevision((value) => value + 1),
      );
    const appStateSubscription = AppState.addEventListener(
      "change",
      (state) => {
        if (state === "active") {
          setRevision((value) => value + 1);
          void refreshSession();
        }
      },
    );
    void Notifications.getLastNotificationResponseAsync().then((event) => {
      if (event) openRoute(event.notification.request.content.data?.route);
    });
    return () => {
      subscription.remove();
      receivedSubscription.remove();
      appStateSubscription.remove();
    };
  }, [refreshSession]);
  useEffect(() => {
    let active = true;
    void installationStore.loadOrCreate()
      .then(async (stored) => {
        if (!active) return;
        pushPreferencesRef.current = stored.preferences;
        setPushPreferences(stored.preferences);
        await refreshPush(stored.preferences);
      })
      .catch(() => {
        if (active) {
          setPushStatus({
            state: "error",
            message:
              "Protected installation state is unavailable. Broker state remains available.",
          });
        }
      });
    const tokenSubscription = Notifications.addPushTokenListener(
      (devicePushToken) =>
        void refreshPush(
          pushPreferencesRef.current,
          devicePushToken,
        ),
    );
    return () => {
      active = false;
      tokenSubscription.remove();
    };
  }, [refreshPush]);
  useEffect(() => {
    const timer = setInterval(() => setRevision((value) => value + 1), 15_000);
    return () => clearInterval(timer);
  }, []);
  const signOut = React.useCallback(async () => {
    setSigningOut(true);
    try {
      setPushStatus(await revokeMobilePush(
        client,
        installationStore,
        pushRuntime,
      ));
    } finally {
      await onLogout();
    }
  }, [client, onLogout, pushRuntime]);
  const pushControls = useMemo<MobilePushControls>(() => ({
    status: pushStatus,
    preferences: pushPreferences,
    busy: pushBusy,
    retry: () => refreshPush(),
    updatePreferences: async (preferences) => {
      await installationStore.updatePreferences(preferences);
      pushPreferencesRef.current = preferences;
      setPushPreferences(preferences);
      await refreshPush(preferences);
    },
  }), [
    pushBusy,
    pushPreferences,
    pushStatus,
    refreshPush,
  ]);
  const effectiveRoles = session?.user.roles ?? ["viewer"];
  const access = useMemo(
    () => mobileControlAccess(effectiveRoles),
    [session?.user.roles],
  );
  const tabs = useMemo(
    () => visibleMobileTabs(effectiveRoles),
    [session?.user.roles],
  );
  useEffect(() => {
    if (!tabs.includes(tab)) setTab(tabs[0] ?? "Signals");
  }, [tab, tabs]);
  const refresh = () => setRevision((value) => value + 1);
  return (
    <SafeAreaView style={[styles.safe, dark && styles.safeDark]}>
      <StatusBar style={dark ? "light" : "dark"} />
      <View style={styles.topbar}>
        <View style={styles.topbarIdentity}>
          <Text style={[styles.wordmarkSmall, dark && styles.textDark]}>
            FAULTLINE
          </Text>
          <Text
            numberOfLines={1}
            style={[styles.endpoint, dark && styles.mutedDark]}
          >
            {session
              ? `${session.user.displayName} · ${session.user.organizationId}`
              : sessionError ?? "Verifying broker identity…"}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          disabled={signingOut}
          style={styles.topbarAction}
          onPress={() => void signOut()}
        >
          <Text style={styles.link}>
            {signingOut ? "Signing out…" : "Sign out"}
          </Text>
        </Pressable>
      </View>
      <View style={styles.content}>
        {tab === "Signals" && (
          <Signals
            client={client}
            dark={dark}
            revision={revision}
            onChanged={refresh}
            access={access}
            focusedId={deepLinkTarget?.tab === "Signals" ? deepLinkTarget.id : undefined}
          />
        )}
        {tab === "Runs" && (
          <Runs
            client={client}
            dark={dark}
            revision={revision}
            onChanged={refresh}
            access={access}
            focusedId={deepLinkTarget?.tab === "Runs" ? deepLinkTarget.id : undefined}
          />
        )}
        {tab === "Agents" && (
          <Agents
            client={client}
            dark={dark}
            revision={revision}
            access={access}
          />
        )}
        {tab === "Commands" && (
          <Commands
            client={client}
            dark={dark}
            revision={revision}
            access={access}
            focusedId={deepLinkTarget?.tab === "Commands" ? deepLinkTarget.id : undefined}
          />
        )}
        {tab === "Approvals" && (
          <Approvals
            client={client}
            dark={dark}
            revision={revision}
            onChanged={refresh}
            access={access}
            focusedId={deepLinkTarget?.tab === "Approvals" ? deepLinkTarget.id : undefined}
          />
        )}
        {tab === "Config" && (
          <Configuration
            client={client}
            dark={dark}
            revision={revision}
            onChanged={refresh}
            push={pushControls}
            access={access}
          />
        )}
      </View>
      <View style={[styles.tabs, dark && styles.tabsDark]}>
        {tabs.map(
          (value) => (
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: tab === value }}
              key={value}
              style={[styles.tab, tab === value && styles.tabActive]}
              onPress={() => { setTab(value); setDeepLinkTarget(undefined); }}
            >
              <Text
                style={[
                  styles.tabText,
                  dark && styles.mutedDark,
                  tab === value && styles.tabTextActive,
                ]}
              >
                {value}
              </Text>
            </Pressable>
          ),
        )}
      </View>
    </SafeAreaView>
  );
}

function createMobilePushRuntime(): MobilePushRuntime {
  const platform = Platform.OS === "ios" || Platform.OS === "android"
    ? Platform.OS
    : undefined;
  const projectId =
    Constants.easConfig?.projectId
    ?? Constants.expoConfig?.extra?.eas?.projectId;
  return {
    physicalDevice: Device.isDevice,
    platform,
    projectId,
    async requestPermission() {
      const current = await Notifications.getPermissionsAsync();
      if (current.status === "granted" || !current.canAskAgain) {
        return current.status;
      }
      return (await Notifications.requestPermissionsAsync()).status;
    },
    async expoPushToken(
      selectedProjectId,
      devicePushToken,
    ) {
      type PushOptions = NonNullable<
        Parameters<typeof Notifications.getExpoPushTokenAsync>[0]
      >;
      const options: PushOptions = {
        projectId: selectedProjectId,
      };
      if (devicePushToken) {
        options.devicePushToken =
          devicePushToken as PushOptions["devicePushToken"];
      }
      return (await Notifications.getExpoPushTokenAsync(options)).data;
    },
    async unregisterNative() {
      if (Device.isDevice && platform) {
        await Notifications.unregisterForNotificationsAsync();
      }
      await Promise.allSettled([
        Notifications.dismissAllNotificationsAsync(),
        Notifications.setBadgeCountAsync(0),
      ]);
    },
  };
}
