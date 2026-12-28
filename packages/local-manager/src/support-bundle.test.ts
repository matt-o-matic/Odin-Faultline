import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import { SoftwarePlatformCryptoProvider } from "@faultline/platform-crypto";
import { LocalDoctor } from "./doctor.js";
import { BoundedLogReader } from "./log-reader.js";
import { LocalStatusRepository } from "./status-repository.js";
import {
  LocalSupportBundleGenerator,
  type MonitoredSupportSample,
  type MonitoredSupportEvidenceSource,
  type LocalSupportLifecycleEvidenceSource,
  type SupportBundleRedactor,
} from "./support-bundle.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("LocalSupportBundleGenerator", () => {
  it("writes a bounded credential-redacted bundle inside the owned root", async () => {
    const fixture = await supportFixture();
    const artifact = await fixture.generator.create();
    const document = JSON.parse(await readFile(artifact.path, "utf8"));

    expect(artifact.path.startsWith(fixture.outputRoot)).toBe(true);
    expect(artifact.size).toBeLessThan(8 * 1024 * 1024);
    expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(document).toMatchObject({
      schemaVersion: 1,
      device: {
        deviceId: "dvc_support-bundle",
      },
      monitoredEvidence: {
        state: "unavailable",
        samples: [],
      },
    });
    const serialized = JSON.stringify(document);
    expect(serialized).toContain("authorization=[redacted]");
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("Bearer abcdefghijklmnopqrstuvwxyz");
  });

  it("never collects raw monitored logs without a redactor", async () => {
    const evidence: MonitoredSupportEvidenceSource = {
      collect: vi.fn(async () => [{
        sourceId: "production-api",
        observedAt: new Date().toISOString(),
        content: "raw production content",
      }]),
    };
    const fixture = await supportFixture({ monitoredEvidence: evidence });
    const artifact = await fixture.generator.create();
    const document = JSON.parse(await readFile(artifact.path, "utf8"));

    expect(evidence.collect).not.toHaveBeenCalled();
    expect(document.monitoredEvidence.state).toBe("unavailable");
    expect(JSON.stringify(document)).not.toContain("raw production content");
  });

  it("includes only the redactor result when both boundaries are present", async () => {
    const evidence: MonitoredSupportEvidenceSource = {
      collect: vi.fn(async () => [{
        sourceId: "production-api",
        observedAt: "2026-07-24T12:00:00.000Z",
        content: "email=user@example.com password=raw-secret",
      }]),
    };
    const redactor: SupportBundleRedactor = {
      redact: vi.fn(async (samples: readonly MonitoredSupportSample[]) =>
        samples.map((sample) => ({
        ...sample,
        content: "classification=fatal user=[redacted]",
      }))),
    };
    const fixture = await supportFixture({
      monitoredEvidence: evidence,
      redactor,
    });
    const artifact = await fixture.generator.create();
    const document = JSON.parse(await readFile(artifact.path, "utf8"));

    expect(evidence.collect).toHaveBeenCalledOnce();
    expect(redactor.redact).toHaveBeenCalledOnce();
    expect(document.monitoredEvidence).toMatchObject({
      state: "included",
      samples: [{
        sourceId: "production-api",
        content: "classification=fatal user=[redacted]",
      }],
    });
    expect(JSON.stringify(document)).not.toContain("raw-secret");
    expect(JSON.stringify(document)).not.toContain("user@example.com");
  });

  it("includes bounded lifecycle evidence and redacts its safe detail", async () => {
    const lifecycleEvidence: LocalSupportLifecycleEvidenceSource = {
      collect: vi.fn(async () => ({
        update: {
          desiredVersion: "0.2.0",
          currentVersion: "0.1.0",
          state: "rolled_back",
          requestedAt: "2026-07-24T10:00:00.000Z",
          completedAt: "2026-07-24T10:02:00.000Z",
          rollbackDetail: "authorization=secret-value",
        },
        repairs: [{
          operationId: "rep_support-bundle",
          releaseVersion: "0.1.0",
          roles: ["developer"] as Array<"developer" | "intake">,
          state: "healthy" as const,
          attempt: 1,
          startedAt: "2026-07-24T11:00:00.000Z",
          updatedAt: "2026-07-24T11:01:00.000Z",
          detail: "Signed component health verified.",
        }],
        unavailableScopes: [],
      })),
    };
    const fixture = await supportFixture({ lifecycleEvidence });
    const artifact = await fixture.generator.create();
    const document = JSON.parse(await readFile(artifact.path, "utf8"));

    expect(lifecycleEvidence.collect).toHaveBeenCalledOnce();
    expect(document.lifecycleEvidence).toMatchObject({
      update: {
        state: "rolled_back",
        rollbackDetail: "authorization=[redacted]",
      },
      repairs: [{
        operationId: "rep_support-bundle",
        state: "healthy",
      }],
      unavailableScopes: [],
    });
    expect(JSON.stringify(document)).not.toContain("secret-value");
  });

  it("rejects an output root outside the Faultline-owned root", async () => {
    const root = await temporaryDirectory();
    const fixture = await supportFixture({ root });
    expect(() => new LocalSupportBundleGenerator({
      ...fixture.options,
      outputRoot: join(root, "..", "outside"),
    })).toThrow(/outside/i);
  });

  it("fails closed when collection does not complete by its deadline", async () => {
    const fixture = await supportFixture();
    const generator = new LocalSupportBundleGenerator({
      ...fixture.options,
      doctor: {
        run: () => new Promise(() => undefined),
      } as LocalDoctor,
      collectionTimeoutMs: 5,
    });

    await expect(generator.create()).rejects.toThrow(
      /collection exceeded its configured 5ms deadline/i,
    );
  });
});

