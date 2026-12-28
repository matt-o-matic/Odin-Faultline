import type {
  EngineComplexity,
  EngineModelCapability,
  EngineRouteOverride,
  EngineRoutingObservation,
  EngineRoutingPolicy,
  EngineTaskKind,
} from "@faultline/contracts";
import { Bot, Image, Plug, Route, Wrench } from "lucide-react";
import { humanize, StateBadge } from "../../components/ui.js";
import { DEFAULT_DEVELOPER_ENGINE_ADAPTER_ID } from "./developer-routing-defaults.js";

const routeDefinitions: Array<{
  kind: EngineTaskKind;
  label: string;
  detail: string;
}> = [
  {
    kind: "nano-triage",
    label: "Crash classifier",
    detail: "Fast fatal/crash-like classification before deeper triage.",
  },
  {
    kind: "mini-triage",
    label: "First-occurrence triage",
    detail: "Severity, recovery, suppression, and likely user impact.",
  },
  {
    kind: "simple-fix",
    label: "Simple backend fix",
    detail: "Bounded text-only fixes; the least-cost eligible route is used.",
  },
  {
    kind: "complex-fix",
    label: "Complex fix",
    detail: "Broad or advanced changes that need a higher-capability route.",
  },
  {
    kind: "visual-validation",
    label: "Visual validation",
    detail: "UI and behavior checks that require image input.",
  },
];

export function EngineRoutingPolicyEditor({
  policy,
  observation,
  onChange,
}: {
  policy: EngineRoutingPolicy;
  observation?: EngineRoutingObservation;
  onChange(value: EngineRoutingPolicy): void;
}) {
  const models = observation?.catalogs.flatMap((catalog) => catalog.models) ?? [];
  return (
    <section className="detail-section engine-routing-editor">
      <h3>Model routing</h3>
      <div className="callout">
        <Route size={16} aria-hidden="true" />
        <p>
          Automatic routing chooses the least-expensive available model that
          the adapter recommends for the task. Explicit tenant model and
          reasoning choices override those defaults; concrete modality, tool,
          plugin, and selected-reasoning support still apply. Limits are
          display-only and never alter selection.
        </p>
      </div>
      {!observation && (
        <p className="prose">
          This station has not reported a model catalog yet. Automatic policy
          remains valid; exact custom routes are checked when the station applies
          this revision.
        </p>
      )}
      <div className="route-policy-list">
        {routeDefinitions.map((definition) => (
          <RoutePolicy
            key={definition.kind}
            definition={definition}
            value={policy.routes[definition.kind]}
            models={models}
            effective={observation?.effectiveRoutes.find((route) =>
              route.taskKind === definition.kind)}
            onChange={(route) => {
              const routes = { ...policy.routes };
              if (route && hasOverride(route)) routes[definition.kind] = route;
              else delete routes[definition.kind];
              onChange({ ...policy, routes });
            }}
          />
        ))}
      </div>
    </section>
  );
}

export function EngineEscalationEditor({
  policy,
  onChange,
}: {
  policy: EngineRoutingPolicy;
  onChange(value: EngineRoutingPolicy): void;
}) {
  return (
    <section className="detail-section routing-escalation">
      <h3>Escalation</h3>
      <p className="prose">
        When a run crosses one of these thresholds, Faultline hands it to a
        higher-capability route instead of finishing on the cheaper one.
      </p>
      <div className="field-grid">
        <label>
          Broad change threshold (files)
          <input
            type="number"
            min="2"
            max="1000"
            value={policy.escalation.broadChangeFileThreshold}
            onChange={(event) => onChange({
              ...policy,
              escalation: {
                ...policy.escalation,
                broadChangeFileThreshold: Number(event.target.value),
              },
            })}
          />
        </label>
        <label>
          Broad change threshold (lines)
          <input
            type="number"
            min="10"
            max="1000000"
            value={policy.escalation.broadChangeLineThreshold}
            onChange={(event) => onChange({
              ...policy,
              escalation: {
                ...policy.escalation,
                broadChangeLineThreshold: Number(event.target.value),
              },
            })}
          />
        </label>
        <label>
          Verification failures before handoff
          <input
            type="number"
            min="1"
            max="10"
            value={policy.escalation.verificationFailureThreshold}
            onChange={(event) => onChange({
              ...policy,
              escalation: {
                ...policy.escalation,
                verificationFailureThreshold: Number(event.target.value),
              },
            })}
          />
        </label>
      </div>
      <label className="binding-choice">
        <input
          type="checkbox"
          checked={policy.escalation.visualValidationForUiChanges}
          onChange={() => onChange({
            ...policy,
            escalation: {
              ...policy.escalation,
              visualValidationForUiChanges:
                !policy.escalation.visualValidationForUiChanges,
            },
          })}
        />
        <span>
          <strong>Require visual handoff for UI changes</strong>
          <small>
            Continue the same run and worktree with an image-capable route.
          </small>
        </span>
      </label>
    </section>
  );
}

