import { writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { safeErrorMessage } from "@faultline/contracts";
import {
  executeMacosLifecycleRequests,
  executeLifecyclePlan,
  parseEmbeddedReleaseTrust,
} from "@faultline/device-lifecycle";

declare const __FAULTLINE_DEVICE_RELEASE_TRUST__: string;

const arguments_ = process.argv.slice(2);
const trust = parseEmbeddedReleaseTrust(embeddedTrust());
if (arguments_.length === 1 && !arguments_[0]!.startsWith("--")) {
  await runPlan(arguments_[0]!, trust);
} else if (arguments_.length === 4
  && arguments_[0] === "--request-directory"
  && arguments_[2] === "--installation-record") {
  try {
    const completed = await executeMacosLifecycleRequests({
      requestDirectory: arguments_[1]!,
      installationRecordPath: arguments_[3]!,
      trust,
    });
    process.stdout.write(
      `Faultline privileged lifecycle helper completed ${completed} request(s).\n`,
    );
  } catch (error) {
    process.stderr.write(
      `Faultline privileged lifecycle helper failed: ${
        safeErrorMessage(error, "Lifecycle helper failed.")
      }\n`,
    );
    process.exitCode = 1;
  }
} else {
  throw new Error("A broker-authorized lifecycle invocation is required.");
}

async function runPlan(
  planPath: string,
  releaseTrust: ReturnType<typeof parseEmbeddedReleaseTrust>,
): Promise<void> {
  const requestId = basename(dirname(resolve(planPath)));
  try {
    await writeLifecycleState(planPath, "started");
    process.stdout.write(`Faultline lifecycle ${requestId} started.\n`);
    await executeLifecyclePlan(planPath, { trust: releaseTrust });
    await writeLifecycleState(planPath, "succeeded").catch(() => undefined);
    process.stdout.write(`Faultline lifecycle ${requestId} succeeded.\n`);
  } catch (error) {
    const detail = safeErrorMessage(error, "Lifecycle execution failed.");
    await writeFailureRecord(planPath, detail).catch(() => undefined);
    process.stderr.write(
      `Faultline lifecycle ${requestId} failed: ${detail}\n`,
    );
    process.exitCode = 1;
  }
}

function embeddedTrust(): string {
  if (typeof __FAULTLINE_DEVICE_RELEASE_TRUST__ !== "string"
    || !__FAULTLINE_DEVICE_RELEASE_TRUST__.trim()) {
    throw new Error("This lifecycle runner has no embedded release-verification trust root.");
  }
  return __FAULTLINE_DEVICE_RELEASE_TRUST__;
}

async function writeFailureRecord(path: string, detail: string): Promise<void> {
  await writeFile(resolve(`${path}.failure.json`), `${JSON.stringify({
    schemaVersion: 1,
    state: "failed",
    failedAt: new Date().toISOString(),
    detail,
  }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
}

async function writeLifecycleState(
  path: string,
  state: "started" | "succeeded",
): Promise<void> {
  await writeFile(resolve(`${path}.${state}.json`), `${JSON.stringify({
    schemaVersion: 1,
    state,
    recordedAt: new Date().toISOString(),
  }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
}
