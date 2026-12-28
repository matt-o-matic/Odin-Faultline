import {
  EngineModelCatalogSchema,
  EngineRouteEventSchema,
  EngineRouteRequirementSchema,
  EngineRouteSelectionSchema,
  EngineRoutingObservationSchema,
  EngineRoutingPolicySchema,
  redactCredentials,
  type DuplicateClassificationResult,
  type EngineAdapter,
  type EngineClassificationResult,
  type EngineComplexity,
  type EngineHandoffReason,
  type EngineModelCapability,
  type EngineModelCatalog,
  type EngineRouteEvent,
  type EngineRouteRequirement,
  type EngineRouteSelection,
  type EngineRoutingObservation,
  type EngineRoutingPolicy,
  type EngineRunRequest,
  type EngineRunResult,
  type EngineTaskKind,
  type TriageTask,
  type TriagePolicy,
  type T3SessionReference,
  type VerificationResult,
  type WorktreeManifest,
} from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import { failOpenDuplicateClassification } from "./duplicate-classification-support.js";
import {
  catalogEligibleForNewWork,
  initialCatalog,
  safeFailure,
  unavailableCatalog,
} from "./engine-catalog-health.js";
export { LAST_KNOWN_GOOD_CATALOG_TTL_MS } from "./engine-catalog-health.js";

const complexityRank: Record<EngineComplexity, number> = {
  lightweight: 0,
  standard: 1,
  advanced: 2,
};
const costRank = { lowest: 0, low: 1, standard: 2, premium: 3 } as const;
const latencyRank = { instant: 0, fast: 1, standard: 2 } as const;

export interface RoutedClassification {
  adapter: EngineAdapter;
  route: EngineRouteSelection;
  event: EngineRouteEvent;
  result: EngineClassificationResult;
}

export interface RoutedEngineRun {
  adapter: EngineAdapter;
  route: EngineRouteSelection;
  event: EngineRouteEvent;
  result: EngineRunResult;
}

export interface RoutedEngineRequest extends EngineRunRequest {
  onRouteSelected?: (event: EngineRouteEvent) => void | Promise<void>;
}

export interface EngineHandoffState {
  baselineRevision: string;
  manifest: WorktreeManifest;
  manifestSha256?: string;
  patchSha256?: string;
  verificationSummary?: string;
  verification?: VerificationResult;
}

export class StationEngineRouter {
  private policy = EngineRoutingPolicySchema.parse({});
  private triagePolicy: Pick<
    TriagePolicy,
    "nanoClassTier" | "miniClassTier"
  > = {
    nanoClassTier: "nano-class",
    miniClassTier: "mini-class",
  };
  private readonly adapters = new Map<string, EngineAdapter>();
  private readonly catalogs = new Map<string, EngineModelCatalog>();

  constructor(adapters: Iterable<EngineAdapter>) {
    for (const adapter of adapters) {
      if (this.adapters.has(adapter.id)) {
        throw new Error(`Duplicate engine adapter ${adapter.id}.`);
      }
      this.adapters.set(adapter.id, adapter);
      this.catalogs.set(adapter.id, initialCatalog(adapter));
    }
    if (!this.adapters.size) throw new Error("The engine router has no adapters.");
  }

  configure(policy: EngineRoutingPolicy | undefined): void {
    this.policy = EngineRoutingPolicySchema.parse(policy ?? {});
  }

  configureClassification(
    policy: Pick<TriagePolicy, "nanoClassTier" | "miniClassTier">,
  ): void {
    this.triagePolicy = {
      nanoClassTier: policy.nanoClassTier,
      miniClassTier: policy.miniClassTier,
    };
  }

  routingPolicy(): EngineRoutingPolicy {
    return this.policy;
  }

