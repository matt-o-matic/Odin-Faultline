// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceHardwareUpgradeProgress } from "@faultline/contracts";
import { MaintenanceUi } from "./maintenance-ui.js";
import type { DesktopManagerApi, DesktopStatus } from "./types.js";

beforeEach(() => {
  document.body.innerHTML = `<button id="maintenance-refresh"></button>
    <div id="maintenance-actions"></div><div id="update-history"></div>
    <div id="removal-dialog" hidden><button id="removal-close"></button>
    <form id="removal-form"></form><button id="offline-remove-submit"></button></div>`;
});

describe("hardware protection maintenance UI", () => {
  it("keeps an already protected binding without a journal read-only and does not infer endpoint protection", async () => {
    const status = vi.fn(async () => undefined);
    const upgrade = vi.fn();
    const ui = new MaintenanceUi({ hardwareUpgradeStatus: status, hardwareUpgrade: upgrade } as unknown as DesktopManagerApi, {
      refresh: vi.fn(), openAddRole: vi.fn(), notice: vi.fn(),
    });
    const value = installed();
    if (value.installed) value.status.assuranceLevel = "hardware_bound";
    ui.render(value);
    await vi.waitFor(() => expect(document.body.textContent).toContain("Endpoint protection has not been checked"));
    expect(button().textContent).toBe("Refresh status");
    button().click();
    await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(upgrade).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Device binding is already hardware protected");
    expect(document.body.textContent).not.toContain("Ready to enable");
  });

  it("shows incomplete endpoint progress, resumes explicitly, and preserves focus after refresh", async () => {
    let finish!: (result: DeviceHardwareUpgradeProgress) => void;
    const progress = pending();
    const status = vi.fn(async () => progress);
    const upgrade = vi.fn(() => new Promise<DeviceHardwareUpgradeProgress>((resolve) => { finish = resolve; }));
    const notice = vi.fn();
    const ui = new MaintenanceUi({ hardwareUpgradeStatus: status, hardwareUpgrade: upgrade } as unknown as DesktopManagerApi, {
      refresh: vi.fn(async () => undefined), openAddRole: vi.fn(), notice,
    });
    ui.render(installed());
    await vi.waitFor(() => expect(button().textContent).toBe("Resume"));
    expect(document.body.textContent).toContain("Device binding: Hardware");
    expect(document.body.textContent).toContain("Intake: Pending");
    expect(upgrade).not.toHaveBeenCalled();
    button().focus();
    ui.render(installed());
    await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(document.activeElement).toBe(button());
    button().click();
    expect(button().disabled).toBe(true);
    expect(document.body.textContent).toContain("Enabling hardware protection");
    finish({ ...progress, phase: "complete", endpoints: progress.endpoints.map((endpoint) => ({ ...endpoint, state: "succeeded" })), detail: "Hardware protection enabled." });
    await vi.waitFor(() => expect(button().textContent).toBe("Refresh status"));
    expect(document.activeElement).toBe(button());
    expect(document.body.textContent).toContain("Intake: Hardware protected");
    expect(notice).toHaveBeenCalledWith("Hardware protection enabled.", "success");
  });

  it("keeps failed progress visible without announcing success", async () => {
    const progress = pending();
    const notice = vi.fn();
    const ui = new MaintenanceUi({
      hardwareUpgradeStatus: vi.fn(async () => progress),
      hardwareUpgrade: vi.fn(async () => ({ ...progress, phase: "failed", detail: "Administrator permission was cancelled. Resume to continue." })),
    } as unknown as DesktopManagerApi, { refresh: vi.fn(async () => undefined), openAddRole: vi.fn(), notice });
    ui.render(installed());
    await vi.waitFor(() => expect(button().textContent).toBe("Resume"));
    button().click();
    await vi.waitFor(() => expect(notice).toHaveBeenCalledWith(expect.stringContaining("cancelled"), "error"));
    expect(button().textContent).toBe("Resume");
    expect(document.body.textContent).toContain("Administrator permission was cancelled");
    expect(notice).not.toHaveBeenCalledWith(expect.anything(), "success");
  });

  it("shows status failures safely as text and keeps an explicit retry action", async () => {
    const ui = new MaintenanceUi({ hardwareUpgradeStatus: vi.fn(async () => { throw new Error("<script>bad()</script>"); }) } as unknown as DesktopManagerApi, {
      refresh: vi.fn(), openAddRole: vi.fn(), notice: vi.fn(),
    });
    ui.render(installed());
    await vi.waitFor(() => expect(button().textContent).toBe("Try again"));
    expect(document.querySelector("#hardware-protection script")).toBeNull();
    expect(document.body.textContent).toContain("Needs attention");
  });
});

function button(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>("[data-maintenance-action=hardware]")!;
}

function pending(): DeviceHardwareUpgradeProgress {
  return {
    operationId: "hwu_fixture", phase: "waiting-endpoints", binding: "hardware", needsElevation: false,
    detail: "Waiting for Intake to connect.",
    endpoints: [
      { endpointId: "agt_developer", role: "developer", state: "succeeded" },
      { endpointId: "agt_intake", role: "intake", state: "pending" },
    ],
  };
}

function installed(): DesktopStatus {
  return {
    installed: true, appVersion: "0.2.0", actions: {
      enabled: true, canUpgradeHardware: true, repairRoles: ["developer", "intake"], addRoles: [], removableRoles: [], canRemoveDevice: false, canReconcileUpdate: true,
    },
    status: {
      schemaVersion: 1, deviceId: "dvc_fixture", hostname: "synthetic-mac", friendlyName: "Synthetic Mac", platform: { os: "macos", architecture: "arm64", version: "test" },
      enrollmentState: "active", assuranceLevel: "reduced", assuranceProvider: "macos_keychain", managerVersion: "0.2.0", updateState: "healthy", endpoints: [],
      brokerOrigin: "https://faultline.test", brokerConnection: "online", updatedAt: new Date().toISOString(),
    },
  };
}
