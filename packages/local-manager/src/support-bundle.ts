import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
  LocalDeviceStatusProjectionSchema,
  LocalDiagnosticResultSchema,
  redactCredentials,
  type LocalDeviceStatusProjection,
  type LocalDiagnosticResult,
} from "@faultline/contracts";
import { assertPathContained } from "@faultline/platform-paths";
import type {
  BoundedLogReader,
  LocalLogExcerpt,
} from "./log-reader.js";
import type { LocalDoctor } from "./doctor.js";
import type { LocalStatusRepository } from "./status-repository.js";

const maximumBundleBytes = 8 * 1024 * 1024;
const maximumMonitoredSamples = 20;
const maximumMonitoredSampleBytes = 64 * 1024;

export interface MonitoredSupportSample {
  sourceId: string;
  observedAt: string;
  content: string;
}

export interface RedactedSupportSample {
  sourceId: string;
  observedAt: string;
  content: string;
}

export interface MonitoredSupportEvidenceSource {
  collect(): Promise<readonly MonitoredSupportSample[]>;
}

export interface SupportBundleRedactor {
  redact(
    samples: readonly MonitoredSupportSample[],
  ): Promise<readonly RedactedSupportSample[]>;
}

export interface LocalSupportRepairEvidence {
  operationId: string;
  releaseVersion: string;
  roles: Array<"developer" | "intake">;
  state:
    | "verifying-identity"
    | "restoring-components"
    | "verifying-health"
    | "healthy"
    | "failed";
  attempt: number;
  startedAt: string;
  updatedAt: string;
  detail?: string;
}

export interface LocalSupportUpdateEvidence {
  desiredVersion: string;
  currentVersion: string;
  previousVersion?: string;
  state: string;
  requestedAt: string;
  startedAt?: string;
  completedAt?: string;
  failureDetail?: string;
  rollbackDetail?: string;
}

export interface LocalSupportLifecycleEvidence {
  update?: LocalSupportUpdateEvidence;
  repairs: LocalSupportRepairEvidence[];
  unavailableScopes: string[];
}

export interface LocalSupportLifecycleEvidenceSource {
  collect(): Promise<LocalSupportLifecycleEvidence>;
}

export interface LocalSupportBundleArtifact {
  bundleId: string;
  createdAt: string;
  file: string;
  path: string;
  size: number;
  sha256: string;
}

export interface LocalSupportBundleOptions {
  outputRoot: string;
  ownedRoot: string;
  statusRepository: LocalStatusRepository;
  doctor: LocalDoctor;
  logReader: BoundedLogReader;
  redactor?: SupportBundleRedactor;
  monitoredEvidence?: MonitoredSupportEvidenceSource;
  lifecycleEvidence?: LocalSupportLifecycleEvidenceSource;
  collectionTimeoutMs?: number;
  now?: () => Date;
}

export class LocalSupportBundleGenerator {
  private readonly outputRoot: string;
  private readonly now: () => Date;

  constructor(private readonly options: LocalSupportBundleOptions) {
    this.outputRoot = assertPathContained(
      resolve(options.outputRoot),
      resolve(options.ownedRoot),
      true,
    );
    this.now = options.now ?? (() => new Date());
  }