  async validatePolicy(
    policy: EngineRoutingPolicy | undefined,
    settings?: EngineRunRequest["settings"],
  ): Promise<void> {
    const parsed = EngineRoutingPolicySchema.parse(policy ?? {});
    const configured = ([
      "nano-triage",
      "mini-triage",
      "duplicate-classification",
      "simple-fix",
      "complex-fix",
      "visual-validation",
    ] as EngineTaskKind[]).filter((taskKind) =>
      Boolean(parsed.routes[taskKind])
      || Boolean(settings?.model && !isClassificationKind(taskKind)));
    if (!configured.length) return;
    await this.refreshCatalogs();
    for (const taskKind of configured) {
      selectEngineRoute(
        this.catalogList(),
        routeRequirement(
          taskKind,
          {
            ...(isClassificationKind(taskKind)
              ? this.classificationOverride(taskKind)
              : this.adapters.has("t3") ? { adapterId: "t3" } : {}),
            reason: "Validate the desired engine route before activation.",
          },
          isClassificationKind(taskKind)
            ? policyWithoutRoute(parsed, taskKind)
            : parsed,
          isClassificationKind(taskKind) ? undefined : settings,
        ),
      );
    }
  }

  async refreshCatalogs(): Promise<EngineModelCatalog[]> {
    const catalogs = await Promise.all(
      [...this.adapters.values()].map(async (adapter) => {
        try {
          if (!adapter.refreshModelCatalog) {
            throw new Error(
              `Engine adapter ${adapter.id} does not expose model routing metadata.`,
            );
          }
          return EngineModelCatalogSchema.parse(
            await adapter.refreshModelCatalog(),
          );
        } catch (error) {
          const previous = this.catalogs.get(adapter.id);
          if (
            previous?.availability === "available"
            && previous.models.length > 0
          ) {
            const staleSince = previous.staleSince ?? new Date().toISOString();
            return EngineModelCatalogSchema.parse({
              ...previous,
              staleSince,
              unavailableReason:
                `Last-known-good catalog from ${previous.observedAt}; refresh failed: ${safeFailure(error)}`
                  .slice(0, 1_000),
            });
          }
          return unavailableCatalog(adapter.id, safeFailure(error));
        }
      }),
    );
    for (const catalog of catalogs) {
      this.catalogs.set(catalog.adapterId, catalog);
    }
    return catalogs;
  }

  catalogList(): EngineModelCatalog[] {
    return [...this.catalogs.values()].map((catalog) =>
      EngineModelCatalogSchema.parse(catalog));
  }

  accountReports() {
    return [...this.adapters.values()].map((adapter) =>
      adapter.accountReport());
  }

  async refreshAccounts(adapterId?: string) {
    const adapters = adapterId
      ? [this.requireAdapter(adapterId)]
      : [...this.adapters.values()];
    return Promise.all(adapters.map((adapter) => adapter.refreshAccounts()));
  }

  async linkAccount(adapterId: string) {
    const adapter = this.requireAdapter(adapterId);
    if (!adapter.linkAccount) {
      return {
        started: false,
        instructions:
          `${adapter.id} does not expose a local account-link flow.`,
      };
    }
    return adapter.linkAccount();
  }

  async watchAccountChanges(onChange: () => void) {
    const stops = await Promise.all(
      [...this.adapters.values()].map(async (adapter) => {
        if (!adapter.watchAccountChanges) return undefined;
        try {
          return await adapter.watchAccountChanges(onChange);
        } catch {
          return undefined;
        }
      }),
    );
    return () => {
      for (const stop of stops) stop?.();
    };
  }

  async select(
    taskKind: EngineTaskKind,
    input: Partial<Omit<
      EngineRouteRequirement,
      "taskKind" | "reason"
    >> & { reason: string },
    settings?: EngineRunRequest["settings"],
  ): Promise<EngineRouteSelection> {
    const classification = isClassificationKind(taskKind);
    const requirement = routeRequirement(
      taskKind,
      {
        ...(!classification && this.adapters.has("t3") && !input.adapterId
          ? { adapterId: "t3" }
          : {}),
        ...input,
        ...(classification ? this.classificationOverride(taskKind) : {}),
      },
      classification ? policyWithoutRoute(this.policy, taskKind) : this.policy,
      classification ? undefined : settings,
    );
    const requestedCatalog = requirement.adapterId
      ? this.catalogs.get(requirement.adapterId)
      : undefined;
    if ((requirement.adapterId
        && !catalogEligibleForNewWork(requestedCatalog))
      || (!requirement.adapterId
        && ![...this.catalogs.values()].some(
          (catalog) => catalogEligibleForNewWork(catalog),
        ))) {
      await this.refreshCatalogs();
    }
    return selectEngineRoute(this.catalogList(), requirement);
  }

