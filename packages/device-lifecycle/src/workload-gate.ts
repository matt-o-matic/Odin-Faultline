import type { DecommissionWorkloadControl } from "./decommission-coordinator.js";

export interface WorkloadGateCallbacks {
  activeOperations(): number | Promise<number>;
  flush(): void | Promise<void>;
  abortActiveOperations(): void | Promise<void>;
  onPause?(requestId: string): void | Promise<void>;
  onResume?(requestId: string): void | Promise<void>;
}

export class DecommissionWorkloadGate implements DecommissionWorkloadControl {
  private requestId?: string;

  constructor(private readonly callbacks: WorkloadGateCallbacks) {}

  acceptingNewWork(): boolean {
    return this.requestId === undefined;
  }

  activeRequestId(): string | undefined {
    return this.requestId;
  }

  async pauseNewWork(requestId: string): Promise<void> {
    if (this.requestId && this.requestId !== requestId) {
      throw new Error("A different Device decommission is already pending.");
    }
    this.requestId = requestId;
    await this.callbacks.onPause?.(requestId);
  }

  async resumeWork(requestId: string): Promise<void> {
    if (this.requestId !== requestId) return;
    await this.callbacks.onResume?.(requestId);
    this.requestId = undefined;
  }

  async activeOperations(): Promise<number> {
    const value = await this.callbacks.activeOperations();
    if (!Number.isInteger(value) || value < 0) {
      throw new Error("Active operation count is invalid.");
    }
    return value;
  }

  async flush(): Promise<void> {
    await this.callbacks.flush();
  }

  async abortActiveOperations(): Promise<void> {
    await this.callbacks.abortActiveOperations();
  }
}
