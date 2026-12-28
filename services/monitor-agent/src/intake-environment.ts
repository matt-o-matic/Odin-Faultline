import { PORTS } from "@faultline/contracts";

export function intakeEnvironment(environment: NodeJS.ProcessEnv) {
  return {
    port: Number(environment.FAULTLINE_INTAKE_PORT
      ?? environment.FAULTLINE_MONITOR_PORT ?? PORTS.intake),
    bufferFile: environment.FAULTLINE_INTAKE_BUFFER_FILE
      ?? environment.FAULTLINE_MONITOR_BUFFER_FILE ?? "./data/monitor-event-buffer.json",
    bufferMax: Number(environment.FAULTLINE_INTAKE_BUFFER_MAX
      ?? environment.FAULTLINE_MONITOR_BUFFER_MAX ?? 10_000),
    bufferBytes: Number(environment.FAULTLINE_INTAKE_BUFFER_BYTES
      ?? environment.FAULTLINE_MONITOR_BUFFER_BYTES ?? 64 * 1024 * 1024),
    desiredStateFile: environment.FAULTLINE_INTAKE_DESIRED_STATE_FILE
      ?? environment.FAULTLINE_MONITOR_DESIRED_STATE_FILE ?? "./data/monitor-desired-state.json",
  };
}