export function EngineRoutingStatus({
  observation,
}: {
  observation?: EngineRoutingObservation;
}) {
  if (!observation) {
    return (
      <section className="detail-section">
        <h3>Effective model routes</h3>
        <p className="prose">The station has not reported routing metadata.</p>
      </section>
    );
  }
  return (
    <section className="detail-section">
      <h3>Effective model routes</h3>
      <div className="route-status-list">
        {routeDefinitions.map((definition) => {
          const route = observation.effectiveRoutes.find((candidate) =>
            candidate.taskKind === definition.kind);
          return (
            <article key={definition.kind}>
              <Route size={15} aria-hidden="true" />
              <span>
                <strong>{definition.label}</strong>
                <small>
                  {route?.modelId
                    ? `${route.adapterId} · ${route.modelId}${route.reasoningEffort ? ` · ${route.reasoningEffort}` : ""}${route.usagePoolId ? ` · ${route.usagePoolId}` : ""}`
                    : route?.unavailableReason ?? "Not reported"}
                </small>
              </span>
              <StateBadge state={route?.modelId ? "available" : "unavailable"} />
            </article>
          );
        })}
      </div>
    </section>
  );
}

function RoutePolicy({
  definition,
  value,
  models,
  effective,
  onChange,
}: {
  definition: (typeof routeDefinitions)[number];
  value?: EngineRouteOverride;
  models: EngineModelCapability[];
  effective?: EngineRoutingObservation["effectiveRoutes"][number];
  onChange(value?: EngineRouteOverride): void;
}) {
  const selectedModel = models.find((model) =>
    model.adapterId === value?.adapterId
    && model.modelId === value.modelId
    && (!value.accountId || model.accountId === value.accountId));
  const selection = selectedModel
    ? modelKey(selectedModel)
    : value?.adapterId || value?.accountId || value?.modelId
      ? "custom"
      : "automatic";
  const update = (next: EngineRouteOverride) => onChange(cleanOverride(next));
  const pluginText = value?.requiredPlugins?.join(", ") ?? "";
  const toolText = value?.requiredTools?.join(", ") ?? "";
  const requiresImages = definition.kind === "visual-validation"
    || value?.requiredInputModalities?.includes("image");
  const reasoningEfforts = [...new Set(models.flatMap((model) =>
    model.reasoningEfforts))].sort();
  return (
    <article className="route-policy">
      <header>
        <span className="route-policy-icon"><Bot size={16} aria-hidden="true" /></span>
        <span>
          <strong>{definition.label}</strong>
          <small>{definition.detail}</small>
        </span>
        <StateBadge state={effective?.modelId ? "available" : "unavailable"} />
      </header>
      <label>
        Preferred route
        <select
          value={selection}
          onChange={(event) => {
            if (event.target.value === "automatic") {
              update({
                ...value,
                adapterId: undefined,
                accountId: undefined,
                modelId: undefined,
              });
              return;
            }
            if (event.target.value === "custom") {
              update({
                ...value,
                adapterId: value?.adapterId
                  ?? models[0]?.adapterId
                  ?? DEFAULT_DEVELOPER_ENGINE_ADAPTER_ID,
              });
              return;
            }
            const [adapterId, accountId, modelId] =
              JSON.parse(event.target.value) as [string, string, string];
            update({ ...value, adapterId, accountId, modelId });
          }}
        >
          <option value="automatic">Automatic · least-cost capable</option>
          {models.map((model) => (
            <option
              key={modelKey(model)}
              value={modelKey(model)}
              disabled={!model.available}
            >
              {model.displayName ?? model.modelId} · {model.adapterId} · {humanize(model.costClass)}
            </option>
          ))}
          <option value="custom">Custom adapter / account / model…</option>
        </select>
      </label>
      {selection === "custom" && (
        <div className="field-grid">
          <label>
            Adapter
            <input
              value={value?.adapterId ?? ""}
              onChange={(event) => update({
                ...value,
                adapterId: event.target.value,
              })}
              placeholder="claude-code"
            />
          </label>
          <label>
            Account ID
            <input
              value={value?.accountId ?? ""}
              onChange={(event) => update({
                ...value,
                accountId: event.target.value,
              })}
              placeholder="Opaque station account ID"
            />
          </label>
          <label>
            Model
            <input
              value={value?.modelId ?? ""}
              onChange={(event) => update({
                ...value,
                modelId: event.target.value,
              })}
              placeholder="Model reported by adapter"
            />
          </label>
        </div>
      )}
      <details>
        <summary>Capability requirements</summary>
        <div className="route-requirements">
          <label>
            Required plugins
            <input
              value={pluginText}
              onChange={(event) => update({
                ...value,
                requiredPlugins: splitCapabilities(event.target.value),
              })}
              placeholder="reasoning.fable"
            />
          </label>
          <label>
            Required tools
            <input
              value={toolText}
              onChange={(event) => update({
                ...value,
                requiredTools: splitCapabilities(event.target.value),
              })}
              placeholder="repository.read, shell"
            />
          </label>
          <label>
            Minimum capability
            <select
              value={value?.minimumComplexity ?? ""}
              onChange={(event) => update({
                ...value,
                minimumComplexity:
                  (event.target.value || undefined) as EngineComplexity | undefined,
              })}
            >
              <option value="">Task default</option>
              <option value="lightweight">Lightweight</option>
              <option value="standard">Standard</option>
              <option value="advanced">Advanced</option>
            </select>
          </label>
          <label>
            Reasoning effort
            <select
              value={value?.reasoningEffort ?? ""}
              onChange={(event) => update({
                ...value,
                reasoningEffort: event.target.value || undefined,
              })}
            >
              <option value="">Adapter default</option>
              {reasoningEfforts.map((effort) => (
                <option key={effort} value={effort}>
                  {humanize(effort)}
                </option>
              ))}
            </select>
          </label>
          <label className="binding-choice">
            <input
              type="checkbox"
              checked={requiresImages}
              disabled={definition.kind === "visual-validation"}
              onChange={() => update({
                ...value,
                requiredInputModalities: requiresImages
                  ? ["text"]
                  : ["text", "image"],
              })}
            />
            <span>
              <strong>Image input required</strong>
              <small>Only models advertising image input remain eligible.</small>
            </span>
          </label>
        </div>
      </details>
      {selectedModel && <ModelCapabilities model={selectedModel} />}
      <p className="route-effective">
        <strong>Effective now:</strong>{" "}
        {effective?.modelId
          ? `${effective.adapterId}/${effective.modelId}${effective.reasoningEffort ? ` · ${effective.reasoningEffort}` : ""}`
          : effective?.unavailableReason ?? "Awaiting station catalog"}
      </p>
    </article>
  );
}

