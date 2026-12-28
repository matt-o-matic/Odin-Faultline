import { BrokerClient } from "@faultline/broker-client";
import type {
  AgentInventory,
  AgentObservedState,
  ApprovalRecord,
  CommandRecord,
  Incident,
  IncidentListItem,
  InvestigationJob,
  ProviderObjectReference,
  RepositoryDesiredState,
  MobileNotificationPreferences,
} from "@faultline/contracts";
import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Linking,
  Pressable,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  Text,
  View,
} from "react-native";

import type { MobilePushStatus } from "./mobile-push";
import {
  MobileActionNotice,
  type MobileActionController,
  useMobileAction,
} from "./mobile-action";
import type {
  MobileControlAccess,
  MobileControlTab,
} from "./mobile-control-policy";
import { styles } from "./styles";

export type Tab = MobileControlTab;
export type DeepLinkTarget = { tab: Tab; id?: string };

type Run = InvestigationJob & {
  incident: {
    id: string;
    title: string;
    service: string;
    repository?: string;
    severity: string;
  };
};

export function Signals({
  client,
  dark,
  revision,
  onChanged,
  focusedId,
  access,
}: ScreenProps & { focusedId?: string }) {
  const [attention, setAttention] = useState(false);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const state = useRemote(
    () => client.incidents(page, attention).then((value) => { setTotal(value.total); return value.items; }),
    [revision, attention, page],
  );
  const action = useMobileAction(onChanged);
  return (
    <Collection
      title="Signals"
      subtitle="Novel production and staging errors"
      dark={dark}
      state={{ ...state, data: prioritize(state.data, focusedId, (incident) => incident.id) }}
      notice={<View>
        <MobileActionNotice controller={action} dark={dark} />
        <View style={styles.actions}>
          <Action label={attention ? "Show all signals" : "Needs attention"} secondary onPress={() => { setAttention(!attention); setPage(1); }} />
          {page > 1 && <Action label="Previous signals" secondary onPress={() => setPage(page - 1)} />}
          {page * 50 < total && <Action label="Next signals" secondary onPress={() => setPage(page + 1)} />}
        </View>
      </View>}
      render={(incident: IncidentListItem) => (
        <Card
          dark={dark}
          focused={incident.id === focusedId}
          title={incident.title}
          meta={`${incident.severity} · ${incident.error.service} · ${incident.occurrences} occurrence${incident.occurrences === 1 ? "" : "s"}`}
          body={[...(incident.attention ?? []).map((item) => item.label), incident.error.message].join("\n")}
        >
          <View style={styles.actions}>
            {incident.githubIssueUrl && <Action label="Open issue" secondary onPress={() => void openProvider(incident.githubIssueUrl!)} />}
            {incident.pullRequestUrl && <Action label="Open request" secondary onPress={() => void openProvider(incident.pullRequestUrl!)} />}
            {access.incidentsAcknowledge && !incident.acknowledgedAt && (
              <Action
                label="Acknowledge"
                secondary
                disabled={action.busy}
                onPress={() =>
                  void mutate(
                    client,
                    `/api/incidents/${incident.id}/acknowledge`,
                    {},
                    action,
                    {
                      pending: "Acknowledging incident…",
                      succeeded: "Incident acknowledged.",
                    },
                  )
                }
              />
            )}
            {access.investigationsManage && (
              <Action
                label="Investigate"
                disabled={action.busy}
                onPress={() =>
                  void mutate(
                    client,
                    `/api/incidents/${incident.id}/jobs`,
                    {},
                    action,
                    {
                      pending: "Queueing investigation…",
                      succeeded:
                        "Investigation queued. Follow its durable state in Runs.",
                    },
                  )
                }
              />
            )}
          </View>
        </Card>
      )}
    />
  );
}

