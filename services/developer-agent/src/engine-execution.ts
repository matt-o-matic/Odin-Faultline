import {
  type EngineAdapter,
  type EngineConsumption,
  type EngineHandoffReason,
  type EngineRouteEvent,
  type EngineRouteSelection,
  type EngineRunResult,
  type T3SessionReference,
  type RepositoryPolicy,
  type VerificationResult,
  type WorktreeManifest,
} from "@faultline/contracts";
import { createHash } from "node:crypto";
import {
  StationEngineRouter,
  type EngineHandoffState,
  type RoutedEngineRun,
  type RoutedEngineRequest,
} from "./engine-router.js";

export interface EngineExecution {
  adapterId: string;
  sessionResumable: boolean;
  result: EngineRunResult;
  route?: EngineRouteSelection;
  routeEvents: EngineRouteEvent[];
  routed?: RoutedEngineRun;
}

export async function startEngineExecution(input: {
  engine: EngineAdapter;
  router?: StationEngineRouter;
  request: RoutedEngineRequest;
}): Promise<EngineExecution> {
  if (!input.router) {
    await input.request.onAdapterSelected?.(input.engine);
    return {
      adapterId: input.engine.id,
      sessionResumable: input.engine.supportsSessionResume === true,
      result: await input.engine.run(input.request),
      routeEvents: [],
    };
  }
  const routed = await input.router.run(input.request);
  return {
    adapterId: routed.adapter.id,
    sessionResumable: routed.adapter.supportsSessionResume === true,
    result: routed.result,
    route: routed.route,
    routeEvents: [routed.event],
    routed,
  };
}

/**
 * The route lineage a resumed turn must follow: the event that recorded
 * the retained session. T3 sessions can recover their exact route from
 * session lineage when an interrupted handoff has no matching event.
 */
export function retainedRouteEvent(job: {
  engineRoutes?: EngineRouteEvent[];
  engineSessionId?: string;
  t3Sessions?: Pick<T3SessionReference, "sessionId" | "threadId" | "routeSelectionId">[];
}): EngineRouteEvent | undefined {
  const session = job.t3Sessions?.find((candidate) =>
    candidate.sessionId === job.engineSessionId || candidate.threadId === job.engineSessionId);
  const events = [...(job.engineRoutes ?? [])].reverse();
  if (session) return events.find(event => event.selection.selectionId === session.routeSelectionId);
  return events.find(event => event.engineSessionId === job.engineSessionId)
    ?? events.find(event => !event.engineSessionId);
}

export async function resumeEngineExecution(input: {
  engine: EngineAdapter;
  router?: StationEngineRouter;
  request: RoutedEngineRequest;
  sessionId: string;
  message: string;
  cursor?: number;
  t3Session?: import("@faultline/contracts").T3SessionReference;
  routeEvent?: EngineRouteEvent;
}): Promise<EngineExecution> {
  if (!input.router) {
    if (!input.engine.resume) {
      throw new Error(
        `Engine adapter ${input.engine.id} cannot resume persistent sessions.`,
      );
    }
    await input.request.onAdapterSelected?.(input.engine);
    return {
      adapterId: input.engine.id,
      sessionResumable: input.engine.supportsSessionResume === true,
      result: await input.engine.resume(
        input.request,
        {
          sessionId: input.sessionId,
          message: input.message,
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
          ...(input.t3Session ? { t3Session: input.t3Session } : {}),
        },
      ),
      routeEvents: [],
    };
  }
  const routed = await input.router.resume(
    input.request,
    input.routeEvent,
    input.sessionId,
    input.message,
    input.cursor,
    input.t3Session,
  );
  return {
    adapterId: routed.adapter.id,
    sessionResumable: routed.adapter.supportsSessionResume === true,
    result: routed.result,
    route: routed.route,
    routeEvents: input.routeEvent ? [] : [routed.event],
    routed,
  };
}

export async function handoffEngineExecution(input: {
  execution: EngineExecution;
  router: StationEngineRouter;
  request: RoutedEngineRequest;
  reason: EngineHandoffReason;
  state: EngineHandoffState;
}): Promise<EngineExecution> {
  if (!input.execution.routed) {
    throw new Error("A legacy engine execution cannot be routed mid-run.");
  }
  const next = await input.router.handoff(
    input.request,
    input.execution.routed,
    input.reason,
    input.state,
  );
  return {
    adapterId: next.adapter.id,
    sessionResumable: next.adapter.supportsSessionResume === true,
    route: next.route,
    routeEvents: [...input.execution.routeEvents, next.event],
    routed: next,
    result: {
      ...next.result,
      eventStream: combineEventStreams(
        input.execution.result,
        next.result,
        next.event,
      ),
      t3Transcript: combineCanonicalStreams(
        input.execution.result.t3Transcript,
        next.result.t3Transcript,
      ),
      t3OrchestrationEvents: combineCanonicalStreams(
        input.execution.result.t3OrchestrationEvents,
        next.result.t3OrchestrationEvents,
      ),
      consumption: mergeConsumption(
        input.execution.result.consumption,
        next.result.consumption,
      ),
    },
  };
}

