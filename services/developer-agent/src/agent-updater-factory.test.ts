import { describe, expect, it } from "vitest";
import { createDeveloperUpdater } from "./agent-updater-factory.js";

const input = {
  currentVersion: "0.1.0",
  projectRoot: process.cwd(),
};

describe("createDeveloperUpdater", () => {
  it("does not read updater trust material until the updater is configured", () => {
    expect(createDeveloperUpdater({
      ...input,
      environment: {
        FAULTLINE_UPDATE_PUBLIC_KEY_FILE: "/missing/faultline-update-key.json",
      },
    })).toBeUndefined();
  });

  it("reports invalid JWK JSON as an actionable configuration error", () => {
    expect(() => createDeveloperUpdater({
      ...input,
      environment: {
        FAULTLINE_RELEASE_ENDPOINT: "https://releases.example.test",
        FAULTLINE_UPDATE_PUBLIC_KEY: "{invalid-json",
      },
      installRoot: "/opt/faultline",
    })).toThrow(/Developer updater public key contains invalid JWK JSON/i);
  });
});