export function Runs({
  client,
  dark,
  revision,
  onChanged,
  focusedId,
  access,
}: ScreenProps & { focusedId?: string }) {
  const state = useRemote(
    () => client.runs().then((value) => value.items),
    [revision],
  );
  const action = useMobileAction(onChanged);
  const [cancelConfirmation, setCancelConfirmation] =
    useState<string>();
  return (
    <Collection
      title="Runs"
      subtitle="Durable investigation outcomes"
      dark={dark}
      state={{ ...state, data: prioritize(state.data, focusedId, (run) => run.id) }}
      notice={<MobileActionNotice controller={action} dark={dark} />}
      render={(run: Run) => (
        <Card
          dark={dark}
          focused={run.id === focusedId}
          title={run.incident.title}
          meta={`${run.state} · ${run.incident.repository ?? "unmapped"}`}
          body={run.message}
        >
          {access.investigationsManage
            && run.state === "possible-duplicate" && (
            <View style={styles.stack}>
              {run.duplicateCandidates.map((candidate) => (
                <Action
                  key={candidate.url}
                  secondary
                  label={`Use ${candidate.title ?? candidate.externalId}`}
                  disabled={action.busy}
                  onPress={() =>
                    void resolveDuplicate(
                      client,
                      run.id,
                      "duplicate",
                      candidate,
                      action,
                    )
                  }
                />
              ))}
              <Action
                label="None match — investigate"
                disabled={action.busy}
                onPress={() =>
                  void resolveDuplicate(
                    client,
                      run.id,
                      "novel",
                      undefined,
                      action,
                  )
                }
              />
            </View>
          )}
          <View style={styles.actions}>
            {run.providerReferences.map((reference) => <Action key={reference.url} label={`Open ${reference.kind}`} secondary onPress={() => void openProvider(reference.url)} />)}
            {access.investigationsManage && ![
              "duplicate",
              "possible-duplicate",
              "blocked",
              "cancelled",
              "failed",
              "complete",
            ].includes(run.state) && (
              <Action
                label="Cancel"
                secondary
                disabled={action.busy}
                onPress={() => setCancelConfirmation(run.id)}
              />
            )}
            {access.investigationsManage
              && ["blocked", "cancelled", "failed"].includes(run.state) && (
              <Action
                label="Retry"
                disabled={action.busy}
                onPress={() =>
                  void mutate(
                    client,
                    `/api/jobs/${run.id}/retry`,
                    {},
                    action,
                    {
                      pending: "Retrying investigation…",
                      succeeded: "Investigation returned to the queue.",
                    },
                  )
                }
              />
            )}
          </View>
          {cancelConfirmation === run.id && (
            <View
              accessibilityRole="alert"
              style={styles.confirmation}
            >
              <Text style={[styles.cardBody, dark && styles.mutedDark]}>
                Cancel this investigation? The broker preserves its durable
                outcome and audits provider state already created.
              </Text>
              <View style={styles.actions}>
                <Action
                  label="Keep running"
                  secondary
                  disabled={action.busy}
                  onPress={() => setCancelConfirmation(undefined)}
                />
                <Action
                  label="Confirm cancel"
                  disabled={action.busy}
                  onPress={() =>
                    void mutate(
                      client,
                      `/api/jobs/${run.id}/cancel`,
                      {},
                      action,
                      {
                        pending: "Requesting cancellation…",
                        succeeded:
                          "Cancellation requested. Follow the durable result here.",
                      },
                    ).then((succeeded) => {
                      if (succeeded) setCancelConfirmation(undefined);
                    })
                  }
                />
              </View>
            </View>
          )}
        </Card>
      )}
    />
  );
}

