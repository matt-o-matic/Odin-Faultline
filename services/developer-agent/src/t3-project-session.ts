import type {
  EngineRouteSelection,
  T3EnvironmentReference,
} from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";
import { T3ContractError, type T3ModelSelection } from "./t3-client.js";
import { t3PromptCount } from "./t3-prompt-count.js";
import type {
  T3Project,
  T3ThreadProjection,
  T3Transport,
} from "./t3-client.js";
import {
  routeUnavailable,
  runtimeMode,
  type ActiveT3Session,
} from "./t3-engine-support.js";

export async function requireT3Environment(
  current: T3EnvironmentReference | undefined,
  refresh: () => Promise<T3EnvironmentReference | undefined>,
): Promise<T3EnvironmentReference> {
  const environment = current?.status === "available" ? current : await refresh();
  if (environment?.status === "available") return environment;
  throw new Error(
    "T3 Code is unavailable. Start the operator-managed T3 server and verify its PATH/client configuration; Faultline will not start or repair it.",
  );
}

export async function selectOrCreateT3Project(input: {
  projects: T3Project[];
  repositoryRoot: string;
  route: EngineRouteSelection;
  configuredProjectId?: string;
  projectCreations: Map<string, Promise<{ projectId: string; workspaceRoot: string }>>;
  transport: T3Transport;
  modelSelection: (route: EngineRouteSelection) => T3ModelSelection;
}): Promise<{ projectId: string; workspaceRoot: string }> {
  const workspaceRoot = resolve(input.repositoryRoot);
  const matches = input.projects.filter((project) =>
    resolve(project.workspaceRoot) === workspaceRoot);
  const candidate = matches.find((project) => project.id === input.configuredProjectId)
    ?? matches[0];
  if (candidate) {
    return { projectId: candidate.id, workspaceRoot: candidate.workspaceRoot };
  }
  const inFlight = input.projectCreations.get(workspaceRoot);
  if (inFlight) return inFlight;
  const creation = (async () => {
    const projectId = randomUUID();
    await input.transport.createProject({
      projectId,
      title: basename(workspaceRoot),
      workspaceRoot,
      defaultModelSelection: input.modelSelection(input.route),
    });
    return { projectId, workspaceRoot };
  })();
  input.projectCreations.set(workspaceRoot, creation);
  try {
    return await creation;
  } finally {
    input.projectCreations.delete(workspaceRoot);
  }
}

export function observeT3ThreadState(
  active: ActiveT3Session,
  projection: T3ThreadProjection,
): void {
  const thread = projection.thread;
  if (thread.id !== active.threadId) throw new T3ContractError("T3 returned a different thread.");
  active.promptCount = t3PromptCount(projection, new Date().toISOString());
  const selection = thread.modelSelection;
  if (selection?.instanceId && selection.model) {
    const effort = selection.options?.find((option) =>
      ["reasoningEffort", "reasoning_effort", "reasoning-effort", "effort"].includes(option.id))?.value;
    const reasoningEffort = typeof effort === "string" ? effort : undefined;
    if (selection.instanceId !== active.route.accountId || selection.model !== active.route.modelId
      || reasoningEffort !== active.route.reasoningEffort) {
      active.route = { ...active.route, selectionId: `route_${randomUUID()}`,
        accountId: selection.instanceId, modelId: selection.model, reasoningEffort };
    }
  }
  if (thread.runtimeMode) active.runtimeMode = thread.runtimeMode;
  if (thread.interactionMode) active.interactionMode = thread.interactionMode;
}

export async function reconcileT3ThreadModes(input: {
  active: ActiveT3Session;
  thread: T3ThreadProjection["thread"];
  route: EngineRouteSelection;
  transport: T3Transport;
  dispatchTracked: (active: ActiveT3Session, command: Record<string, unknown>) => Promise<number>;
}): Promise<void> {
  const desiredRuntime = runtimeMode(input.route, input.active.settings);
  if (input.thread.runtimeMode !== desiredRuntime) {
    await input.dispatchTracked(input.active, {
      type: "thread.runtime-mode.set",
      commandId: `faultline_t3_${randomUUID()}`,
      threadId: input.active.threadId,
      runtimeMode: desiredRuntime,
    });
  }
  if (input.thread.interactionMode !== "default") {
    await input.dispatchTracked(input.active, {
      type: "thread.interaction-mode.set",
      commandId: `faultline_t3_${randomUUID()}`,
      threadId: input.active.threadId,
      interactionMode: "default",
    });
  }
  if (input.thread.runtimeMode === desiredRuntime
    && input.thread.interactionMode === "default") return;

  const current = await input.transport.getThread(input.active.threadId);
  observeT3ThreadState(input.active, current.projection);
  if (current.projection.thread.runtimeMode !== desiredRuntime
    || current.projection.thread.interactionMode !== "default") {
    throw routeUnavailable(
      "T3 did not apply Faultline's required full-access/default thread modes.",
      input.route,
    );
  }
}