function ModelCapabilities({ model }: { model: EngineModelCapability }) {
  return (
    <div className="model-capabilities" aria-label="Selected model capabilities">
      <span><Image size={13} />{model.inputModalities.join(" + ")}</span>
      <span><Wrench size={13} />{humanize(model.maximumComplexity)}</span>
      <span><Route size={13} />{humanize(model.latencyClass)}</span>
      <span>
        <Bot size={13} />
        Auto: {model.automaticTaskKinds.length
          ? model.automaticTaskKinds.map(humanize).join(", ")
          : "manual only"}
      </span>
      {model.defaultReasoningEffort && (
        <span>
          <Route size={13} />
          Default: {humanize(model.defaultReasoningEffort)}
        </span>
      )}
      {model.plugins.map((plugin) => (
        <span key={plugin}><Plug size={13} />{plugin}</span>
      ))}
      {model.plugins.length === 0 && <span><Plug size={13} />No plugins</span>}
    </div>
  );
}

function modelKey(model: EngineModelCapability): string {
  return JSON.stringify([model.adapterId, model.accountId, model.modelId]);
}

function splitCapabilities(value: string): string[] {
  return [...new Set(value.split(/[\r\n,]/)
    .map((part) => part.trim())
    .filter(Boolean))];
}

function cleanOverride(value: EngineRouteOverride): EngineRouteOverride {
  return {
    ...(value.adapterId?.trim() ? { adapterId: value.adapterId.trim() } : {}),
    ...(value.accountId?.trim() ? { accountId: value.accountId.trim() } : {}),
    ...(value.modelId?.trim() ? { modelId: value.modelId.trim() } : {}),
    ...(value.requiredInputModalities?.length
      ? { requiredInputModalities: value.requiredInputModalities }
      : {}),
    ...(value.requiredTools?.length ? { requiredTools: value.requiredTools } : {}),
    ...(value.requiredPlugins?.length
      ? { requiredPlugins: value.requiredPlugins }
      : {}),
    ...(value.minimumComplexity
      ? { minimumComplexity: value.minimumComplexity }
      : {}),
    ...(value.reasoningEffort
      ? { reasoningEffort: value.reasoningEffort }
      : {}),
  };
}

function hasOverride(value: EngineRouteOverride): boolean {
  return Object.keys(cleanOverride(value)).length > 0;
}
