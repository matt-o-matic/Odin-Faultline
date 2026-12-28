export type CliRole = "developer" | "intake";
export type CliRoleSelection = CliRole | "all";
export type CliLogComponent =
  | "manager"
  | "developer"
  | "intake"
  | "updater"
  | "installer";

export type AgentCliCommand =
  | { name: "self-check"; json: boolean }
  | { name: "help"; json: boolean }
  | { name: "tui"; json: false }
  | { name: "status"; json: boolean }
  | {
      name: "logs";
      json: boolean;
      component?: CliLogComponent;
      maximumBytes?: number;
    }
  | { name: "doctor"; json: boolean }
  | { name: "support-bundle"; json: boolean }
  | { name: "update"; json: boolean }
  | {
      name: "repair";
      json: boolean;
      payloadRoot?: string;
      installer?: string;
      role?: CliRoleSelection;
    }
  | {
      name: "remove";
      json: boolean;
      role?: CliRole;
      removeWorktrees: boolean;
      removeMetadata: boolean;
      allowOffline: boolean;
      confirmed: boolean;
    }
  | {
      name: "enroll";
      json: false;
      installer: string;
    }
  | { name: "install"; json: false; payloadRoot: string }
  | { name: "package-upgrade"; json: false; payloadRoot: string }
  | {
      name: "machine-enrollment";
      json: false;
      action: "complete" | "cancel" | "synchronize";
      payloadRoot: string;
      ownerUserId: number;
    }
  | { name: "verify"; json: boolean; payloadRoot: string };

export class CliUsageError extends Error {}

export function parseCommand(
  arguments_: readonly string[],
  defaultInteractive = Boolean(process.stdin.isTTY),
): AgentCliCommand {
  const values = [...arguments_];
  const rawName = values.shift() ?? (defaultInteractive ? "tui" : "help");
  const name = rawName === "--self-check"
    ? "self-check"
    : rawName === "--help" || rawName === "-h"
      ? "help"
      : rawName === "add-role"
        ? "enroll"
        : rawName;
  const json = takeFlag(values, "--json");
  if (name === "self-check") return exact(values, { name, json });
  if (name === "help") return exact(values, { name, json });
  if (name === "tui") {
    if (json) throw usage("tui does not support --json.");
    return exact(values, { name, json: false });
  }
  if (name === "status" || name === "doctor"
    || name === "support-bundle" || name === "update") {
    return exact(values, { name, json });
  }
  if (name === "logs") {
    const rawComponent = takeOption(values, "--component");
    const component = rawComponent === "monitor" ? "intake" : rawComponent;
    if (component && ![
      "manager",
      "developer",
      "intake",
      "updater",
      "installer",
    ].includes(component)) {
      throw usage("--component is invalid.");
    }
    const bytes = takeOption(values, "--bytes");
    const maximumBytes = bytes === undefined ? undefined : Number(bytes);
    if (maximumBytes !== undefined
      && (!Number.isInteger(maximumBytes)
        || maximumBytes < 1_024
        || maximumBytes > 1024 * 1024)) {
      throw usage("--bytes must be an integer from 1024 through 1048576.");
    }
    return exact(values, {
      name,
      json,
      ...(component ? { component: component as CliLogComponent } : {}),
      ...(maximumBytes ? { maximumBytes } : {}),
    });
  }
  if (name === "repair") {
    const payloadRoot = takeOption(values, "--payload-root");
    const installer = takeOption(values, "--installer");
    const role = roleSelection(takeOption(values, "--role"));
    if (payloadRoot && installer) {
      throw usage("repair accepts either --payload-root or --installer.");
    }
    if (!payloadRoot && !installer) {
      throw usage("repair requires a signed package through --installer.");
    }
    return exact(values, {
      name,
      json,
      ...(payloadRoot ? { payloadRoot } : {}),
      ...(installer ? { installer } : {}),
      ...(role ? { role } : {}),
    });
  }
  if (name === "remove") {
    const role = roleSelection(takeOption(values, "--role"));
    if (role === "all") throw usage("remove uses no --role for the whole Device.");
    return exact(values, {
      name,
      json,
      ...(role ? { role } : {}),
      removeWorktrees: takeFlag(values, "--remove-worktrees"),
      removeMetadata: !takeFlag(values, "--keep-metadata"),
      allowOffline: takeFlag(values, "--offline"),
      confirmed: takeFlag(values, "--yes"),
    });
  }
  if (name === "enroll") {
    if (json) throw usage("enroll is interactive and does not support --json.");
    const installer = takeOption(values, "--installer");
    if (!installer) {
      throw usage("enroll requires a signed package through --installer.");
    }
    return exact(values, { name, json: false, installer });
  }
  if (name === "install") {
    if (json) throw usage("the package installer does not support --json.");
    return exact(values, {
      name,
      json: false,
      payloadRoot: requiredOption(values, "--payload-root"),
    });
  }
  if (name === "package-upgrade") {
    if (json) throw usage("the package upgrader does not support --json.");
    return exact(values, {
      name,
      json: false,
      payloadRoot: requiredOption(values, "--payload-root"),
    });
  }
  if (name === "machine-enrollment") {
    if (json) throw usage("the privileged enrollment helper does not support --json.");
    const action = requiredOption(values, "--action");
    if (!["complete", "cancel", "synchronize"].includes(action)) {
      throw usage("--action must be complete, cancel, or synchronize.");
    }
    const ownerUserId = parseUserId(
      requiredOption(values, "--owner-user-id"),
    );
    return exact(values, {
      name,
      json: false,
      action: action as "complete" | "cancel" | "synchronize",
      payloadRoot: requiredOption(values, "--payload-root"),
      ownerUserId,
    });
  }
  if (name === "verify") {
    return exact(values, {
      name,
      json,
      payloadRoot: requiredOption(values, "--payload-root"),
    });
  }
  throw usage(`Unknown Faultline command: ${rawName}`);
}

function parseUserId(value: string): number {
  if (!/^[1-9][0-9]{0,9}$/.test(value)) {
    throw usage("--owner-user-id is invalid.");
  }
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result > 2_147_483_647) {
    throw usage("--owner-user-id is invalid.");
  }
  return result;
}

function roleSelection(value: string | undefined): CliRoleSelection | undefined {
  if (!value) return undefined;
  if (value === "monitor") return "intake";
  if (!["all", "developer", "intake"].includes(value)) {
    throw usage("--role must be all, developer, or intake.");
  }
  return value as CliRoleSelection;
}

function requiredOption(values: string[], name: string): string {
  const value = takeOption(values, name);
  if (!value) throw usage(`${name} is required.`);
  return value;
}

function takeOption(values: string[], name: string): string | undefined {
  const index = values.indexOf(name);
  if (index < 0) return undefined;
  const value = values[index + 1]?.trim();
  if (!value || value.startsWith("--")) {
    throw usage(`${name} requires a value.`);
  }
  values.splice(index, 2);
  return value;
}

function takeFlag(values: string[], name: string): boolean {
  const matches = values.filter((value) => value === name).length;
  if (matches > 1) throw usage(`${name} may be specified only once.`);
  if (!matches) return false;
  values.splice(values.indexOf(name), 1);
  return true;
}

function exact<T extends AgentCliCommand>(
  values: string[],
  command: T,
): T {
  if (values.length) {
    throw usage(`Unexpected argument: ${values[0]}`);
  }
  return command;
}

function usage(message: string): CliUsageError {
  return new CliUsageError(message);
}