async function supportFixture(input: {
  root?: string;
  monitoredEvidence?: MonitoredSupportEvidenceSource;
  redactor?: SupportBundleRedactor;
  lifecycleEvidence?: LocalSupportLifecycleEvidenceSource;
} = {}) {
  const root = input.root ?? await temporaryDirectory();
  const dataRoot = join(root, "faultline-data");
  const outputRoot = join(dataRoot, "support");
  const logRoot = join(dataRoot, "logs");
  const logPath = join(logRoot, "manager.log");
  await mkdir(logRoot, { recursive: true });
  await writeFile(
    logPath,
    "authorization=secret-value\nBearer abcdefghijklmnopqrstuvwxyz\n",
    "utf8",
  );
  const statusRepository = new LocalStatusRepository(
    join(dataRoot, "status.json"),
  );
  await statusRepository.write(testStatus());
  const logReader = new BoundedLogReader([{
    component: "manager",
    path: logPath,
    ownedRoot: logRoot,
  }]);
  const doctor = new LocalDoctor({
    brokerOrigin: "https://faultline.test",
    requiredPaths: [dataRoot],
    services: [],
    crypto: new SoftwarePlatformCryptoProvider(
      join(dataRoot, "crypto"),
      undefined,
      { storagePlatform: "linux" },
    ),
    fetch: async () => new Response(undefined, { status: 204 }),
  });
  const options = {
    outputRoot,
    ownedRoot: dataRoot,
    statusRepository,
    doctor,
    logReader,
    monitoredEvidence: input.monitoredEvidence,
    redactor: input.redactor,
    lifecycleEvidence: input.lifecycleEvidence,
    now: () => new Date("2026-07-24T12:00:00.000Z"),
  };
  return {
    generator: new LocalSupportBundleGenerator(options),
    options,
    outputRoot,
  };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-support-bundle-"));
  temporaryDirectories.push(directory);
  return directory;
}

function testStatus(): LocalDeviceStatusProjection {
  return {
    schemaVersion: 1,
    deviceId: "dvc_support-bundle",
    hostname: "workstation",
    friendlyName: "Workstation",
    platform: { os: "linux", architecture: "x64", version: "test" },
    enrollmentState: "active",
    assuranceLevel: "reduced",
    assuranceProvider: "linux_restricted_file",
    managerVersion: "0.1.0",
    updateState: "idle",
    endpoints: [],
    brokerOrigin: "https://faultline.test",
    brokerConnection: "online",
    safeDetail: "authorization=secret-value",
    updatedAt: new Date().toISOString(),
  };
}