  async classify(
    task: TriageTask,
    signal?: AbortSignal,
  ): Promise<RoutedClassification> {
    const taskKind = task.includeMini ? "mini-triage" : "nano-triage";
    const classificationOverride = this.classificationOverride(taskKind);
    const route = await this.select(taskKind, {
      ...classificationOverride,
      reason: task.includeMini
        ? "First-occurrence triage requires fatal classification and a lightweight impact assessment."
        : "Fatal or crash-like classification requires a lightweight text route.",
    });
    const adapter = this.requireAdapter(route.adapterId);
    if (!hasActiveAccount(adapter, route.accountId)) {
      throw new Error(
        "The selected engine account is no longer active before triage.",
      );
    }
    const result = await adapter.classify(task, signal, route);
    if (result.nano.resolvedModel !== route.modelId
      || (result.mini && result.mini.resolvedModel !== route.modelId)) {
      throw new Error(
        "The engine classifier reported a model other than the selected route.",
      );
    }
    return {
      adapter,
      route,
      result,
      event: routeEvent(task.id, route),
    };
  }

  /**
   * Routes and runs a semantic duplicate classification. Unlike
   * classify(), routing failure is not an error: with no eligible
   * route or an engine without the capability the result is the
   * recorded fail-open verdict, so duplicate handling never blocks
   * triage. An untrustworthy result (wrong model or account drift)
   * still throws so the caller can fail open with the reason.
   */
  async classifyDuplicate(
    task: TriageTask,
    signal?: AbortSignal,
  ): Promise<DuplicateClassificationResult> {
    let route: EngineRouteSelection;
    try {
      route = await this.select("duplicate-classification", {
        reason:
          "Semantic duplicate classification requires a low-cost text route at the highest advertised effort.",
      });
    } catch (error) {
      return failOpenDuplicateClassification(
        error instanceof Error
          ? `No eligible duplicate-classification route: ${error.message}`
          : "No eligible duplicate-classification route is available.",
      );
    }
    const adapter = this.requireAdapter(route.adapterId);
    if (!adapter.classifyDuplicate) {
      return failOpenDuplicateClassification(
        `Engine ${adapter.id} does not support duplicate classification.`,
      );
    }
    let result: DuplicateClassificationResult;
    try {
      result = await adapter.classifyDuplicate(task, signal, route);
    } catch (error) {
      return failOpenDuplicateClassification(
        error instanceof Error
          ? `Duplicate classification failed: ${error.message}`
          : "Duplicate classification failed.",
      );
    }
    if (result.modelId && result.modelId !== route.modelId) {
      return failOpenDuplicateClassification(
        "The duplicate classifier reported a model other than the selected route.",
      );
    }
    if (!hasActiveAccount(adapter, route.accountId)) {
      return failOpenDuplicateClassification(
        "The active engine account changed during duplicate classification.",
      );
    }
    return result;
  }

  async run(
    request: RoutedEngineRequest,
    taskKind: EngineTaskKind = "simple-fix",
    input: Partial<Omit<
      EngineRouteRequirement,
      "taskKind" | "reason"
    >> & { reason?: string } = {},
  ): Promise<RoutedEngineRun> {
    const runId = request.runId ?? request.incident.id;
    const route = await this.select(taskKind, {
      ...input,
      ...(request.imageAttachments?.length
        ? { requiredInputModalities: union(input.requiredInputModalities, ["text", "image"]) }
        : {}),
      reason: input.reason
        ?? "Start with the least-expensive eligible coding route.",
    }, request.settings);
    const adapter = this.requireAdapter(route.adapterId);
    const event = routeEvent(runId, route);
    await request.onRouteSelected?.(event);
    await request.onAdapterSelected?.(adapter);
    const result = await adapter.run(routedRequest(request, route));
    return {
      adapter,
      route,
      result,
      event: { ...event, engineSessionId: result.sessionId },
    };
  }

