import type {
  InvestigationLaunchOptions,
  InvestigationLaunchRequest,
} from "@faultline/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchInvestigationLaunchOptions } from "../investigation-launch-api.js";
import { useSystem } from "../system.js";
import { T3RecoveryPanel } from "./T3RecoveryPanel.js";

export function useInvestigationLaunchFields(
  open: boolean,
  incidentId: string,
  jobId?: string,
) {
  const { revisions } = useSystem();
  const observedDeviceRevision = useRef(revisions.devices);
  const [options, setOptions] = useState<InvestigationLaunchOptions>();
  const [repositorySlug, setRepositorySlug] = useState("");
  const [modelKey, setModelKey] = useState("");
  const [effort, setEffort] = useState("");
  const [autoBabysitPr, setAutoBabysitPr] = useState(true);
  const [routeTouched, setRouteTouched] = useState(false);
  const [routeNotice, setRouteNotice] = useState<string>();
  const [recommendationApplied, setRecommendationApplied] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setOptions(undefined);
    setRepositorySlug("");
    setModelKey("");
    setEffort("");
    setAutoBabysitPr(true);
    setRouteTouched(false);
    setRouteNotice(undefined);
    setRecommendationApplied(false);
    setError(undefined);
    void fetchInvestigationLaunchOptions(incidentId, jobId)
      .then((value) => {
        if (cancelled) return;
        setOptions(value);
        setAutoBabysitPr(value.autoBabysitPr ?? true);
        setRepositorySlug(value.repositorySlug ?? "");
        const recommendation = !jobId ? value.jevRecommendation?.route : undefined;
        const suggestedModel = recommendation && value.models.find((model) =>
          model.modelId === recommendation.modelId
          && model.repositories.includes(value.repositorySlug ?? ""));
        const selected = value.engineRouteOverride ?? suggestedModel;
        setModelKey(selected ? routeKey(selected) : "");
        setEffort(value.engineRouteOverride?.reasoningEffort ?? "");
        setRouteTouched(Boolean(suggestedModel && !value.engineRouteOverride));
        setRecommendationApplied(Boolean(suggestedModel && !value.engineRouteOverride));
        if (recommendation && !suggestedModel && !value.engineRouteOverride) {
          setRouteNotice("Jev's recommended route is unavailable for this repository. Choose an available model or Automatic.");
        } else if (value.jevUnavailableReason && !value.engineRouteOverride) {
          setRouteNotice(`${value.jevUnavailableReason} Automatic remains selected.`);
        }
      })
      .catch((caught: unknown) => { if (!cancelled) setError(
        caught instanceof Error
          ? caught.message
          : "Investigation options are unavailable.",
      ); });
    return () => { cancelled = true; };
  }, [incidentId, jobId, open]);
  const refreshOptions = useCallback(async () => {
    const value = await fetchInvestigationLaunchOptions(incidentId, jobId);
    setOptions(value);
    setError(undefined);
  }, [incidentId, jobId]);
  useEffect(() => {
    if (observedDeviceRevision.current === revisions.devices) return;
    observedDeviceRevision.current = revisions.devices;
    if (!open || !options) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void fetchInvestigationLaunchOptions(incidentId, jobId, { workingMode: "passive" }).then((value) => {
        if (!cancelled) setOptions(value);
      }).catch(() => {
        if (!cancelled) setError("Model availability could not be refreshed. Reopen this dialog to try again.");
      });
    }, 500);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [incidentId, jobId, open, options, revisions.devices]);
  const models = useMemo(
    () => (options?.models ?? []).filter((model) =>
      model.repositories.includes(repositorySlug)),
    [options, repositorySlug],
  );
  useEffect(() => {
    if (modelKey && !models.some((model) => routeKey(model) === modelKey)) {
      setModelKey("");
      setEffort("");
      setRouteTouched(true);
      setRouteNotice(
        "The pinned model is unavailable for this repository. Restore the connection or select an available model before launching.",
      );
    }
  }, [modelKey, models]);
  const route = models.find((model) => routeKey(model) === modelKey);
  useEffect(() => {
    if (effort && !route?.reasoningEfforts.includes(effort)) {
      setEffort("");
    }
  }, [effort, route]);
  const selectModel = (key: string) => {
    setModelKey(key);
    setEffort("");
    setRouteTouched(true);
    setRouteNotice(undefined);
    setRecommendationApplied(false);
  };
  const selectRepository = (slug: string) => {
    setRepositorySlug(slug);
    setRecommendationApplied(false);
  };
  const selectEffort = (value: string) => {
    setEffort(value);
    setRecommendationApplied(false);
  };
  const selection: Pick<InvestigationLaunchRequest, "repositorySlug">
    & Partial<Pick<InvestigationLaunchRequest, "engineRouteOverride" | "autoBabysitPr">> = {
    autoBabysitPr,
    ...(repositorySlug ? { repositorySlug } : {}),
    ...(routeTouched
      ? {
          engineRouteOverride: route
            ? {
                adapterId: route.adapterId,
                modelId: route.modelId,
                ...(effort && route.reasoningEfforts.includes(effort)
                  ? { reasoningEffort: effort }
                  : {}),
              }
            : null,
        }
      : {}),
  };
  return {
    options,
    repositorySlug,
    setRepositorySlug: selectRepository,
    modelKey,
    setModelKey: selectModel,
    effort,
    autoBabysitPr,
    setAutoBabysitPr,
    setEffort: selectEffort,
    models,
    route,
    selection,
    routeNotice,
    recommendationApplied,
    error,
    refreshOptions,
    ready: Boolean(options && repositorySlug && !(models.length === 0
      && options.unavailableStations?.some((station) => station.repositories.includes(repositorySlug)))),
  };
}