export function Agents({ client, dark, revision }: Omit<ScreenProps, "onChanged">) {
  const state = useRemote(() => client.agents(), [revision]);
  const observations = new Map(
    state.data?.observedStates.map((item: AgentObservedState) => [
      item.agentId,
      item,
    ]),
  );
  return (
    <Collection
      title="Agents"
      subtitle="Monitors and developer stations"
      dark={dark}
      state={{ ...state, data: state.data?.agents }}
      render={(agent: AgentInventory) => {
        const observed = observations.get(agent.id);
        return (
          <Card
            dark={dark}
            title={agent.displayName}
            meta={`${agent.type} · ${agent.status} · ${agent.platform.os}`}
            body={
              observed?.rejectionReason ??
              `${observed?.activeCommands.length ?? 0} active command(s) · revision ${observed?.appliedRevisionId ?? "not applied"}`
            }
          />
        );
      }}
    />
  );
}

export function Commands({ client, dark, revision, focusedId }: Omit<ScreenProps, "onChanged"> & { focusedId?: string }) {
  const state = useRemote(() => client.commands(), [revision]);
  return (
    <Collection
      title="Commands"
      subtitle="Durable broker-to-agent lifecycle"
      dark={dark}
      state={{ ...state, data: prioritize(state.data, focusedId, (command) => command.envelope.commandId) }}
      render={(command: CommandRecord) => (
        <Card
          dark={dark}
          focused={command.envelope.commandId === focusedId}
          title={command.envelope.type}
          meta={`${command.state} · attempt ${command.attempts} · ${command.leasedBy ?? commandTarget(command)}`}
          body={command.message ?? `Correlation ${command.envelope.correlationId}`}
        />
      )}
    />
  );
}

export function Approvals({
  client,
  dark,
  revision,
  onChanged,
  focusedId,
  access,
}: ScreenProps & { focusedId?: string }) {
  const state = useRemote(() => client.approvals(), [revision]);
  const action = useMobileAction(onChanged);
  return (
    <Collection
      title="Approvals"
      subtitle="Issue and request publication only—never merge"
      dark={dark}
      state={{ ...state, data: prioritize(state.data, focusedId, (approval) => approval.id) }}
      notice={<MobileActionNotice controller={action} dark={dark} />}
      render={(approval: ApprovalRecord) => (
        <Card
          dark={dark}
          focused={approval.id === focusedId}
          title={
            approval.type === "issue-publication"
              ? "Create tracker item"
              : "Open pull / merge request"
          }
          meta={`${approval.status} · ${approval.repositorySlug}`}
          body={approval.summary}
        >
          {approval.status === "pending"
            && (
              approval.type === "issue-publication"
                ? access.issuePublicationApprove
                : access.changeRequestPublicationApprove
            ) && (
            <View style={styles.actions}>
              <Action
                label="Reject"
                secondary
                disabled={action.busy}
                onPress={() =>
                  void mutate(
                    client,
                    `/api/approvals/${approval.id}`,
                    { decision: "rejected" },
                    action,
                    {
                      pending: "Rejecting publication…",
                      succeeded: "Publication rejected.",
                    },
                    "PATCH",
                  )
                }
              />
              <Action
                label="Approve creation"
                disabled={action.busy}
                onPress={() =>
                  void mutate(
                    client,
                    `/api/approvals/${approval.id}`,
                    { decision: "approved" },
                    action,
                    {
                      pending: "Approving publication…",
                      succeeded:
                        approval.type === "issue-publication"
                          ? "Tracker item creation approved."
                          : "Pull / merge request opening approved. Faultline will never merge it.",
                    },
                    "PATCH",
                  )
                }
              />
            </View>
          )}
        </Card>
      )}
    />
  );
}

export interface MobilePushControls {
  status: MobilePushStatus;
  preferences: MobileNotificationPreferences;
  busy: boolean;
  retry(): Promise<void>;
  updatePreferences(
    preferences: MobileNotificationPreferences,
  ): Promise<void>;
}

