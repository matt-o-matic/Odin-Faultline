import type { AgentRuntime, CommandExecutionResult } from "./index.js";

export async function enableEndpointHardware(
  runtime: Pick<AgentRuntime, "inventory" | "upgradeHardwareKey" | "credentialProtection"> | undefined,
  input: { operationId: string; deviceId: string },
  publish: () => Promise<void>,
): Promise<CommandExecutionResult> {
  const agent = runtime?.inventory();
  if (!runtime || !agent || agent.deviceId !== input.deviceId
    || agent.platform.os !== "macos") {
    return { state: "rejected", message: "Hardware upgrade does not match this Mac Device." };
  }
  await runtime.upgradeHardwareKey();
  const protection = runtime.credentialProtection();
  if (protection.degraded || protection.kind !== "macos-secure-enclave") {
    throw new Error("The endpoint key is not protected by the Secure Enclave.");
  }
  await publish();
  return {
    state: "succeeded",
    message: "The endpoint key is protected by the Secure Enclave and its status is refreshed.",
    result: {
      operationId: input.operationId,
      deviceId: input.deviceId,
      hardwareBacked: true,
      provider: "macos_secure_enclave",
    },
  };
}