export function InvestigationLaunchFields({
  fields,
  disabled,
}: {
  fields: ReturnType<typeof useInvestigationLaunchFields>;
  disabled?: boolean;
}) {
  const [recovery, setRecovery] = useState<NonNullable<InvestigationLaunchOptions["unavailableStations"]>[number]>();
  const unavailable = fields.options?.unavailableStations?.filter((station) =>
    station.repositories.includes(fields.repositorySlug)) ?? [];
  return (
    <>
    <div className="launch-option-grid">
      <label className="dialog-field">
        Repository
        <select
          value={fields.repositorySlug}
          disabled={disabled || !fields.options}
          onChange={(event) => fields.setRepositorySlug(event.target.value)}
        >
          <option value="">
            Select repository
          </option>
          {fields.options?.repositories.map((repository) => (
            <option key={repository} value={repository}>{repository}</option>
          ))}
        </select>
      </label>
      <label className="dialog-field">
        Model
        <select
          value={fields.modelKey}
          disabled={disabled || !fields.options || fields.models.length === 0}
          onChange={(event) => fields.setModelKey(event.target.value)}
        >
          <option value="">{fields.models.length === 0 ? "No models available" : "Automatic"}</option>
          {fields.models.map((model) => (
            <option key={routeKey(model)} value={routeKey(model)}>
              {modelLabel(model)}
            </option>
          ))}
        </select>
      </label>
      <label className="dialog-field">
        Reasoning effort
        <select
          value={fields.effort}
          disabled={
            disabled
            || !fields.route
            || fields.route.reasoningEfforts.length === 0
          }
          onChange={(event) => fields.setEffort(event.target.value)}
        >
          <option value="">
            {defaultEffortLabel(fields.route)}
          </option>
          {(fields.route?.reasoningEfforts ?? []).map((candidate) => (
            <option key={candidate} value={candidate}>{candidate}</option>
          ))}
        </select>
      </label>
    </div>
    <label className="pr-babysitting-checkbox">
      <input type="checkbox" checked={fields.autoBabysitPr} disabled={disabled || !fields.options}
        onChange={(event) => fields.setAutoBabysitPr(event.target.checked)} />
      Babysit PR automatically
    </label>
    {unavailable.map((station) => <div className="callout warning" role="status" key={station.agentId}>
      <p><strong>{station.displayName}</strong> · {station.message}</p>
      {station.adapterId === "t3" && <button className="button secondary" disabled={disabled} onClick={() => setRecovery(station)}>Reconnect T3</button>}
    </div>)}
    {fields.options && fields.repositorySlug && fields.models.length === 0 && unavailable.length === 0 && <div className="callout warning" role="status"><p>No station has reported selectable models for this repository. Refresh the Developer station's status to check its connection.</p></div>}
    {recovery && <>
      <T3RecoveryPanel key={recovery.agentId} agentId={recovery.agentId} displayName={recovery.displayName} onRecovered={fields.refreshOptions} />
      <button className="button secondary" onClick={() => setRecovery(undefined)}>Close recovery</button>
    </>}
    {fields.routeNotice && (
      <div className="callout warning" role="status">
        <p>{fields.routeNotice}</p>
      </div>
    )}
    {fields.recommendationApplied && (
      <p className="prose" role="status">Jev's recommendation is selected. Review it before starting the investigation.</p>
    )}
    </>
  );
}

function defaultEffortLabel(
  route: { reasoningEfforts: string[]; defaultReasoningEffort?: string } | undefined,
): string {
  if (!route || route.reasoningEfforts.length === 0) return "Engine default";
  return route.defaultReasoningEffort
    ? `Default (${route.defaultReasoningEffort})`
    : "Model default";
}

function routeKey(route: { adapterId: string; modelId: string }): string {
  return JSON.stringify([route.adapterId, route.modelId]);
}

function modelLabel(model: {
  adapterId: string;
  modelId: string;
  displayName?: string;
}): string {
  const name = model.displayName && model.displayName !== model.modelId
    ? `${model.displayName} (${model.modelId})`
    : model.modelId;
  return `${name} · ${model.adapterId}`;
}
