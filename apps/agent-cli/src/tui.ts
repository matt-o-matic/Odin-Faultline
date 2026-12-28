import { redactCredentials } from "@faultline/contracts";
import type {
  AgentCliIo,
  AgentCliServices,
} from "./application.js";
import type {
  CliLogComponent,
  CliRoleSelection,
} from "./command.js";

export async function runTerminalMenu(
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<void> {
  let running = true;
  while (running) {
    io.stdout("\nFaultline local manager\n");
    await renderSummary(io, services);
    io.stdout([
      "",
      "  1  Refresh status",
      "  2  Run diagnostics",
      "  3  View component logs",
      "  4  Create support bundle",
      "  5  Reconcile broker-selected update",
      "  6  Repair from signed installer",
      "  7  Enroll or add a role",
      "  8  Remove a role or this Device",
      "  q  Quit",
      "",
    ].join("\n"));
    const choice = (await io.question("Choose an action: "))
      .trim()
      .toLowerCase();
    try {
      if (choice === "1" || choice === "") continue;
      if (choice === "2") await diagnostics(io, services);
      else if (choice === "3") await logs(io, services);
      else if (choice === "4") await supportBundle(io, services);
      else if (choice === "5") await update(io, services);
      else if (choice === "6") await repair(io, services);
      else if (choice === "7") await enroll(io, services);
      else if (choice === "8") await remove(io, services);
      else if (choice === "q" || choice === "quit" || choice === "0") {
        running = false;
      } else {
        io.stderr("Choose one of the listed actions.\n");
      }
    } catch (error) {
      io.stderr(`${safeError(error)}\n`);
    }
  }
}

async function renderSummary(
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<void> {
  try {
    const status = await services.status();
    const engines = await services.engines();
    io.stdout([
      `${status.friendlyName} · ${status.enrollmentState}`,
      `${status.platform.os}/${status.platform.architecture} · ${
        status.assuranceLevel
      } assurance · Hub ${status.brokerConnection}`,
      `Release ${status.managerVersion}${
        status.desiredVersion ? ` · desired ${status.desiredVersion}` : ""
      }`,
      ...status.endpoints.map((endpoint) => [
        `${endpoint.role}: ${endpoint.healthState}`,
        endpoint.readinessState,
        endpoint.connectionState,
        ...endpoint.capabilitySummary
          .filter((capability) => capability.state !== "ready")
          .map((capability) => `${capability.id} ${capability.state}`),
      ].join(" · ")),
      ...engines.map((engine) =>
        `${engine.label}: ${engine.state} · ${engine.detail}`),
    ].join("\n"));
  } catch (error) {
    io.stderr(`${safeError(error)}\n`);
  }
}

async function diagnostics(
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<void> {
  const results = await services.doctor();
  io.stdout(`${results.map((result) =>
    `[${result.state.toUpperCase()}] ${result.summary}${
      result.detail ? `\n  ${result.detail}` : ""
    }`).join("\n")}\n`);
}

async function logs(
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<void> {
  const value = (await io.question(
    "Component [all|manager|developer|intake|updater|installer] (all): ",
  )).trim().toLowerCase();
  const component = value && value !== "all"
    ? value as CliLogComponent
    : undefined;
  if (component && ![
    "manager",
    "developer",
    "intake",
    "updater",
    "installer",
  ].includes(component)) {
    throw new Error("The selected log component is invalid.");
  }
  const excerpts = await services.logs(component);
  if (!excerpts.length) {
    io.stdout("No matching Faultline component logs are available.\n");
    return;
  }
  for (const excerpt of excerpts) {
    io.stdout([
      `\n== ${excerpt.component} · ${excerpt.file}${
        excerpt.truncated ? " · tail truncated" : ""
      } ==`,
      excerpt.content,
      "",
    ].join("\n"));
  }
}

async function supportBundle(
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<void> {
  const artifact = await services.supportBundle();
  io.stdout([
    `Created ${artifact.file}`,
    `Saved to ${artifact.path}`,
    `SHA-256 ${artifact.sha256}`,
    "",
  ].join("\n"));
}

async function update(
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<void> {
  const status = await services.update();
  io.stdout(status.desiredVersion
    && status.desiredVersion !== status.managerVersion
    ? `Reconciliation requested for broker-selected release ${status.desiredVersion}.\n`
    : `Faultline ${status.managerVersion} is the broker-selected release.\n`);
}

async function repair(
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<void> {
  const installer = await requiredPath(
    io,
    "Path to the signed Faultline .run installer: ",
  );
  const role = await roleSelection(io, true);
  await services.repairInstaller(installer, role);
  io.stdout("The signed installer completed Device repair.\n");
}

async function enroll(
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<void> {
  const installer = await requiredPath(
    io,
    "Path to the signed Faultline .run installer: ",
  );
  io.stdout(
    "The installer will request the 24-hour pairing key using hidden input.\n",
  );
  await services.enroll(installer);
  io.stdout("The signed installer completed enrollment.\n");
}

async function remove(
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<void> {
  const target = (await io.question(
    "Remove [device|developer|intake] (device): ",
  )).trim().toLowerCase() || "device";
  if (!["device", "developer", "intake"].includes(target)) {
    throw new Error("The removal target is invalid.");
  }
  const removeWorktrees = await yesNo(
    io,
    "Also remove Faultline-created worktrees? [y/N]: ",
    false,
  );
  const removeMetadata = await yesNo(
    io,
    "Remove Faultline metadata? [Y/n]: ",
    true,
  );
  const answer = await io.question(
    `Type REMOVE to remove ${target === "device" ? "this Device" : target}: `,
  );
  if (answer.trim() !== "REMOVE") {
    io.stdout("Removal cancelled.\n");
    return;
  }
  try {
    const result = await services.remove({
      ...(target === "device"
        ? {}
        : { endpointRole: target as "developer" | "intake" }),
      removeWorktrees,
      removeMetadata,
      allowOffline: false,
    });
    io.stdout(`${result.detail}\n`);
  } catch (error) {
    io.stderr(`${safeError(error)}\n`);
    const offline = await yesNo(
      io,
      "The Hub did not authorize removal. Remove locally and leave a stale Hub entry? [y/N]: ",
      false,
    );
    if (!offline) {
      io.stdout("Removal cancelled; nothing else was changed.\n");
      return;
    }
    const result = await services.remove({
      ...(target === "device"
        ? {}
        : { endpointRole: target as "developer" | "intake" }),
      removeWorktrees,
      removeMetadata,
      allowOffline: true,
    });
    io.stdout(`${result.detail}\n`);
  }
}

async function roleSelection(
  io: AgentCliIo,
  includeAll: boolean,
): Promise<CliRoleSelection | undefined> {
  const value = (await io.question(
    includeAll
      ? "Role [all|developer|intake] (all): "
      : "Role [developer|intake]: ",
  )).trim().toLowerCase();
  if (!value) return includeAll ? "all" : undefined;
  const allowed = includeAll
    ? ["all", "developer", "intake"]
    : ["developer", "intake"];
  if (!allowed.includes(value)) throw new Error("The selected role is invalid.");
  return value as CliRoleSelection;
}

async function requiredPath(
  io: AgentCliIo,
  prompt: string,
): Promise<string> {
  const value = (await io.question(prompt)).trim();
  if (!value) throw new Error("A signed installer path is required.");
  return value;
}

async function yesNo(
  io: AgentCliIo,
  prompt: string,
  defaultValue: boolean,
): Promise<boolean> {
  const value = (await io.question(prompt)).trim();
  if (!value) return defaultValue;
  if (/^y(?:es)?$/i.test(value)) return true;
  if (/^n(?:o)?$/i.test(value)) return false;
  throw new Error("Enter yes or no.");
}

function safeError(error: unknown): string {
  return redactCredentials(
    error instanceof Error ? error.message : "Faultline failed.",
  ).replace(/[\0\r]/g, "").slice(0, 2_000);
}
