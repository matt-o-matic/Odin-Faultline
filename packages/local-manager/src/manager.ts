import type {
  LocalDeviceStatusProjection,
  LocalDiagnosticResult,
} from "@faultline/contracts";
import type { BoundedLogReader, LocalLogExcerpt, ManagedLog } from "./log-reader.js";
import type { LocalDoctor } from "./doctor.js";
import type { LocalStatusRepository } from "./status-repository.js";

export interface RemovalOptions {
  removeWorktrees: boolean;
  removeMetadata: boolean;
}

export interface LocalLifecycleActions {
  enroll(pairingKey: string, reducedAssuranceAcknowledged: boolean): Promise<LocalDeviceStatusProjection>;
  repair(): Promise<LocalDeviceStatusProjection>;
  reconcileUpdate(): Promise<LocalDeviceStatusProjection>;
  remove(options: RemovalOptions): Promise<void>;
}

export class LocalManager {
  constructor(
    private readonly statusRepository: LocalStatusRepository,
    private readonly logReader: BoundedLogReader,
    private readonly doctorRunner: LocalDoctor,
    private readonly lifecycle: LocalLifecycleActions,
  ) {}

  async status(): Promise<LocalDeviceStatusProjection> {
    const status = await this.statusRepository.read();
    if (!status) throw new Error("Faultline is not installed or has not produced local status.");
    return status;
  }

  logs(component?: ManagedLog["component"], maximumBytes?: number): Promise<LocalLogExcerpt[]> {
    return this.logReader.read(component, maximumBytes);
  }

  doctor(): Promise<LocalDiagnosticResult[]> {
    return this.doctorRunner.run();
  }

  enroll(pairingKey: string, reducedAssuranceAcknowledged: boolean): Promise<LocalDeviceStatusProjection> {
    if (!/^flk_[A-Za-z0-9_-]{32,240}$/.test(pairingKey)) throw new Error("Pairing key format is invalid.");
    return this.lifecycle.enroll(pairingKey, reducedAssuranceAcknowledged);
  }

  repair(): Promise<LocalDeviceStatusProjection> {
    return this.lifecycle.repair();
  }

  update(): Promise<LocalDeviceStatusProjection> {
    return this.lifecycle.reconcileUpdate();
  }

  remove(options: RemovalOptions): Promise<void> {
    return this.lifecycle.remove(options);
  }
}