  async handoff(
    request: RoutedEngineRequest,
    prior: RoutedEngineRun,
    reason: EngineHandoffReason,
    state: EngineHandoffState,
  ): Promise<RoutedEngineRun> {
    const runId = request.runId ?? request.incident.id;
    const visual = reason === "visual-validation-required";
    const taskKind: EngineTaskKind = visual
      ? "visual-validation"
      : "complex-fix";
    const route = await this.select(taskKind, {
      requiredInputModalities: visual || request.imageAttachments?.length ? ["text", "image"] : ["text"],
      minimumComplexity: visual ? "standard" : "advanced",
      reason: handoffSelectionReason(reason),
    }, request.settings?.model === prior.route.modelId
      ? { ...request.settings, model: undefined, reasoningEffort: undefined }
      : request.settings);
    if (route.selectionId === prior.route.selectionId) {
      throw new Error("Engine handoff did not produce a new route selection.");
    }
    const adapter = this.requireAdapter(route.adapterId);
    const handoff = {
      priorRoute: prior.route,
      reason,
      priorSummary: prior.result.finalResponse,
      manifest: state.manifest,
      patchSha256: state.patchSha256
        ?? "0".repeat(64),
      verification: state.verification,
    } satisfies NonNullable<EngineRunRequest["handoff"]>;
    const routed = routedRequest(request, route, handoff);
    const event = routeEvent(runId, route, prior.route, reason, state);
    await request.onRouteSelected?.(event);
    await request.onAdapterSelected?.(adapter);
    const result = adapter.id === prior.adapter.id
        && route.accountId === prior.route.accountId
      && adapter.supportsSessionResume === true
      && adapter.supportsRouteHandoffResume !== false
        && adapter.resume
        && prior.result.sessionId
      ? await adapter.resume(routed, {
          sessionId: prior.result.sessionId,
          message: handoffContinuationMessage(prior, route, reason, state),
        })
      : await adapter.run(routed);
    return {
      adapter,
      route,
      result,
      event: { ...event, engineSessionId: result.sessionId },
    };
  }

  async resume(
    request: RoutedEngineRequest,
    event: EngineRouteEvent | undefined,
    sessionId: string,
    message: string,
    cursor?: number,
    t3Session?: T3SessionReference,
  ): Promise<RoutedEngineRun> {
    const resolvedEvent = event ?? await this.recoverRetainedRoute(
      request,
      sessionId,
      t3Session,
    );
    const route = resolvedEvent.selection;
    const adapter = this.requireAdapter(route.adapterId);
    if (!adapter.resume) {
      throw new Error(
        `Engine adapter ${adapter.id} cannot resume persistent sessions.`,
      );
    }
    await request.onRouteSelected?.(resolvedEvent);
    await request.onAdapterSelected?.(adapter);
    const result = await adapter.resume(
      routedRequest(request, route),
      {
        sessionId,
        message,
        ...(cursor !== undefined ? { cursor } : {}),
        ...(t3Session ? { t3Session } : {}),
      },
    );
    if (result.sessionId !== sessionId) {
      throw new Error("The resumed engine returned a different session.");
    }
    return { adapter, route, result, event: resolvedEvent };
  }

