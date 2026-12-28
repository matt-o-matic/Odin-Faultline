import {
  TriageTaskResultSchema,
  TriageTaskSchema,
  redactCredentials,
  type DuplicateClassificationResult,
  type EngineAdapter,
  type EngineClassificationResult,
  type TriageTask,
  type TriageTaskResult,
  type TriageTaskUpdate,
  type EngineRouteSelection,
} from "@faultline/contracts";
import type { StationEngineRouter } from "./engine-router.js";
import { failOpenDuplicateClassification } from "./duplicate-classification-support.js";

type BrokerRequest = (path: string, init?: RequestInit) => Promise<Response>;

export class TriageWorker {
  private activeTask?: string;
  private activeController?: AbortController;
  private lastCompletedAt?: string;
  private lastFailure?: string;

  constructor(
    private readonly brokerRequest: BrokerRequest,
    _workerId: string,
    private readonly engine: EngineAdapter,
    private readonly router?: StationEngineRouter,
  ) {}

  health() {
    return {
      activeTask: this.activeTask,
      lastCompletedAt: this.lastCompletedAt,
      lastFailure: this.lastFailure,
    };
  }

  async accept(taskId: string): Promise<boolean> {
    if (this.activeTask) return false;
    const response = await this.brokerRequest(
      `/api/agent/triage/${encodeURIComponent(taskId)}/claim`,
      { method: "POST" },
    );
    if (response.status === 204) return false;
    if (!response.ok) throw new Error(`Unable to claim triage task (${response.status})`);
    const task = TriageTaskSchema.parse(await response.json());
    this.activeTask = task.id;
    this.activeController = new AbortController();
    try {
      const accountBefore = this.router
        ? undefined
        : activeAccount(this.engine);
      const routed = this.router
        ? await this.router.classify(task, this.activeController.signal)
        : undefined;
      const classification = routed?.result
        ?? await this.engine.classify(task, this.activeController.signal);
      if (task.includeMini && !classification.mini) {
        throw new Error(
          "The engine did not return the required first-occurrence mini assessment.",
        );
      }
      const accountAfter = routed
        ? { id: routed.route.accountId }
        : activeAccount(this.engine);
      if (accountBefore && accountBefore.id !== accountAfter.id) {
        throw new Error("The active engine account changed during lightweight classification.");
      }
      const duplicateClassification = task.duplicateCandidates?.length
        ? await this.classifyDuplicates(task)
        : undefined;
      const result = classificationResult(
        routed?.adapter.id ?? this.engine.id,
        accountAfter.id,
        classification,
        routed?.route,
        duplicateClassification,
      );
      await this.update(task, {
        state: "complete",
        claimAttempt: task.attempts,
        result,
      });
      this.lastFailure = undefined;
      this.lastCompletedAt = new Date().toISOString();
    } catch (error) {
      const reason = safeFailure(error);
      this.lastFailure = reason;
      await this.update(task, {
        state: "failed",
        claimAttempt: task.attempts,
        reason,
        retryable: true,
      });
    } finally {
      this.activeTask = undefined;
      this.activeController = undefined;
    }
    return true;
  }

  /**
   * Never lets duplicate classification fail the triage task: any
   * error — no router, an engine without the capability, a rejected
   * result — records the fail-open verdict and triage completes.
   */
  private async classifyDuplicates(
    task: TriageTask,
  ): Promise<DuplicateClassificationResult> {
    try {
      if (this.router) {
        return await this.router.classifyDuplicate(
          task,
          this.activeController?.signal,
        );
      }
      if (this.engine.classifyDuplicate) {
        return await this.engine.classifyDuplicate(
          task,
          this.activeController?.signal,
        );
      }
      return failOpenDuplicateClassification(
        `Engine ${this.engine.id} does not support duplicate classification.`,
      );
    } catch (error) {
      return failOpenDuplicateClassification(safeFailure(error));
    }
  }

  cancelActive(): boolean {
    if (!this.activeController) return false;
    this.activeController.abort(new Error("Triage cancelled for Device decommission."));
    return true;
  }

  private async update(task: TriageTask, update: TriageTaskUpdate): Promise<void> {
    const response = await this.brokerRequest(`/api/agent/triage/${task.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    });
    if (!response.ok) throw new Error(`Unable to update triage task (${response.status})`);
  }
}

function safeFailure(error: unknown): string {
  const fallback = "Lightweight classification failed.";
  if (!(error instanceof Error)) return fallback;
  const message = redactCredentials(error.message).slice(0, 1_000);
  return message || fallback;
}

function activeAccount(engine: EngineAdapter): { id: string } {
  const account = engine.accountReport().accounts.find(
    (candidate) => candidate.active && candidate.authenticated,
  );
  if (!account) {
    throw new Error("No authenticated active engine account is available for lightweight classification.");
  }
  return account;
}

function classificationResult(
  adapterId: string,
  accountId: string,
  classification: EngineClassificationResult,
  route?: EngineRouteSelection,
  duplicateClassification?: DuplicateClassificationResult,
): TriageTaskResult {
  return TriageTaskResultSchema.parse({
    engine: { adapterId, accountId, route },
    nano: {
      ...classification.nano,
      rationale: redactCredentials(classification.nano.rationale),
    },
    mini: classification.mini
      ? {
          ...classification.mini,
          rationale: redactCredentials(classification.mini.rationale),
        }
      : undefined,
    duplicateClassification: duplicateClassification
      ? {
          ...duplicateClassification,
          rationale: redactCredentials(duplicateClassification.rationale),
          causalEvidence: duplicateClassification.causalEvidence
            ? redactCredentials(duplicateClassification.causalEvidence)
            : undefined,
          materialDifferences: duplicateClassification.materialDifferences
            ? redactCredentials(duplicateClassification.materialDifferences)
            : undefined,
        }
      : undefined,
  });
}
