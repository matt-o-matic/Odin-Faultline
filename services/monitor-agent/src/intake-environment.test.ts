import { describe, expect, it } from "vitest";
import { intakeEnvironment } from "./intake-environment.js";

describe("Intake configuration compatibility", () => {
  it("keeps persisted defaults on their existing paths", () => {
    expect(intakeEnvironment({})).toEqual({
      port: 9682,
      bufferFile: "./data/monitor-event-buffer.json",
      bufferMax: 10_000,
      bufferBytes: 64 * 1024 * 1024,
      desiredStateFile: "./data/monitor-desired-state.json",
    });
  });

  it("accepts existing monitor settings and gives canonical Intake settings precedence", () => {
    const legacy = {
      FAULTLINE_MONITOR_PORT: "9682",
      FAULTLINE_MONITOR_BUFFER_FILE: "/private/legacy-buffer.json",
      FAULTLINE_MONITOR_BUFFER_MAX: "500",
      FAULTLINE_MONITOR_BUFFER_BYTES: "4096",
      FAULTLINE_MONITOR_DESIRED_STATE_FILE: "/private/legacy-state.json",
    };
    expect(intakeEnvironment(legacy)).toEqual({
      port: 9682,
      bufferFile: "/private/legacy-buffer.json",
      bufferMax: 500,
      bufferBytes: 4096,
      desiredStateFile: "/private/legacy-state.json",
    });
    expect(intakeEnvironment({
      ...legacy,
      FAULTLINE_INTAKE_PORT: "9686",
      FAULTLINE_INTAKE_BUFFER_FILE: "/private/intake-buffer.json",
      FAULTLINE_INTAKE_BUFFER_MAX: "600",
      FAULTLINE_INTAKE_BUFFER_BYTES: "8192",
      FAULTLINE_INTAKE_DESIRED_STATE_FILE: "/private/intake-state.json",
    })).toEqual({
      port: 9686,
      bufferFile: "/private/intake-buffer.json",
      bufferMax: 600,
      bufferBytes: 8192,
      desiredStateFile: "/private/intake-state.json",
    });
  });
});