  async recoverRetainedSelection(
    session: T3SessionReference,
  ): Promise<EngineRouteSelection> {
    const requirement = routeRequirement(
      "simple-fix",
      {
        adapterId: session.adapterId,
        accountId: session.accountId,
        modelId: session.modelId,
        reasoningEffort: session.reasoningEffort,
        reason: "Recover the exact provider/model route retained by the T3 session.",
      },
      EngineRoutingPolicySchema.parse({}),
    );
    const selectRetainedRoute = () => selectEngineRoute(
      this.catalogList(),
      requirement,
      undefined,
      { allowExpiredLastKnownGood: true },
    );
    let route: EngineRouteSelection;
    try {
      route = selectRetainedRoute();
    } catch {
      await this.refreshCatalogs();
      try {
        route = selectRetainedRoute();
      } catch (error) {
        throw new Error(
          `The retained engine route ${session.adapterId}/${session.accountId}/${session.modelId} is no longer available. ${safeFailure(error)}`,
        );
      }
    }
    return EngineRouteSelectionSchema.parse({
      ...route,
      selectionId: session.routeSelectionId,
      reason: `${route.reason} Recovered from retained T3 session lineage.`,
    });
  }

  private async recoverRetainedRoute(
    request: EngineRunRequest,
    sessionId: string,
    session: T3SessionReference | undefined,
  ): Promise<EngineRouteEvent> {
    if (!session) {
      throw new Error(
        "The retained engine session is missing its exact provider/model route lineage.",
      );
    }
    const route = await this.recoverRetainedSelection(session);
    return routeEvent(
      request.runId ?? request.incident.id,
      route,
      undefined,
      undefined,
      undefined,
      sessionId,
    );
  }

  observation(): EngineRoutingObservation {
    const observedAt = new Date().toISOString();
    const catalogs = this.catalogList();
    return EngineRoutingObservationSchema.parse({
      observedAt,
      catalogs: catalogs.map((catalog) => ({
        adapterId: catalog.adapterId,
        accountId: catalog.accountId,
        availability: catalog.availability,
        modelCount: catalog.models.filter((model) => model.available).length,
        unavailableReason: catalog.unavailableReason,
        failureKind: catalog.failureKind,
        staleSince: catalog.staleSince,
        models: catalog.models,
      })),
      effectiveRoutes: [
        "nano-triage",
        "mini-triage",
        "duplicate-classification",
        "simple-fix",
        "complex-fix",
        "visual-validation",
      ].map((taskKind) => {
        try {
          const selection = selectEngineRoute(
            catalogs,
            routeRequirement(
              taskKind as EngineTaskKind,
                {
                  ...(isClassificationKind(taskKind as EngineTaskKind)
                    ? this.classificationOverride(taskKind as EngineTaskKind)
                    : this.adapters.has("t3") ? { adapterId: "t3" } : {}),
                  reason: "Effective route projected from current desired state.",
              },
              isClassificationKind(taskKind as EngineTaskKind)
                ? policyWithoutRoute(this.policy, taskKind as EngineTaskKind)
                : this.policy,
            ),
          );
          return {
            taskKind,
            adapterId: selection.adapterId,
            accountId: selection.accountId,
            modelId: selection.modelId,
            usagePoolId: selection.usagePoolId,
            reasoningEffort: selection.reasoningEffort,
            reason: selection.reason,
          };
        } catch (error) {
          return {
            taskKind,
            unavailableReason: safeFailure(error),
          };
        }
      }),
    });
  }

  private requireAdapter(adapterId: string): EngineAdapter {
    const adapter = this.adapters.get(adapterId);
    if (!adapter) {
      throw new Error(`Selected engine adapter ${adapterId} is unavailable.`);
    }
    return adapter;
  }

  private classificationOverride(taskKind: EngineTaskKind): {
    adapterId?: string;
    modelId?: string;
  } {
    if (!isClassificationKind(taskKind)) {
      return {};
    }
    const configuredTier = taskKind === "nano-triage"
      ? this.triagePolicy.nanoClassTier
      : this.triagePolicy.miniClassTier;
    if (configuredTier === (taskKind === "nano-triage" ? "nano-class" : "mini-class")
      || configuredTier.toLowerCase().includes("spark")) {
      return { adapterId: "codex" };
    }
    return {
      adapterId: "codex",
      modelId: configuredTier,
    };
  }
}