export function Configuration({
  client,
  dark,
  revision,
  onChanged,
  push,
  access,
}: ScreenProps & { push: MobilePushControls }) {
  const state = useRemote(() => client.configuration(), [revision]);
  const action = useMobileAction(onChanged);
  const desired = state.data;
  return (
    <ScrollView
      refreshControl={
        <RefreshControl refreshing={state.loading} onRefresh={state.reload} />
      }
      contentContainerStyle={styles.list}
    >
      <Header
        title="Configuration"
        subtitle="Tenant-authoritative desired state"
        dark={dark}
      />
      <MobileActionNotice controller={action} dark={dark} />
      {state.error && <Text style={styles.error}>{state.error}</Text>}
      {access.notificationsManage && (
        <NotificationPreferences
          action={action}
          dark={dark}
          push={push}
        />
      )}
      {desired?.configuration.monitorSources.map((source) => (
        <Card
          key={source.id}
          dark={dark}
          title={source.label}
          meta={`${source.adapterId} · ${source.environment}`}
          body={source.enabled ? "Enabled" : "Disabled"}
        >
          {(access.monitorConfigurationManage
            || access.commandsCreate) && (
          <View style={styles.actions}>
            {access.monitorConfigurationManage && (
            <Action
              label={source.enabled ? "Disable" : "Enable"}
              secondary
              disabled={action.busy}
              onPress={() =>
                void action.perform(
                  () => client.request("/api/configuration/sources", {
                    method: "PUT",
                    headers: { "if-match": desired.revisionId },
                    body: JSON.stringify({
                      ...source,
                      enabled: !source.enabled,
                    }),
                  }),
                  {
                    pending: source.enabled
                      ? "Disabling source…"
                      : "Enabling source…",
                    succeeded: source.enabled
                      ? "Source disabled."
                      : "Source enabled.",
                  },
                )
              }
            />
            )}
            {access.commandsCreate && source.monitorAgentIds.map((agentId) => (
              <React.Fragment key={agentId}>
                <Action
                  label="Pause"
                  secondary
                  disabled={action.busy}
                  onPress={() =>
                    void createSourceCommand(
                      client,
                      agentId,
                      source.id,
                      "monitor.source.pause",
                      desired,
                      action,
                    )
                  }
                />
                <Action
                  label="Resume"
                  disabled={action.busy}
                  onPress={() =>
                    void createSourceCommand(
                      client,
                      agentId,
                      source.id,
                      "monitor.source.resume",
                      desired,
                      action,
                    )
                  }
                />
              </React.Fragment>
            ))}
          </View>
          )}
        </Card>
      ))}
      {desired?.configuration.stations.map((station) => (
        <Card
          key={station.stationId}
          dark={dark}
          title={station.displayName}
          meta={`${station.rolloutRing} · ${station.maxConcurrentInvestigations} concurrent`}
          body={station.sourceFolders.join(" · ")}
        >
          {access.configurationManage && (
          <View style={styles.actions}>
            <Action
              secondary
              label="− Capacity"
              disabled={action.busy
                || station.maxConcurrentInvestigations <= 1}
              onPress={() =>
                void action.perform(
                  () => client.request("/api/configuration/stations", {
                    method: "PUT",
                    headers: { "if-match": desired.revisionId },
                    body: JSON.stringify({
                      ...station,
                      maxConcurrentInvestigations:
                        station.maxConcurrentInvestigations - 1,
                    }),
                  }),
                  {
                    pending: "Reducing station capacity…",
                    succeeded: "Station capacity reduced.",
                  },
                )
              }
            />
            <Action
              label="+ Capacity"
              disabled={action.busy
                || station.maxConcurrentInvestigations >= 32}
              onPress={() =>
                void action.perform(
                  () => client.request("/api/configuration/stations", {
                    method: "PUT",
                    headers: { "if-match": desired.revisionId },
                    body: JSON.stringify({
                      ...station,
                      maxConcurrentInvestigations:
                        station.maxConcurrentInvestigations + 1,
                    }),
                  }),
                  {
                    pending: "Increasing station capacity…",
                    succeeded: "Station capacity increased.",
                  },
                )
              }
            />
          </View>
          )}
        </Card>
      ))}
    </ScrollView>
  );
}

