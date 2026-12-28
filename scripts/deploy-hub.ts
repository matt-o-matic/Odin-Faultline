import { safeErrorMessage } from "@faultline/contracts";
import { loadDeploymentProfile } from "./deployment/deployment-profile.js";
import { prepareDeployment } from "./deployment/deploy-preflight.js";

try {
  await main();
} catch (error) {
  process.stderr.write(
    `${safeErrorMessage(error, "Deployment preflight failed.")}\n`,
  );
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const arguments_ = parseArguments(process.argv.slice(2));
  if (!arguments_.preflightOnly) {
    throw new Error(
      "Remote deployment is not enabled until DEPLOY-UPDATE-001; pass --preflight-only.",
    );
  }
  const profile = await loadDeploymentProfile(arguments_.profile);
  const prepared = await prepareDeployment(profile, {
    host: arguments_.host,
    domain: arguments_.domain,
    ref: arguments_.ref,
  });
  process.stdout.write([
    "Faultline deployment preflight passed.",
    `Profile: ${prepared.profileId}`,
    `Target: ${prepared.target}`,
    `Domain: ${prepared.domain}`,
    `Commit: ${prepared.commit}`,
    `Application root: ${prepared.remote.applicationRoot}`,
    `Database: ${prepared.database.name} (role ${prepared.database.role})`,
    "Remote execution remains disabled in this delivery task.",
    "",
  ].join("\n"));
}

interface DeployArguments {
  profile: string;
  host: string;
  domain: string;
  ref: string;
  preflightOnly: boolean;
}

function parseArguments(values: string[]): DeployArguments {
  const parsed: Partial<DeployArguments> = {
    profile: "odin-production",
    preflightOnly: false,
  };
  const seen = new Set<string>();
  for (let index = 0; index < values.length; index += 1) {
    const name = values[index];
    if (name === "--preflight-only") {
      if (seen.has(name)) throw new Error("Duplicate --preflight-only option.");
      seen.add(name);
      parsed.preflightOnly = true;
      continue;
    }
    if (!name || !["--profile", "--host", "--domain", "--ref"].includes(name)) {
      throw new Error(`Unknown deployment option: ${safeOption(name)}.`);
    }
    if (seen.has(name)) throw new Error(`Duplicate deployment option: ${name}.`);
    seen.add(name);
    const value = values[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Deployment option ${name} requires a value.`);
    }
    index += 1;
    if (name === "--profile") parsed.profile = value;
    if (name === "--host") parsed.host = value;
    if (name === "--domain") parsed.domain = value;
    if (name === "--ref") parsed.ref = value;
  }
  for (const required of ["host", "domain", "ref"] as const) {
    if (!parsed[required]) {
      throw new Error(`Missing required deployment option: --${required}.`);
    }
  }
  return parsed as DeployArguments;
}

function safeOption(value: string | undefined): string {
  return value && /^--[A-Za-z0-9-]{1,40}$/u.test(value) ? value : "invalid";
}