function policyWithoutRoute(
  policy: EngineRoutingPolicy,
  taskKind: EngineTaskKind,
): EngineRoutingPolicy {
  const routes = { ...policy.routes };
  delete routes[taskKind];
  return { ...policy, routes };
}

function handoffContinuationMessage(
  prior: RoutedEngineRun,
  route: EngineRouteSelection,
  reason: EngineHandoffReason,
  state: EngineHandoffState,
): string {
  const files = state.manifest.files
    .slice(0, 100)
    .map((file) => `- ${JSON.stringify(file.path)} (${file.state})`)
    .join("\n") || "- No changed files were recorded.";
  return redactCredentials([
    "Continue this routed handoff in the same persistent task and worktree.",
    "Do not restart completed investigation work.",
    `Reason: ${reason}`,
    `Route: ${prior.route.adapterId}/${prior.route.modelId} -> ${route.adapterId}/${route.modelId}`,
    `Patch SHA-256: ${state.patchSha256 ?? "not recorded"}`,
    `Verification: ${state.verificationSummary ?? "not run"}`,
    `Prior result:\n${prior.result.finalResponse.slice(0, 2_000)}`,
    `Existing files:\n${files}`,
  ].join("\n")).slice(0, 4_000);
}

export function routeRequirement(
  taskKind: EngineTaskKind,
  input: Partial<Omit<
    EngineRouteRequirement,
    "taskKind" | "reason"
  >> & { reason: string },
  policy: EngineRoutingPolicy,
  settings?: EngineRunRequest["settings"],
): EngineRouteRequirement {
  const defaults = defaultRequirement(taskKind);
  // A per-run model selection supersedes the policy route wholesale:
  // a route's reasoning effort is tuned to its own model and must not
  // leak onto a different launch-selected model.
  const override = settings?.model ? undefined : policy.routes[taskKind];
  return EngineRouteRequirementSchema.parse({
    ...defaults,
    ...input,
    taskKind,
    adapterId: settings?.adapterId
      ?? override?.adapterId
      ?? input.adapterId,
    accountId: settings?.accountId
      ?? override?.accountId
      ?? input.accountId,
    modelId: settings?.model
      ?? override?.modelId
      ?? input.modelId,
    requiredInputModalities: union(
      defaults.requiredInputModalities,
      override?.requiredInputModalities,
      input.requiredInputModalities,
    ),
    requiredTools: union(
      defaults.requiredTools,
      override?.requiredTools,
      input.requiredTools,
    ),
    requiredPlugins: union(
      defaults.requiredPlugins,
      override?.requiredPlugins,
      input.requiredPlugins,
    ),
    reasoningEffort: settings?.reasoningEffort
      ?? override?.reasoningEffort
      ?? input.reasoningEffort,
    minimumComplexity: highestComplexity(
      defaults.minimumComplexity,
      override?.minimumComplexity,
      input.minimumComplexity,
    ),
    reason: input.reason,
  });
}

