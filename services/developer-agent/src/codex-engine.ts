import type {
  EngineAdapter,
  EngineModelCatalog,
  EngineRouteSelection,
  EngineRunRequest,
  EngineRunResult,
} from "@faultline/contracts";
import { CodexClassifier } from "./codex-classifier.js";
import {
  EngineAccountMonitor,
  listCodexModels,
  startCodexAccountLink,
  watchCodexAccountUpdates,
} from "./engine-account.js";
import {
  codexModelCatalog,
  unavailableCodexCatalog,
} from "./codex-model-routing.js";
import {
  archiveCodexSession,
  runCodexInvestigation,
  type CodexActiveSession,
} from "./codex-runner.js";

export class CodexEngineAdapter implements EngineAdapter {
  readonly id = "codex";
  readonly classification = { nanoClass: true, miniClass: true } as const;
  readonly supportsSessionResume = true;
  readonly supportsRouteHandoffResume = true;
  private readonly accounts: EngineAccountMonitor;
  private readonly classifier = new CodexClassifier();
  private readonly activeSessions = new Map<string, CodexActiveSession>();
  private catalog: EngineModelCatalog = unavailableCodexCatalog(
    "The Codex model catalog has not been collected yet.",
  );

  constructor(
    private readonly investigate: typeof runCodexInvestigation =
      runCodexInvestigation,
    accountRegistryPath?: string,
    private readonly listModels: typeof listCodexModels = listCodexModels,
  ) {
    this.accounts = new EngineAccountMonitor(accountRegistryPath);
  }

  accountReport() {
    return this.accounts.report();
  }

  async refreshAccounts() {
    const before = activeAccountId(this.accounts.report());
    const report = await this.accounts.refresh();
    if (activeAccountId(report) !== before) {
      this.classifier.reset();
      this.catalog = unavailableCodexCatalog(
        "The active Codex account changed; model discovery is pending.",
        undefined,
        activeAccountId(report),
      );
    }
    return report;
  }

  modelCatalog(): EngineModelCatalog {
    return this.catalog;
  }

  async refreshModelCatalog(): Promise<EngineModelCatalog> {
    try {
      this.catalog = codexModelCatalog(
        await this.listModels(),
        this.accountReport(),
      );
    } catch (error) {
      this.catalog = unavailableCodexCatalog(
        error instanceof Error
          ? error.message
          : "Codex model discovery failed.",
        undefined,
        activeAccountId(this.accountReport()),
      );
    }
    return this.catalog;
  }

  watchAccountChanges(onChange: () => void) {
    return watchCodexAccountUpdates(onChange);
  }

  configureClassification(policy: import("@faultline/contracts").TriagePolicy) {
    this.classifier.configure(policy);
  }

  linkAccount() {
    return startCodexAccountLink();
  }

  classify(
    task: Parameters<CodexClassifier["classify"]>[0],
    signal?: AbortSignal,
    route?: EngineRouteSelection,
  ) {
    return this.classifier.classify(task, signal, route);
  }

  classifyDuplicate(
    task: Parameters<CodexClassifier["classifyDuplicate"]>[0],
    signal?: AbortSignal,
    route?: EngineRouteSelection,
  ) {
    return this.classifier.classifyDuplicate(task, signal, route);
  }

  async run(request: EngineRunRequest): Promise<EngineRunResult> {
    this.assertExecutionRequest(request);
    const result = await this.investigate({
      runId: request.runId,
      incident: request.incident,
      combinedIncidents: request.combinedIncidents,
      policy: request.policy,
      workingDirectory: request.workingDirectory,
      instructionFiles: request.instructionFiles,
      preSteeringInstructions: request.preSteeringInstructions,
      imageAttachments: request.imageAttachments,
      evidenceContext: request.evidenceContext,
      issueUrl: request.issueReference?.url,
      settings: request.settings,
      route: request.route,
      handoff: request.handoff,
      onActivity: request.onActivity,
      onSessionReady: request.runId
        ? (session) => this.activeSessions.set(request.runId!, session)
        : undefined,
      onSessionClosed: request.runId
        ? (session) => {
            if (this.activeSessions.get(request.runId!) === session) {
              this.activeSessions.delete(request.runId!);
            }
          }
        : undefined,
      signal: request.signal,
    });
    return {
      finalResponse: result.finalResponse,
      eventStream: result.eventStream,
      sessionId: result.threadId,
      consumption: result.consumption,
    };
  }

