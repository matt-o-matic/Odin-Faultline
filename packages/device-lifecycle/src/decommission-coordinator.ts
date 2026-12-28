import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  DecommissionCleanupAuthorizationSchema,
  DecommissionRequestSchema,
  type CommandPayload,
  type DecommissionAgentUpdate,
  type DecommissionCleanupAuthorization,
  type DecommissionRequest,
} from "@faultline/contracts";
import type { CommandExecutionResult } from "@faultline/agent-runtime";

type DecommissionPayload = Extract<CommandPayload, { type: "device.decommission" }>;
type DecommissionCancelPayload = Extract<CommandPayload, { type: "device.decommission.cancel" }>;

export interface DecommissionWorkloadControl {
  pauseNewWork(requestId: string): Promise<void>;
  resumeWork(requestId: string): Promise<void>;
  activeOperations(): Promise<number>;
  flush(): Promise<void>;
  abortActiveOperations(): Promise<void>;
}

export interface DecommissionStatusReporter {
  report(
    requestId: string,
    update: DecommissionAgentUpdate,
  ): Promise<DecommissionRequest | DecommissionCleanupAuthorization>;
}

export interface DecommissionCleanupScheduler {
  schedule(
    authorization: DecommissionCleanupAuthorization,
    payload: DecommissionPayload["data"],
  ): Promise<void>;
}

interface LocalDecommissionState {
  schemaVersion: 1;
  requestId: string;
  payload: DecommissionPayload["data"];
  state: "draining" | "cancelled" | "cleanup_scheduled" | "failed";
  startedAt: string;
  updatedAt: string;
  failureDetail?: string;
}

export interface DecommissionCoordinatorOptions {
  statePath: string;
  workload: DecommissionWorkloadControl;
  reporter: DecommissionStatusReporter;
  cleanup: DecommissionCleanupScheduler;
  pollIntervalMs?: number;
}

export class DecommissionCoordinator {
  private background?: Promise<void>;

  constructor(private readonly options: DecommissionCoordinatorOptions) {}

