import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AgentUpdater,
  currentPlatform,
} from "@faultline/agent-runtime";

export function createDeveloperUpdater(input: {
  environment: NodeJS.ProcessEnv;
  installRoot?: string;
  currentVersion: string;
  projectRoot: string;
}): AgentUpdater | undefined {
  const releaseEndpoint = input.environment.FAULTLINE_RELEASE_ENDPOINT?.trim();
  if (!releaseEndpoint || !input.installRoot) return undefined;
  const publicKey = updatePublicKey(input.environment);
  if (!publicKey) return undefined;
  return new AgentUpdater({
    agentType: "developer",
    platform: currentPlatform(),
    currentVersion: input.currentVersion,
    releaseEndpoint,
    pinnedPublicKey: parsedPublicKey(publicKey),
    installRoot: input.installRoot,
    stagingDirectory: resolve(
      input.projectRoot,
      input.environment.FAULTLINE_UPDATE_STAGING_DIR ?? "./data/updates",
    ),
  });
}

function updatePublicKey(environment: NodeJS.ProcessEnv): string | undefined {
  const inline = environment.FAULTLINE_UPDATE_PUBLIC_KEY?.trim();
  if (inline) return inline;
  const path = environment.FAULTLINE_UPDATE_PUBLIC_KEY_FILE?.trim();
  if (!path) return undefined;
  return readFileSync(path, "utf8").trim();
}

function parsedPublicKey(publicKey: string): string | JsonWebKey {
  if (!publicKey.startsWith("{")) return publicKey;
  try {
    return JSON.parse(publicKey) as JsonWebKey;
  } catch (error) {
    throw new Error(
      "The Developer updater public key contains invalid JWK JSON; check FAULTLINE_UPDATE_PUBLIC_KEY or FAULTLINE_UPDATE_PUBLIC_KEY_FILE.",
      { cause: error },
    );
  }
}
