import { EngineRouteSelectionSchema } from "@faultline/contracts";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { T3Transport } from "./t3-client.js";
import { t3Projection, type T3AppThread } from "./t3-projection.js";
import type { ActiveT3Session } from "./t3-engine-support.js";
import {
  reconcileT3ThreadModes,
  selectOrCreateT3Project,
} from "./t3-project-session.js";

const route = EngineRouteSelectionSchema.parse({
  selectionId: "route_t3_project_fixture",
  selectedAt: "2026-08-12T12:00:00.000Z",
  taskKind: "simple-fix",
  adapterId: "t3",
  accountId: "provider_fixture",
  modelId: "gpt-5.6-luna",
  reasoningEffort: "max",
  requirement: {
    taskKind: "simple-fix",
    requiredInputModalities: ["text"],
    requiredTools: [],
    requiredPlugins: [],
    minimumComplexity: "advanced",
    adapterId: "t3",
    accountId: "provider_fixture",
    modelId: "gpt-5.6-luna",
    reasoningEffort: "max",
    reason: "Fixture exact route.",
  },
  advertised: {
    inputModalities: ["text"],
    tools: ["repository.read", "repository.edit", "shell"],
    plugins: [],
    maximumComplexity: "advanced",
    automaticTaskKinds: ["simple-fix"],
    defaultReasoningEffort: "medium",
  },
  reason: "Fixture exact route.",
});

describe("T3 project and retained-session setup", () => {
  it("creates a project at the trusted repository root instead of reusing a configured foreign project", async () => {
    const repositoryRoot = resolve(process.cwd(), "fixture-target-repository");
    const created: Array<Record<string, unknown>> = [];
    const transport = {
      createProject: vi.fn(async (input: Record<string, unknown>) => { created.push(input); }),
    } as unknown as T3Transport;
    const creations = new Map();
    const input = {
      projects: [{ id: "project_foreign", workspaceRoot: process.cwd() }],
      repositoryRoot,
      route,
      configuredProjectId: "project_foreign",
      projectCreations: creations,
      transport,
      modelSelection: () => ({ instanceId: route.accountId, model: route.modelId }),
    };
    const [project, concurrent] = await Promise.all([
      selectOrCreateT3Project(input),
      selectOrCreateT3Project(input),
    ]);

    // Concurrent runs for one repository share a single project creation.
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      title: "fixture-target-repository",
      workspaceRoot: repositoryRoot,
      defaultModelSelection: { instanceId: route.accountId, model: route.modelId },
    });
    expect(project.projectId).toBe(created[0]?.projectId);
    expect(concurrent.projectId).toBe(project.projectId);
    expect(project.projectId).not.toBe("project_foreign");
    expect(creations.size).toBe(0);

    await expect(selectOrCreateT3Project({ ...input, projects: [
      { id: "project_other", workspaceRoot: repositoryRoot },
      { id: "project_foreign", workspaceRoot: repositoryRoot },
    ] })).resolves.toEqual({ projectId: "project_foreign", workspaceRoot: repositoryRoot });
    expect(created).toHaveLength(1);
  });

  it("restores full-access and default interaction before a retained session resumes", async () => {
    const commands: Array<Record<string, unknown>> = [];
    const active = {
      threadId: "thread_fixture",
      route,
      runtimeMode: "auto",
      interactionMode: "plan",
      settings: { adapterId: "t3", accountId: route.accountId, model: route.modelId },
    } as ActiveT3Session;
    const currentThread = thread("full-access", "default");

    await reconcileT3ThreadModes({
      active,
      thread: thread("auto", "plan"),
      route,
      transport: { getThread: vi.fn(async () => ({
        snapshotSequence: 4,
        projection: t3Projection({ thread: currentThread })!,
      })) } as unknown as T3Transport,
      dispatchTracked: vi.fn(async (_session, command) => {
        commands.push(command);
        return commands.length;
      }),
    });

    expect(commands.map((command) => command.type)).toEqual([
      "thread.runtime-mode.set",
      "thread.interaction-mode.set",
    ]);
    expect(active).toMatchObject({ runtimeMode: "full-access", interactionMode: "default" });
  });
});

function thread(
  runtimeMode: NonNullable<T3AppThread["runtimeMode"]>,
  interactionMode: NonNullable<T3AppThread["interactionMode"]>,
): T3AppThread {
  return {
    id: "thread_fixture",
    projectId: "project_fixture",
    modelSelection: { instanceId: route.accountId, model: route.modelId },
    runtimeMode,
    interactionMode,
  };
}
