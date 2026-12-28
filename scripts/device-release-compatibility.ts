export interface DeviceReleaseCompatibility {
  compatibleFrom: string[];
  minimumRetainedVersion: string;
}

export function deviceReleaseCompatibility(
  environment: NodeJS.ProcessEnv,
  version: string,
): DeviceReleaseCompatibility {
  const configured = environment.FAULTLINE_COMPATIBLE_FROM?.trim();
  if (!configured) {
    throw new Error(
      "FAULTLINE_COMPATIBLE_FROM is required in the protected release build environment.",
    );
  }
  const compatibleFrom = configured
    .split(",")
    .map((value) => value.trim())
    .filter((value, index, values) =>
      Boolean(value) && values.indexOf(value) === index
    );
  if (!compatibleFrom.includes(version)) {
    throw new Error(
      `FAULTLINE_COMPATIBLE_FROM must include the release version argument (${version}).`,
    );
  }

  const minimumRetainedVersion =
    environment.FAULTLINE_MINIMUM_RETAINED_VERSION?.trim();
  if (!minimumRetainedVersion) {
    throw new Error(
      "FAULTLINE_MINIMUM_RETAINED_VERSION is required in the protected release build environment.",
    );
  }
  if (!compatibleFrom.includes(minimumRetainedVersion)) {
    throw new Error(
      "FAULTLINE_COMPATIBLE_FROM must include FAULTLINE_MINIMUM_RETAINED_VERSION.",
    );
  }

  return { compatibleFrom, minimumRetainedVersion };
}