  async create(): Promise<LocalSupportBundleArtifact> {
    const status = await this.requiredStatus();
    const [diagnostics, logs, monitoredEvidence, lifecycleEvidence] =
      await withTimeout(Promise.all([
        this.options.doctor.run(),
        this.options.logReader.read(undefined, 256 * 1024),
        this.monitoredEvidence(),
        this.options.lifecycleEvidence?.collect()
          .then(validateLifecycleEvidence)
          ?? Promise.resolve({
            repairs: [],
            unavailableScopes: ["lifecycle-evidence-provider"],
          }),
      ]), this.options.collectionTimeoutMs);
    const createdAt = this.now().toISOString();
    const bundleId = `support_${randomUUID().replaceAll("-", "")}`;
    const document = deepRedact({
      schemaVersion: 1,
      bundleId,
      createdAt,
      platform: {
        os: status.platform.os,
        architecture: status.platform.architecture,
        version: status.platform.version,
      },
      device: status,
      diagnostics: diagnostics.map(validateDiagnostic),
      faultlineLogs: logs.map(validateLog),
      lifecycleEvidence,
      monitoredEvidence,
    });
    const content = Buffer.from(`${JSON.stringify(document, null, 2)}\n`);
    if (content.byteLength > maximumBundleBytes) {
      throw new Error("Support bundle exceeded the 8 MiB safety limit.");
    }
    await mkdir(this.outputRoot, { recursive: true });
    const filename =
      `faultline-support-${createdAt.replace(/[:.]/g, "-")}-${bundleId.slice(-8)}.json`;
    const path = assertPathContained(
      resolve(this.outputRoot, filename),
      this.outputRoot,
    );
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    const size = (await stat(path)).size;
    return {
      bundleId,
      createdAt,
      file: basename(path),
      path,
      size,
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  }

  private async requiredStatus(): Promise<LocalDeviceStatusProjection> {
    const status = await this.options.statusRepository.read();
    if (!status) {
      throw new Error(
        "A completed Device installation is required for a support bundle.",
      );
    }
    return LocalDeviceStatusProjectionSchema.parse(status);
  }

  private async monitoredEvidence(): Promise<{
    state: "included" | "unavailable";
    detail: string;
    samples: RedactedSupportSample[];
  }> {
    const { monitoredEvidence, redactor } = this.options;
    if (!monitoredEvidence || !redactor) {
      return {
        state: "unavailable",
        detail:
          "Redacted monitored application-log evidence is not available on this Device.",
        samples: [],
      };
    }
    const raw = (await monitoredEvidence.collect())
      .slice(0, maximumMonitoredSamples)
      .map(validateRawSample);
    const redacted = await redactor.redact(raw);
    return {
      state: "included",
      detail: "Monitored application-log evidence was redacted before inclusion.",
      samples: redacted
        .slice(0, maximumMonitoredSamples)
        .map(validateRedactedSample),
    };
  }
}

function validateLifecycleEvidence(
  value: LocalSupportLifecycleEvidence,
): LocalSupportLifecycleEvidence {
  if (!value
    || !Array.isArray(value.repairs)
    || value.repairs.length > 20
    || !Array.isArray(value.unavailableScopes)
    || value.unavailableScopes.length > 10
    || value.unavailableScopes.some((scope) =>
      typeof scope !== "string" || !/^[a-z0-9-]{1,120}$/.test(scope))) {
    throw new Error("Lifecycle support evidence is invalid.");
  }
  const repairs = value.repairs.map((repair) => {
    if (!repair
      || !/^rep_[A-Za-z0-9._-]{8,200}$/.test(repair.operationId)
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(
        repair.releaseVersion,
      )
      || !Array.isArray(repair.roles)
      || repair.roles.length < 1
      || repair.roles.length > 2
      || repair.roles.some((role) =>
        role !== "developer" && role !== "intake")
      || ![
        "verifying-identity",
        "restoring-components",
        "verifying-health",
        "healthy",
        "failed",
      ].includes(repair.state)
      || !Number.isInteger(repair.attempt)
      || repair.attempt < 1
      || Number.isNaN(Date.parse(repair.startedAt))
      || Number.isNaN(Date.parse(repair.updatedAt))
      || (repair.detail !== undefined
        && repair.detail.length > 2_000)) {
      throw new Error("Repair support evidence is invalid.");
    }
    return repair;
  });
  const update = value.update
    ? validateUpdateEvidence(value.update)
    : undefined;
  return {
    ...(update ? { update } : {}),
    repairs,
    unavailableScopes: [...new Set(value.unavailableScopes)],
  };
}

function validateUpdateEvidence(
  update: LocalSupportUpdateEvidence,
): LocalSupportUpdateEvidence {
  const versions = [
    update.desiredVersion,
    update.currentVersion,
    update.previousVersion,
  ].filter((value): value is string => value !== undefined);
  if (versions.some((version) =>
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(version))
    || typeof update.state !== "string"
    || !/^[a-z_]{1,40}$/.test(update.state)
    || Number.isNaN(Date.parse(update.requestedAt))
    || [update.startedAt, update.completedAt]
      .filter((value): value is string => value !== undefined)
      .some((value) => Number.isNaN(Date.parse(value)))
    || [update.failureDetail, update.rollbackDetail]
      .filter((value): value is string => value !== undefined)
      .some((value) => value.length > 2_000)) {
    throw new Error("Update support evidence is invalid.");
  }
  return update;
}

function validateDiagnostic(
  value: LocalDiagnosticResult,
): LocalDiagnosticResult {
  return LocalDiagnosticResultSchema.parse(value);
}

function validateLog(value: LocalLogExcerpt): LocalLogExcerpt {
  if (!["manager", "developer", "intake", "updater", "installer"]
    .includes(value.component)
    || !value.file
    || value.file.length > 255
    || Buffer.byteLength(value.content) > 1024 * 1024) {
    throw new Error("Faultline support log evidence is invalid.");
  }
  return value;
}

function validateRawSample(
  value: MonitoredSupportSample,
): MonitoredSupportSample {
  validateSampleMetadata(value);
  if (Buffer.byteLength(value.content) > maximumMonitoredSampleBytes) {
    throw new Error("Monitored support evidence exceeded its safety limit.");
  }
  return value;
}

function validateRedactedSample(
  value: RedactedSupportSample,
): RedactedSupportSample {
  validateSampleMetadata(value);
  if (Buffer.byteLength(value.content) > maximumMonitoredSampleBytes) {
    throw new Error("Redacted support evidence exceeded its safety limit.");
  }
  return {
    ...value,
    content: redactCredentials(value.content),
  };
}

function validateSampleMetadata(
  value: MonitoredSupportSample | RedactedSupportSample,
): void {
  if (!value
    || typeof value.sourceId !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value.sourceId)
    || typeof value.observedAt !== "string"
    || Number.isNaN(Date.parse(value.observedAt))
    || typeof value.content !== "string") {
    throw new Error("Monitored support evidence is invalid.");
  }
}

function deepRedact(value: unknown): unknown {
  if (typeof value === "string") return redactCredentials(value);
  if (Array.isArray(value)) return value.map(deepRedact);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      deepRedact(child),
    ]),
  );
}

async function withTimeout<T>(
  operation: Promise<T>,
  milliseconds: number | undefined,
): Promise<T> {
  if (milliseconds === undefined || !Number.isFinite(milliseconds) || milliseconds <= 0) return operation;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(
            `Support-bundle collection exceeded its configured ${milliseconds}ms deadline.`,
          )),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
