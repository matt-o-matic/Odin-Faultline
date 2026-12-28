import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  CONTRACT_VERSION,
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import {
  CliExitCode,
  runAgentCli,
  type AgentCliIo,
  type AgentCliServices,
} from "./application.js";

describe("runAgentCli", () => {
  it("opens the terminal manager by default only on an interactive TTY", async () => {
    const fixture = createFixture(true);
    fixture.io.question = vi.fn(async () => "q");

    const code = await runAgentCli([], fixture.io, fixture.services);

    expect(code).toBe(CliExitCode.success);
    expect(fixture.stdout.join("")).toContain("Faultline local manager");
    expect(fixture.services.status).toHaveBeenCalled();
  });

  it("emits a stable JSON envelope for scriptable status", async () => {
    const fixture = createFixture(false);
    const code = await runAgentCli(
      ["status", "--json"],
      fixture.io,
      fixture.services,
    );

    expect(code).toBe(CliExitCode.success);
    expect(JSON.parse(fixture.stdout.join(""))).toMatchObject({
      schemaVersion: 1,
      command: "status",
      ok: true,
      data: {
        deviceId: "dvc_cli-test",
      },
    });
    expect(fixture.stderr).toEqual([]);
  });

  it("uses a distinct unhealthy exit code without hiding diagnostics", async () => {
    const fixture = createFixture(false);
    fixture.services.doctor = vi.fn(async () => [{
      id: "service-developer",
      state: "fail",
      summary: "Developer is unhealthy.",
      repairable: true,
    }]);
    const code = await runAgentCli(
      ["doctor", "--json"],
      fixture.io,
      fixture.services,
    );

    expect(code).toBe(CliExitCode.unhealthy);
    expect(JSON.parse(fixture.stdout.join(""))).toMatchObject({
      ok: true,
      data: [{ state: "fail" }],
    });
  });

  it("requires explicit non-interactive removal confirmation", async () => {
    const fixture = createFixture(false);
    const code = await runAgentCli(
      ["remove", "--json"],
      fixture.io,
      fixture.services,
    );

    expect(code).toBe(CliExitCode.usage);
    expect(fixture.services.remove).not.toHaveBeenCalled();
    expect(JSON.parse(fixture.stderr.join(""))).toMatchObject({
      ok: false,
      error: { code: "usage" },
    });
  });

  it("passes only typed cleanup choices after confirmation", async () => {
    const fixture = createFixture(false);
    const code = await runAgentCli([
      "remove",
      "--role",
      "developer",
      "--remove-worktrees",
      "--keep-metadata",
      "--offline",
      "--yes",
      "--json",
    ], fixture.io, fixture.services);

    expect(code).toBe(CliExitCode.success);
    expect(fixture.services.remove).toHaveBeenCalledWith({
      endpointRole: "developer",
      removeWorktrees: true,
      removeMetadata: false,
      allowOffline: true,
    });
  });

  it("keeps interactive enrollment out of pipes and JSON output", async () => {
    const fixture = createFixture(false);
    const code = await runAgentCli([
      "enroll",
      "--installer",
      "/tmp/faultline.run",
    ], fixture.io, fixture.services);

    expect(code).toBe(CliExitCode.usage);
    expect(fixture.services.enroll).not.toHaveBeenCalled();
  });

  it("captures signed-installer repair output in JSON mode", async () => {
    const fixture = createFixture(false);
    const code = await runAgentCli([
      "repair",
      "--installer",
      "/tmp/faultline.run",
      "--role",
      "all",
      "--json",
    ], fixture.io, fixture.services);

    expect(code).toBe(CliExitCode.success);
    expect(fixture.services.repairInstaller).toHaveBeenCalledWith(
      "/tmp/faultline.run",
      "all",
      true,
    );
    expect(JSON.parse(fixture.stdout.join(""))).toMatchObject({
      command: "repair",
      ok: true,
    });
  });

  it("runs the package upgrade without enrollment input", async () => {
    const fixture = createFixture(false);
    const code = await runAgentCli([
      "package-upgrade",
      "--payload-root",
      "/tmp/faultline",
    ], fixture.io, fixture.services);

    expect(code).toBe(CliExitCode.success);
    expect(fixture.services.upgrade).toHaveBeenCalledWith("/tmp/faultline");
    expect(fixture.services.install).not.toHaveBeenCalled();
    expect(fixture.services.enroll).not.toHaveBeenCalled();
    expect(fixture.stdout.join("")).toContain(
      "Faultline Device 0.1.0 -> 0.2.0 succeeded.",
    );
  });
});

function createFixture(interactive: boolean) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: AgentCliIo = {
    interactive,
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    question: vi.fn(async () => ""),
    secret: vi.fn(async () => ""),
  };
  const services: AgentCliServices = {
    status: vi.fn(async () => testStatus()),
    engines: vi.fn(async () => [{
      id: "t3",
      label: "T3 Code",
      state: "attention" as const,
      detail: "T3 credential file could not be read.",
    }]),
    logs: vi.fn(async () => []),
    doctor: vi.fn(async () => []),
    supportBundle: vi.fn(async () => ({
      bundleId: "support_cli",
      createdAt: "2026-07-24T12:00:00.000Z",
      file: "faultline-support.json",
      path: "/tmp/faultline-support.json",
      size: 1024,
      sha256: "a".repeat(64),
    })),
    update: vi.fn(async () => testStatus()),
    repairPackage: vi.fn(async () => ({
      operationId: "rep_cli-test",
      roles: ["developer"],
      resumed: false,
    })),
    repairInstaller: vi.fn(async () => undefined),
    remove: vi.fn(async () => ({
      brokerNotified: true,
      localCleanupStarted: false,
      detail: "The Hub accepted removal.",
    })),
    enroll: vi.fn(async () => undefined),
    install: vi.fn(async () => ({
      deviceId: "dvc_cli-test",
      authorizedRoles: ["developer"],
    })),
    upgrade: vi.fn(async () => ({
      fromVersion: "0.1.0",
      toVersion: "0.2.0",
    })),
    machineEnrollment: vi.fn(async () => undefined),
    verify: vi.fn(async () => ({
      version: "0.1.0",
      platform: "linux",
      architecture: "x64",
      componentCount: 8,
    })),
  };
  return { io, services, stdout, stderr };
}

function testStatus(): LocalDeviceStatusProjection {
  return {
    schemaVersion: CONTRACT_VERSION,
    deviceId: "dvc_cli-test",
    hostname: "headless",
    friendlyName: "Headless station",
    platform: { os: "linux", architecture: "x64", version: "test" },
    enrollmentState: "active",
    assuranceLevel: "hardware_bound",
    assuranceProvider: "linux_tpm",
    managerVersion: "0.1.0",
    updateState: "healthy",
    endpoints: [],
    brokerOrigin: "https://faultline.test",
    brokerConnection: "online",
    updatedAt: "2026-07-24T12:00:00.000Z",
  };
}
