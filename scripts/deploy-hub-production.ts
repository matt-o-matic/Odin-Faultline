import { safeErrorMessage } from "@faultline/contracts";
import { loadDeploymentProfile } from "./deployment/deployment-profile.js";
import { prepareDeployment } from "./deployment/deploy-preflight.js";
import { stagePrivateHub } from "./deployment/private-hub-stage.js";
import {
  activateProductionHub,
} from "./deployment/production-hub-deploy.js";

try {
  const profile = await loadDeploymentProfile("odin-production");
  const commit = await currentCommit();
  const deployment = await prepareDeployment(profile, {
    host: profile.ssh.target,
    domain: profile.domain,
    ref: commit,
  });
  await stagePrivateHub(profile, deployment);
  await activateProductionHub(profile, deployment);
  process.stdout.write([
    "Faultline production Hub deployment passed.",
    `Origin: ${profile.publicOrigin}`,
    `Release: ${deployment.releaseId}`,
    "Portal, broker, PostgreSQL, identity, Apache routing, and TLS are healthy.",
    "",
  ].join("\n"));
} catch (error) {
  process.stderr.write(
    `${safeErrorMessage(error, "Faultline production deployment failed.")}\n`,
  );
  process.exitCode = 1;
}

async function currentCommit(): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const executeFile = promisify(execFile);
  const result = await executeFile(
    "git",
    ["rev-parse", "--verify", "HEAD^{commit}"],
    { windowsHide: true },
  );
  return result.stdout.trim();
}