  async resume(
    request: EngineRunRequest,
    input: { sessionId: string; message: string },
  ): Promise<EngineRunResult> {
    this.assertExecutionRequest(request);
    const result = await this.investigate({
      runId: request.runId,
      incident: request.incident,
      combinedIncidents: request.combinedIncidents,
      policy: request.policy,
      workingDirectory: request.workingDirectory,
      instructionFiles: request.instructionFiles,
      preSteeringInstructions: request.preSteeringInstructions,
      issueUrl: request.issueReference?.url,
      settings: request.settings,
      route: request.route,
      resume: {
        threadId: input.sessionId,
        message: input.message,
      },
      onActivity: request.onActivity,
      onSessionReady: request.runId
        ? (session) => this.activeSessions.set(request.runId!, session)
        : undefined,
      onSessionClosed: request.runId
        ? (session) => {
            if (this.activeSessions.get(request.runId!) === session) {
              this.activeSessions.delete(request.runId!);
            }
          }
        : undefined,
      signal: request.signal,
    });
    return {
      finalResponse: result.finalResponse,
      eventStream: result.eventStream,
      sessionId: result.threadId,
      consumption: result.consumption,
    };
  }

  archiveSession(sessionId: string): Promise<void> {
    return archiveCodexSession(sessionId);
  }

  private assertExecutionRequest(request: EngineRunRequest): void {
    if (request.settings?.adapterId && request.settings.adapterId !== this.id) {
      throw new Error(`Desired state selected engine ${request.settings.adapterId}, but this adapter is ${this.id}.`);
    }
    if (request.settings?.accountId) {
      const active = this.accountReport().accounts.find((account) => account.active && account.authenticated);
      if (active?.id !== request.settings.accountId) {
        throw new Error("The centrally selected Codex account is not the station's active local account. Use the local Codex login flow to switch it.");
      }
    }
    if (request.route) {
      if (request.route.adapterId !== this.id) {
        throw new Error(
          `Codex cannot execute route ${request.route.adapterId}.`,
        );
      }
      if (request.route.accountId !== request.settings?.accountId
        || request.route.modelId !== request.settings?.model) {
        throw new Error(
          "Codex route identity does not match the routed engine settings.",
        );
      }
      const selected = this.catalog.models.find((model) =>
        model.available
        && model.accountId === request.route?.accountId
        && model.modelId === request.route.modelId);
      if (!selected) {
        throw new Error(
          "The routed Codex model is no longer present in the active account catalog.",
        );
      }
      if (request.route.reasoningEffort
        && selected.reasoningEfforts.length > 0
        && !selected.reasoningEfforts.includes(request.route.reasoningEffort)) {
        throw new Error(
          "The routed Codex reasoning effort is no longer advertised by the selected model.",
        );
      }
      if (request.route.taskKind === "visual-validation"
        && request.settings?.sandboxMode !== "read-only") {
        throw new Error(
          "Codex visual validation requires a read-only engine sandbox.",
        );
      }
    }
  }

  async steer(runId: string, message: string): Promise<void> {
    const session = this.activeSessions.get(runId);
    if (!session) {
      throw new Error("This run has no active Codex turn.");
    }
    await session.steer(message);
  }

  async interrupt(runId: string): Promise<void> {
    const session = this.activeSessions.get(runId);
    if (!session) {
      throw new Error("This run has no active Codex turn.");
    }
    await session.interrupt();
  }
}

function activeAccountId(
  report: ReturnType<EngineAccountMonitor["report"]>,
): string | undefined {
  return report.accounts.find((account) => account.active && account.authenticated)?.id;
}
