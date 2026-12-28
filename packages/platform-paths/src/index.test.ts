import { describe, expect, it } from "vitest";
import { assertPathContained, faultlinePlatformPaths } from "./index.js";

describe("faultlinePlatformPaths", () => {
  it("centralizes Windows user and machine roots", () => {
    const paths = faultlinePlatformPaths({
      platform: "windows",
      home: "C:\\Users\\test",
      localAppData: "C:\\Users\\test\\AppData\\Local",
      programFiles: "C:\\Program Files",
      programData: "C:\\ProgramData",
    });
    expect(paths.user.developerInstall).toBe("C:\\Users\\test\\AppData\\Local\\Faultline\\app");
    expect(paths.machine.install).toBe("C:\\Program Files\\Faultline");
    expect(paths.machine.data).toBe("C:\\ProgramData\\Faultline\\data");
    expect(paths.supervision.developerRegistrationRoot)
      .toBe("C:\\Users\\test\\AppData\\Local\\Faultline\\config\\services");
  });

  it("keeps headless Linux user state under XDG roots and Intake under system roots", () => {
    const paths = faultlinePlatformPaths({
      platform: "linux",
      home: "/home/test",
      xdgDataHome: "/home/test/.local/share",
      xdgConfigHome: "/home/test/.config",
      xdgStateHome: "/home/test/.local/state",
      xdgRuntimeDir: "/run/user/1000",
    });
    expect(paths.user.developerInstall).toBe("/home/test/.local/share/faultline/app");
    expect(paths.user.runtime).toBe("/run/user/1000/faultline");
    expect(paths.machine.install).toBe("/opt/faultline");
    expect(paths.machine.data).toBe("/var/lib/faultline");
    expect(paths.supervision.developerRegistrationRoot)
      .toBe("/home/test/.config/systemd/user");
  });

  it("rejects broad roots and path escapes before destructive operations", () => {
    expect(assertPathContained("/var/lib/faultline/releases/1.0.0", "/var/lib/faultline"))
      .toBe("/var/lib/faultline/releases/1.0.0");
    expect(() => assertPathContained("/var/lib/faultline", "/var/lib/faultline")).toThrow("outside");
    expect(() => assertPathContained("/var/lib/other", "/var/lib/faultline")).toThrow("outside");
  });
});
