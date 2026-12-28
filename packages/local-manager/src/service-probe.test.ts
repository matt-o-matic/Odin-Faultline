import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  EndpointSupervisorProbe,
  type SupervisorCommandRunner,
} from "./service-probe.js";

describe("EndpointSupervisorProbe", () => {
  it("uses the fixed user service query for a Linux Developer endpoint", async () => {
    const runner = commandRunner({ exitCode: 0, stdout: "active\n" });
    const result = await new EndpointSupervisorProbe({
      role: "developer",
      platform: "linux",
      runner,
    }).probe();

    expect(result).toEqual({
      healthy: true,
      detail: "Developer supervisor is active.",
    });
    expect(runner.run).toHaveBeenCalledWith("systemctl", [
      "--user",
      "is-active",
      "faultline-developer.service",
    ]);
  });

  it("uses the fixed machine service query for Linux Intake", async () => {
    const runner = commandRunner({ exitCode: 3, stdout: "inactive\n" });
    await expect(new EndpointSupervisorProbe({
      role: "intake",
      platform: "linux",
      runner,
    }).probe()).resolves.toEqual({
      healthy: false,
      detail: "Intake supervisor is not active.",
    });
    expect(runner.run).toHaveBeenCalledWith("systemctl", [
      "is-active",
      "faultline-intake.service",
    ]);
  });

  it("queries Windows services without accepting caller-selected commands", async () => {
    const developerRunner = commandRunner({
      exitCode: 0,
      stdout: "Running\r\n",
    });
    const intakeRunner = commandRunner({
      exitCode: 0,
      stdout: "Stopped\r\n",
    });

    await expect(new EndpointSupervisorProbe({
      role: "developer",
      platform: "windows",
      runner: developerRunner,
    }).probe()).resolves.toMatchObject({ healthy: true });
    await expect(new EndpointSupervisorProbe({
      role: "intake",
      platform: "windows",
      runner: intakeRunner,
    }).probe()).resolves.toMatchObject({ healthy: false });
    expect(developerRunner.run).toHaveBeenCalledWith(
      "powershell.exe",
      expect.arrayContaining([
        "-NonInteractive",
        "(Get-ScheduledTask -TaskName 'Faultline Developer' -ErrorAction Stop).State.ToString()",
      ]),
    );
    expect(intakeRunner.run).toHaveBeenCalledWith(
      "powershell.exe",
      expect.arrayContaining([
        "(Get-Service -Name 'FaultlineIntake' -ErrorAction Stop).Status.ToString()",
      ]),
    );
  });

  it("uses the owning GUI domain on macOS and ignores diagnostic output", async () => {
    const runner = commandRunner({
      exitCode: 0,
      stdout: "state = running\nsecret=must-not-appear",
    });
    await expect(new EndpointSupervisorProbe({
      role: "developer",
      platform: "macos",
      developerUserId: 502,
      runner,
    }).probe()).resolves.toEqual({
      healthy: true,
      detail: "Developer supervisor is active.",
    });
    expect(runner.run).toHaveBeenCalledWith("/bin/launchctl", [
      "print",
      "gui/502/com.faultline.developer",
    ]);
  });
});

function commandRunner(
  result: { exitCode: number; stdout: string },
): SupervisorCommandRunner {
  return {
    run: vi.fn(async () => result),
  };
}
