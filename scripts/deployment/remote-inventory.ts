import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { DeploymentProfile } from "./deployment-profile.js";

export interface InventoryRequest {
  host: string;
  domain: string;
}

export interface RemoteInventoryRunner {
  run(
    command: string,
    arguments_: readonly string[],
    input: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export async function inventoryRemoteHub(
  profile: DeploymentProfile,
  request: InventoryRequest,
  runner: RemoteInventoryRunner = new SshInventoryRunner(),
): Promise<string> {
  if (request.host !== profile.ssh.target) {
    throw new Error("The requested SSH target is not approved by the profile.");
  }
  if (request.domain !== profile.domain) {
    throw new Error("The requested public domain is not approved by the profile.");
  }
  const script = await readFile("deploy/ubuntu/inventory.sh", "utf8");
  const result = await runner.run(
    "ssh",
    inventorySshArguments(profile),
    script,
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Read-only remote inventory failed with exit code ${result.exitCode}.`,
    );
  }
  if (
    !result.stdout.includes("faultline-inventory-v1:begin")
    || !result.stdout.includes("faultline-inventory-v1:end")
  ) {
    throw new Error("Read-only remote inventory returned an incomplete report.");
  }
  return result.stdout;
}

export function inventorySshArguments(
  profile: DeploymentProfile,
): readonly string[] {
  return [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
    "--",
    profile.ssh.target,
    "sudo",
    "--non-interactive",
    "bash",
    "-s",
    "--",
    "--profile",
    profile.id,
  ];
}

class SshInventoryRunner implements RemoteInventoryRunner {
  run(
    command: string,
    arguments_: readonly string[],
    input: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (command !== "ssh") {
      throw new Error("Remote inventory permits only the SSH executable.");
    }
    return new Promise((resolveRun, rejectRun) => {
      const child = spawn(command, [...arguments_], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.once("error", (error) => {
        rejectRun(error);
      });
      child.once("exit", (code) => {
        resolveRun({ exitCode: code ?? 1, stdout, stderr });
      });
      child.stdin.end(input);
    });
  }
}