type ScreenProps = {
  client: BrokerClient;
  dark: boolean;
  revision: number;
  onChanged(): void;
  access: MobileControlAccess;
};
function useRemote<T>(
  load: () => Promise<T>,
  dependencies: React.DependencyList,
) {
  const [data, setData] = useState<T>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const reload = useCallback(() => {
    setLoading(true);
    load()
      .then((value) => {
        setData(value);
        setError(undefined);
      })
      .catch((caught) =>
        setError(caught instanceof Error ? caught.message : "Request failed"),
      )
      .finally(() => setLoading(false));
  }, dependencies);
  useEffect(reload, [reload]);
  return { data, loading, error, reload };
}
function Collection<T>({
  title,
  subtitle,
  dark,
  state,
  render,
  notice,
}: {
  title: string;
  subtitle: string;
  dark: boolean;
  state: { data?: T[]; loading: boolean; error?: string; reload(): void };
  render(item: T): React.ReactElement;
  notice?: React.ReactNode;
}) {
  return (
    <FlatList
      data={state.data ?? []}
      keyExtractor={(_, index) => String(index)}
      contentContainerStyle={styles.list}
      refreshControl={
        <RefreshControl refreshing={state.loading} onRefresh={state.reload} />
      }
      ListHeaderComponent={
        <View style={styles.stack}>
          <Header title={title} subtitle={subtitle} dark={dark} />
          {notice}
        </View>
      }
      ListEmptyComponent={
        state.loading ? (
          <ActivityIndicator />
        ) : (
          <Text
            style={
              state.error
                ? styles.error
                : [styles.copy, dark && styles.mutedDark]
            }
          >
            {state.error ?? "Nothing needs attention."}
          </Text>
        )
      }
      renderItem={({ item }) => render(item)}
    />
  );
}
function Header({
  title,
  subtitle,
  dark,
}: {
  title: string;
  subtitle: string;
  dark: boolean;
}) {
  return (
    <View style={styles.header}>
      <Text style={[styles.hero, dark && styles.textDark]}>{title}</Text>
      <Text style={[styles.copy, dark && styles.mutedDark]}>{subtitle}</Text>
    </View>
  );
}
function Card({
  dark,
  focused,
  title,
  meta,
  body,
  children,
}: {
  dark: boolean;
  focused?: boolean;
  title: string;
  meta: string;
  body?: string;
  children?: React.ReactNode;
}) {
  return (
    <View style={[styles.card, dark && styles.cardDark, focused && styles.cardFocused]}>
      <Text style={[styles.cardTitle, dark && styles.textDark]}>{title}</Text>
      <Text style={styles.meta}>{meta}</Text>
      {body && (
        <Text
          style={[styles.cardBody, dark && styles.mutedDark]}
          numberOfLines={4}
        >
          {body}
        </Text>
      )}
      {children}
    </View>
  );
}
export function Action({
  label,
  onPress,
  secondary,
  disabled,
}: {
  label: string;
  onPress(): void;
  secondary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        secondary && styles.buttonSecondary,
        disabled && styles.disabled,
        pressed && styles.pressed,
      ]}
    >
      <Text
        style={[styles.buttonText, secondary && styles.buttonTextSecondary]}
      >
        {label}
      </Text>
    </Pressable>
  );
}
export function Centered({
  dark,
  children,
}: {
  dark: boolean;
  children: React.ReactNode;
}) {
  return (
    <SafeAreaView style={[styles.safe, dark && styles.safeDark]}>
      <View style={styles.center}>{children}</View>
    </SafeAreaView>
  );
}

