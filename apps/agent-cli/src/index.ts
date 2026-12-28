import { runAgentCli } from "./application.js";
import { InstalledAgentCliRuntime } from "./runtime.js";
import { ProcessTerminalIo } from "./terminal-io.js";
import { currentLinuxOwner } from "./linux-user-context.js";

declare const __FAULTLINE_DEVICE_RELEASE_TRUST__: string;
declare const __FAULTLINE_BROKER_ORIGIN__: string;

process.title = "Faultline";

const io = new ProcessTerminalIo();
const runtime = new InstalledAgentCliRuntime(
  io,
  embeddedReleaseTrust(),
  embeddedBrokerOrigin(),
  process.platform === "linux" && process.getuid?.() !== 0
    ? currentLinuxOwner().paths
    : undefined,
);
process.exitCode = await runAgentCli(process.argv.slice(2), io, runtime);

function embeddedReleaseTrust(): string {
  return typeof __FAULTLINE_DEVICE_RELEASE_TRUST__ === "string"
    ? __FAULTLINE_DEVICE_RELEASE_TRUST__
    : "";
}

function embeddedBrokerOrigin(): string {
  return typeof __FAULTLINE_BROKER_ORIGIN__ === "string"
    ? __FAULTLINE_BROKER_ORIGIN__
    : "";
}
