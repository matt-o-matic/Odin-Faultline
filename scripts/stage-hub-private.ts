import { safeErrorMessage } from "@faultline/contracts";
import { loadDeploymentProfile } from "./deployment/deployment-profile.js";
import { prepareDeployment } from "./deployment/deploy-preflight.js";
import { stagePrivateHub } from "./deployment/private-hub-stage.js";

try {
  const profile = await loadDeploymentProfile("odin-production");
  const commit = await currentCommit();
  const deployment = await prepareDeployment(profile, {
    host: profile.ssh.target,
    domain: profile.domain,
    ref: commit,
  });
  const result = await stagePrivateHub(profile, deployment);
  process.stdout.write([
    "Faultline private Hub staging passed.",
    `Target: ${profile.ssh.target}`,
    `Release: ${result.releaseId}`,
    "Apache and PM2 were outside this operation.",
    "",
  ].join("\n"));
} catch (error) {
  process.stderr.write(
    `${safeErrorMessage(error, "Private Hub staging failed.")}\n`,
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
