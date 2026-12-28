import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

export interface PlatformCommandRunner {
  run(command: string, args: string[]): Promise<void>;
}

export class ExecFileCommandRunner implements PlatformCommandRunner {
  async run(command: string, args: string[]): Promise<void> {
    await execute(command, args, {
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
  }
}

export function safeConfigurationValue(value: string): string {
  if (/[\0\r\n]/.test(value)) throw new Error("Service configuration values cannot contain control characters.");
  return value;
}