export function selectEngineRoute(
  catalogs: EngineModelCatalog[],
  requirement: EngineRouteRequirement,
  now = new Date().toISOString(),
  options: { allowExpiredLastKnownGood?: boolean } = {},
): EngineRouteSelection {
  const models = catalogs.flatMap((catalog) =>
    catalog.availability === "available"
      && (options.allowExpiredLastKnownGood
        || catalogEligibleForNewWork(catalog, now))
      ? catalog.models
      : []);
  const exact = requirement.modelId
    ? models.find((model) =>
      model.adapterId === requirement.adapterId
      && (!requirement.accountId
        || model.accountId === requirement.accountId)
      && model.modelId === requirement.modelId)
    : undefined;
  if (requirement.modelId && !exact) {
    throw new Error(
      `Configured model ${requirement.adapterId}/${requirement.modelId} is not available to the active engine account.`,
    );
  }
  const candidates = (exact ? [exact] : models)
    .filter((model) =>
      (!requirement.adapterId || model.adapterId === requirement.adapterId)
      && (!requirement.accountId || model.accountId === requirement.accountId)
      && modelEligible(model, requirement, !exact))
    .sort(compareModels);
  const selected = candidates[0];
  if (!selected) {
    throw new Error(noEligibleRouteReason(catalogs, requirement, exact));
  }
  // Duplicate classification always runs the selected low-cost model at
  // the highest reasoning effort it actually advertises; other tasks
  // keep the model's own default when no explicit effort is required.
  const resolvedEffort = requirement.reasoningEffort
    ?? (requirement.taskKind === "duplicate-classification"
      ? highestAdvertisedEffort(selected) ?? selected.defaultReasoningEffort
      : selected.defaultReasoningEffort);
  return EngineRouteSelectionSchema.parse({
    selectionId: `route_${randomUUID()}`,
    selectedAt: now,
    taskKind: requirement.taskKind,
    adapterId: selected.adapterId,
    accountId: selected.accountId,
    modelId: selected.modelId,
    usagePoolId: selected.usagePoolId,
    reasoningEffort: resolvedEffort,
    requirement,
    advertised: {
      inputModalities: selected.inputModalities,
      tools: selected.tools,
      plugins: selected.plugins,
      maximumComplexity: selected.maximumComplexity,
      automaticTaskKinds: selected.automaticTaskKinds,
      defaultReasoningEffort: selected.defaultReasoningEffort,
    },
    reason: [
      requirement.reason,
      exact
        ? `Selected explicit tenant override ${selected.adapterId}/${selected.modelId}.`
        : `Selected ${selected.adapterId}/${selected.modelId} as the least-expensive adapter-preferred route (${selected.costClass} cost, ${selected.latencyClass} latency).`,
      `Reasoning effort is ${resolvedEffort ?? "the engine default"}.`,
    ].join(" "),
  });
}

const effortRank: Record<string, number> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
};

function highestAdvertisedEffort(
  model: EngineModelCapability,
): string | undefined {
  return [...model.reasoningEfforts]
    .filter((effort) => effort in effortRank)
    .sort((left, right) => (effortRank[left] ?? -1) - (effortRank[right] ?? -1))
    .at(-1);
}

function modelEligible(
  model: EngineModelCapability,
  requirement: EngineRouteRequirement,
  applyAutomaticPreference: boolean,
): boolean {
  return model.available
    && (!applyAutomaticPreference
      || model.automaticTaskKinds.includes(requirement.taskKind))
    && (!applyAutomaticPreference
      || complexityRank[model.maximumComplexity]
        >= complexityRank[requirement.minimumComplexity])
    && includes(model.inputModalities, requirement.requiredInputModalities)
    && includes(model.tools, requirement.requiredTools)
    && includes(model.plugins, requirement.requiredPlugins)
    && (!requirement.reasoningEffort
      || model.reasoningEfforts.length === 0
      || model.reasoningEfforts.includes(requirement.reasoningEffort));
}

function compareModels(
  left: EngineModelCapability,
  right: EngineModelCapability,
): number {
  return costRank[left.costClass] - costRank[right.costClass]
    || latencyRank[left.latencyClass] - latencyRank[right.latencyClass]
    || complexityRank[left.maximumComplexity]
      - complexityRank[right.maximumComplexity]
    || left.adapterId.localeCompare(right.adapterId)
    || left.modelId.localeCompare(right.modelId);
}

function defaultRequirement(
  taskKind: EngineTaskKind,
): Omit<EngineRouteRequirement, "reason"> {
  const codingTools = ["repository.read", "repository.edit", "shell"];
  if (
    taskKind === "nano-triage"
    || taskKind === "mini-triage"
    || taskKind === "duplicate-classification"
  ) {
    // Lightweight text-only classification: no repository tools and no
    // coding complexity, so low-cost text models are eligible.
    return {
      taskKind,
      requiredInputModalities: ["text"],
      requiredTools: [],
      requiredPlugins: [],
      minimumComplexity: "lightweight",
    };
  }
  if (taskKind === "visual-validation") {
    return {
      taskKind,
      requiredInputModalities: ["text", "image"],
      requiredTools: ["repository.read"],
      requiredPlugins: [],
      minimumComplexity: "standard",
    };
  }
  return {
    taskKind,
    requiredInputModalities: ["text"],
    requiredTools: codingTools,
    requiredPlugins: [],
    minimumComplexity: taskKind === "complex-fix" ? "advanced" : "standard",
  };
}

