import { safeErrorMessage } from "@faultline/contracts";
import { loadDeploymentProfile } from "./deployment/deployment-profile.js";
import { inventoryRemoteHub } from "./deployment/remote-inventory.js";

try {
  const profile = await loadDeploymentProfile("odin-production");
  const report = await inventoryRemoteHub(profile, {
    host: profile.ssh.target,
    domain: profile.domain,
  });
  process.stdout.write(report);
} catch (error) {
  process.stderr.write(
    `${safeErrorMessage(error, "Read-only Hub inventory failed.")}\n`,
  );
  process.exitCode = 1;
}
