import {
  executeEmbeddedDeviceUpdate,
  parseEmbeddedReleaseTrust,
} from "@faultline/device-lifecycle";

declare const __FAULTLINE_DEVICE_RELEASE_TRUST__: string;

const installationRecord =
  "/Library/Application Support/Faultline/config/installation.json";
const payloadRoot =
  "/Applications/Faultline.app/Contents/Resources/device-payload";

if (process.platform !== "darwin" || process.geteuid?.() !== 0) {
  throw new Error(
    "The Faultline macOS package updater requires the Installer authorization context.",
  );
}

const result = await executeEmbeddedDeviceUpdate({
  installationRecordPath: installationRecord,
  payloadRoot,
  trust: parseEmbeddedReleaseTrust(embeddedTrust()),
});

if (result.state === "updated") {
  process.stdout.write(
    `Faultline Device ${result.fromVersion} -> ${result.toVersion} succeeded.\n`,
  );
} else if (result.state === "current") {
  process.stdout.write(`Faultline Device ${result.version} is already current.\n`);
} else {
  process.stdout.write("Faultline Device is not enrolled; package upgrade skipped.\n");
}

function embeddedTrust(): string {
  if (typeof __FAULTLINE_DEVICE_RELEASE_TRUST__ !== "string"
    || !__FAULTLINE_DEVICE_RELEASE_TRUST__.trim()) {
    throw new Error("The macOS package updater has no release trust root.");
  }
  return __FAULTLINE_DEVICE_RELEASE_TRUST__;
}