async function mutate(
  client: BrokerClient,
  path: string,
  body: object,
  action: MobileActionController,
  messages: {
    pending: string;
    succeeded: string;
  },
  method = "POST",
) {
  return action.perform(
    () => client.request(
      path,
      { method, body: JSON.stringify(body) },
    ),
    messages,
  );
}
async function resolveDuplicate(
  client: BrokerClient,
  jobId: string,
  decision: "novel" | "duplicate",
  selectedReference: ProviderObjectReference | undefined,
  action: MobileActionController,
) {
  return mutate(
    client,
    `/api/jobs/${jobId}/duplicate-resolution`,
    { decision, selectedReference },
    action,
    {
      pending: "Recording duplicate decision…",
      succeeded: decision === "novel"
        ? "The investigation was released for work."
        : "The investigation was linked to the existing tracker item.",
    },
  );
}
async function createSourceCommand(
  client: BrokerClient,
  agentId: string,
  sourceId: string,
  type: "monitor.source.pause" | "monitor.source.resume",
  desired: RepositoryDesiredState,
  action: MobileActionController,
) {
  return mutate(
    client,
    "/api/commands",
    {
      target: { kind: "agent", agentId },
      type,
      payload: { type, data: { sourceId } },
      policyRevisionId: desired.revisionId,
    },
    action,
    {
      pending: type.endsWith("pause")
        ? "Queueing source pause…"
        : "Queueing source resume…",
      succeeded: type.endsWith("pause")
        ? "Pause command queued."
        : "Resume command queued.",
    },
  );
}
function NotificationPreferences({
  action,
  dark,
  push,
}: {
  action: MobileActionController;
  dark: boolean;
  push: MobilePushControls;
}) {
  const toggle = async (
    key: keyof MobileNotificationPreferences,
  ) => {
    await action.perform(
      () => push.updatePreferences({
        ...push.preferences,
        [key]: !push.preferences[key],
      }),
      {
        pending: "Updating notification preferences…",
        succeeded: "Notification preferences updated.",
      },
    );
  };
  return (
    <Card
      dark={dark}
      title="Notifications"
      meta={`Push hints · ${push.status.state}`}
      body={push.status.message}
    >
      <View style={styles.stack}>
        {(Object.keys(push.preferences) as Array<
          keyof MobileNotificationPreferences
        >).map((key) => (
          <Action
            key={key}
            label={`${push.preferences[key] ? "On" : "Off"} · ${
              key === "agentHealth" ? "Agent health" : key
            }`}
            secondary
            disabled={push.busy || action.busy}
            onPress={() => void toggle(key)}
          />
        ))}
        {push.status.state !== "registered" && (
          <Action
            label="Retry push registration"
            disabled={push.busy || action.busy}
            onPress={() =>
              void action.perform(
                push.retry,
                {
                  pending: "Retrying notification registration…",
                  succeeded: "Notification registration checked.",
                },
              )
            }
          />
        )}
      </View>
    </Card>
  );
}

async function openProvider(url: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") throw new Error("Provider links must use HTTPS.");
  await Linking.openURL(parsed.toString());
}

export function mobileRouteTarget(route: string): DeepLinkTarget {
  const [section, id] = route.split("?")[0]!.split("/").filter(Boolean);
  if (section === "runs") return { tab: "Runs", id };
  if (section === "approvals") return { tab: "Approvals", id };
  if (section === "commands") return { tab: "Commands", id };
  if (section === "agents") return { tab: "Agents", id };
  if (section === "configuration") return { tab: "Config", id };
  return { tab: "Signals", id };
}

function commandTarget(command: CommandRecord): string {
  if (command.envelope.target.kind === "agent") return command.envelope.target.agentId;
  if (command.envelope.target.kind === "device") {
    return command.envelope.target.endpointId ?? command.envelope.target.deviceId;
  }
  return `${command.envelope.target.agentType ?? "any"} ${command.envelope.target.kind}`;
}

function prioritize<T>(items: T[] | undefined, focusedId: string | undefined, identify: (item: T) => string): T[] | undefined {
  if (!items || !focusedId) return items;
  return [...items].sort((left, right) => Number(identify(right) === focusedId) - Number(identify(left) === focusedId));
}