function isClassificationKind(taskKind: EngineTaskKind): boolean {
  return taskKind.endsWith("triage")
    || taskKind === "duplicate-classification";
}

function routeEvent(
  runId: string,
  selection: EngineRouteSelection,
  prior?: EngineRouteSelection,
  handoffReason?: EngineHandoffReason,
  state?: EngineHandoffState,
  engineSessionId?: string,
): EngineRouteEvent {
  return EngineRouteEventSchema.parse({
    eventId: `routeevt_${randomUUID()}`,
    occurredAt: selection.selectedAt,
    runId,
    engineSessionId,
    kind: prior ? "handoff" : "selection",
    selection,
    priorSelectionId: prior?.selectionId,
    handoffReason,
    worktreeState: state
      ? {
          baselineRevision: state.baselineRevision,
          manifestSha256: state.manifestSha256,
          patchSha256: state.patchSha256,
          verificationSummary: state.verificationSummary,
        }
      : undefined,
  });
}

function routedRequest(
  request: EngineRunRequest,
  route: EngineRouteSelection,
  handoff?: EngineRunRequest["handoff"],
): EngineRunRequest {
  return {
    ...request,
    route,
    handoff,
    settings: {
      adapterId: route.adapterId,
      accountId: route.accountId,
      sandboxMode: route.taskKind === "visual-validation"
        ? "read-only"
        : request.settings?.sandboxMode ?? "workspace-write",
      approvalPolicy: request.settings?.approvalPolicy ?? "never",
      networkAccessEnabled: request.settings?.networkAccessEnabled ?? false,
      model: route.modelId,
    },
  };
}

function hasActiveAccount(adapter: EngineAdapter, accountId: string): boolean {
  return adapter.accountReport().accounts.some((account) =>
    account.id === accountId && account.active && account.authenticated);
}

function includes<T>(available: T[], required: T[]): boolean {
  const values = new Set(available);
  return required.every((value) => values.has(value));
}

function union<T>(...values: Array<T[] | undefined>): T[] {
  return [...new Set(values.flatMap((value) => value ?? []))];
}

function highestComplexity(
  ...values: Array<EngineComplexity | undefined>
): EngineComplexity {
  return values.filter((value): value is EngineComplexity => Boolean(value))
    .sort((left, right) =>
      complexityRank[right] - complexityRank[left])[0] ?? "lightweight";
}

function noEligibleRouteReason(
  catalogs: EngineModelCatalog[],
  requirement: EngineRouteRequirement,
  exact?: EngineModelCapability,
): string {
  if (exact) {
    return `Configured model ${exact.adapterId}/${exact.modelId} lacks one or more required modalities, tools, plugins, or reasoning capabilities.`;
  }
  const unavailable = catalogs
    .filter((catalog) => catalog.availability === "unavailable")
    .map((catalog) => `${catalog.adapterId}: ${catalog.unavailableReason}`)
    .join("; ");
  return [
    `No engine model is eligible for ${requirement.taskKind}.`,
    unavailable || "Available models are not preferred for this automatic task or lack a required modality, tool, plugin, complexity, or reasoning capability.",
  ].join(" ");
}

function handoffSelectionReason(reason: EngineHandoffReason): string {
  switch (reason) {
    case "visual-validation-required":
      return "The existing change requires visual inspection by an image-capable route.";
    case "change-became-broad":
      return "The existing worktree change crossed the configured breadth threshold.";
    case "verification-failed":
      return "Independent verification failed and the existing worktree requires a more capable repair route.";
    case "required-capability-unavailable":
      return "The initial route lacked a capability required to finish the task.";
    case "manual-policy":
      return "Desired state requires a higher-capability handoff.";
  }
}