export function changeEscalationReason(input: {
  router?: StationEngineRouter;
  route?: EngineRouteSelection;
  policy: RepositoryPolicy;
  manifest: WorktreeManifest;
  patch?: string;
  // An operator-selected launch model is a deliberate choice; breadth
  // escalation must not replace it mid-run.
  modelOverridden?: boolean;
}): EngineHandoffReason | undefined {
  if (!input.router || !input.route || input.modelOverridden) return undefined;
  const policy = input.router.routingPolicy();
  const changedPaths = input.manifest.files.map((file) => file.path);
  if ((changedPaths.length >= policy.escalation.broadChangeFileThreshold
      || countChangedLines(input.patch)
        >= policy.escalation.broadChangeLineThreshold)
    && input.route.advertised.maximumComplexity !== "advanced") {
    return "change-became-broad";
  }
  return undefined;
}

export function countChangedLines(patch: string | undefined): number {
  if (!patch) return 0;
  let changed = 0;
  for (const line of patch.split("\n")) {
    if ((line.startsWith("+") && !line.startsWith("+++"))
      || (line.startsWith("-") && !line.startsWith("---"))) {
      changed += 1;
    }
  }
  return changed;
}

export function verificationEscalationAllowed(input: {
  router?: StationEngineRouter;
  route?: EngineRouteSelection;
  failedAttempts: number;
  modelOverridden?: boolean;
}): boolean {
  return Boolean(
    input.router
    && input.route
    && !input.modelOverridden
    && input.route.advertised.maximumComplexity !== "advanced"
    && input.failedAttempts
      >= input.router.routingPolicy().escalation.verificationFailureThreshold,
  );
}

export function handoffState(input: {
  baselineRevision: string;
  manifest: WorktreeManifest;
  patch: string;
  verification?: VerificationResult;
}): EngineHandoffState {
  return {
    baselineRevision: input.baselineRevision,
    manifest: input.manifest,
    manifestSha256: sha256(JSON.stringify(input.manifest)),
    patchSha256: sha256(input.patch),
    verificationSummary: input.verification?.summary,
    verification: input.verification,
  };
}

export function mergeRouteEvents(
  prior: EngineRouteEvent[] | undefined,
  execution: EngineExecution,
): EngineRouteEvent[] {
  const events = new Map(
    (prior ?? []).map((event) => [event.eventId, event]),
  );
  for (const event of execution.routeEvents) {
    events.set(event.eventId, event);
  }
  return [...events.values()].slice(-50);
}

export function verificationArtifact(
  attempts: VerificationResult[],
): string {
  return JSON.stringify(
    attempts.length === 1
      ? attempts[0]
      : { attempts },
    null,
    2,
  );
}

export function handoffMessage(reason: EngineHandoffReason): string {
  if (reason === "visual-validation-required") {
    return "The change affects the UI; handing the existing worktree to an image-capable validation route.";
  }
  if (reason === "change-became-broad") {
    return "The change crossed the configured breadth threshold; handing the existing worktree to an advanced route.";
  }
  return "The existing worktree requires a higher-capability engine route.";
}

function combineEventStreams(
  prior: EngineRunResult,
  next: EngineRunResult,
  event: EngineRouteEvent,
): string {
  return [
    prior.eventStream,
    JSON.stringify({
      type: "faultline.engine_handoff",
      event,
    }),
    next.eventStream,
  ].filter(Boolean).join("\n");
}

function combineCanonicalStreams(
  prior: string | undefined,
  next: string | undefined,
): string | undefined {
  return [prior, next].filter((value): value is string => Boolean(value)).join("\n") || undefined;
}

function mergeConsumption(
  left: EngineConsumption | undefined,
  right: EngineConsumption | undefined,
): EngineConsumption | undefined {
  if (!left) return right;
  if (!right) return left;
  return {
    inputTokens: sum(left.inputTokens, right.inputTokens),
    cachedInputTokens: sum(
      left.cachedInputTokens,
      right.cachedInputTokens,
    ),
    outputTokens: sum(left.outputTokens, right.outputTokens),
    reasoningOutputTokens: sum(
      left.reasoningOutputTokens,
      right.reasoningOutputTokens,
    ),
  };
}

function sum(left: number | undefined, right: number | undefined):
  number | undefined {
  return left === undefined && right === undefined
    ? undefined
    : (left ?? 0) + (right ?? 0);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