  async handle(payload: DecommissionPayload): Promise<CommandExecutionResult> {
    if (payload.data.mode === "force") return this.force(payload);
    await this.options.workload.pauseNewWork(payload.data.decommissionRequestId);
    await this.writeState({
      schemaVersion: 1,
      requestId: payload.data.decommissionRequestId,
      payload: payload.data,
      state: "draining",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    this.startBackground();
    return {
      state: "succeeded",
      message: "Device entered drain mode; cleanup will run after active operations finish.",
      result: { decommissionRequestId: payload.data.decommissionRequestId, state: "draining" },
    };
  }

  async cancel(payload: DecommissionCancelPayload): Promise<CommandExecutionResult> {
    const state = await this.readState();
    if (!state || state.requestId !== payload.data.decommissionRequestId) {
      return {
        state: "succeeded",
        message: "No matching local drain remained; broker cancellation is authoritative.",
      };
    }
    if (state.state === "cleanup_scheduled") {
      return {
        state: "rejected",
        message: "Cleanup was already authorized and can no longer be cancelled.",
      };
    }
    state.state = "cancelled";
    state.updatedAt = new Date().toISOString();
    await this.writeState(state);
    await this.options.workload.resumeWork(state.requestId);
    return {
      state: "succeeded",
      message: "Pending decommission was cancelled and new work may resume.",
    };
  }

  async resumePending(): Promise<boolean> {
    const state = await this.readState();
    if (!state || state.state !== "draining") return false;
    await this.options.workload.pauseNewWork(state.requestId);
    this.startBackground();
    return true;
  }

  async waitForIdle(): Promise<void> {
    await this.background;
  }

  private async force(payload: DecommissionPayload): Promise<CommandExecutionResult> {
    await this.options.workload.pauseNewWork(payload.data.decommissionRequestId);
    await this.options.workload.abortActiveOperations();
    await this.options.workload.flush();
    const authorization = await this.readyForRevocation(payload.data.decommissionRequestId);
    await this.options.cleanup.schedule(authorization, payload.data);
    await this.writeState({
      schemaVersion: 1,
      requestId: payload.data.decommissionRequestId,
      payload: payload.data,
      state: "cleanup_scheduled",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return {
      state: "succeeded",
      message: "Broker revoked endpoint credentials and authorized immediate local cleanup.",
      result: { decommissionRequestId: payload.data.decommissionRequestId, cleanupAuthorized: true },
      brokerFinalized: true,
    };
  }

  private startBackground(): void {
    if (this.background) return;
    this.background = this.drain()
      .finally(() => { this.background = undefined; });
  }

  private async drain(): Promise<void> {
    const interval = Math.max(100, Math.min(this.options.pollIntervalMs ?? 1_000, 30_000));
    try {
      while (true) {
        const state = await this.readState();
        if (!state || state.state !== "draining") return;
        if (await this.options.workload.activeOperations() === 0) {
          await this.options.workload.flush();
          const authorization = await this.readyForRevocation(state.requestId);
          const latest = await this.readState();
          if (!latest || latest.state !== "draining") return;
          await this.options.cleanup.schedule(authorization, state.payload);
          latest.state = "cleanup_scheduled";
          latest.updatedAt = new Date().toISOString();
          await this.writeState(latest);
          return;
        }
        await delay(interval);
      }
    } catch (error) {
      const state = await this.readState();
      if (!state || state.state === "cancelled") return;
      const detail = error instanceof Error ? error.message.slice(0, 2_000) : "Decommission drain failed.";
      state.state = "failed";
      state.failureDetail = detail;
      state.updatedAt = new Date().toISOString();
      await this.writeState(state);
      await this.options.reporter.report(state.requestId, {
        state: "failed",
        failureDetail: detail,
      }).catch(() => undefined);
    }
  }

  private async readyForRevocation(requestId: string): Promise<DecommissionCleanupAuthorization> {
    const result = await this.options.reporter.report(requestId, {
      state: "ready_for_revocation",
      progress: "New work paused; active operations stopped or drained; local cleanup staged.",
    });
    const authorization = DecommissionCleanupAuthorizationSchema.safeParse(result);
    if (!authorization.success) {
      if (DecommissionRequestSchema.safeParse(result).success) {
        throw new Error("Broker did not authorize local cleanup.");
      }
      throw new Error("Broker returned an invalid cleanup authorization.");
    }
    return authorization.data;
  }

  private async readState(): Promise<LocalDecommissionState | undefined> {
    try {
      const state = JSON.parse(await readFile(resolve(this.options.statePath), "utf8")) as LocalDecommissionState;
      if (state.schemaVersion !== 1 || !state.requestId || !state.payload
        || !["draining", "cancelled", "cleanup_scheduled", "failed"].includes(state.state)) {
        throw new Error("Local decommission state is invalid.");
      }
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async writeState(state: LocalDecommissionState): Promise<void> {
    const path = resolve(this.options.statePath);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, path);
  }
}

export class HttpDecommissionStatusReporter implements DecommissionStatusReporter {
  constructor(private readonly authenticatedFetch: (path: string, init: RequestInit) => Promise<Response>) {}

  async report(
    requestId: string,
    update: DecommissionAgentUpdate,
  ): Promise<DecommissionRequest | DecommissionCleanupAuthorization> {
    const response = await this.authenticatedFetch(
      `/api/decommission/${encodeURIComponent(requestId)}/status`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update),
      },
    );
    if (!response.ok) throw new Error(`Broker rejected decommission status (${response.status}).`);
    const body = await response.json();
    const authorization = DecommissionCleanupAuthorizationSchema.safeParse(body);
    if (authorization.success) return authorization.data;
    return DecommissionRequestSchema.parse(body);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
