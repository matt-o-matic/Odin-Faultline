import type {
  ProviderRegistration,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  exactProviderAuthentication,
  providerReadinessLabel,
  providerRegistrationCoverage,
  type RepositoryStationStatus,
} from "./provider-authentication.js";

describe("provider authentication presentation", () => {
  it("requires the exact provider registration rather than generic adapter auth", () => {
    const station = status([{
      adapterId: "github",
      capabilities: ["authentication-probe"],
      authenticated: true,
      accountLabel: "generic-user",
      detail: "Generic GitHub authentication",
    }]);

    expect(exactProviderAuthentication(
      station,
      "github",
      "prg_acme",
    )).toBeUndefined();
    expect(providerReadinessLabel(
      station,
      "github",
      "prg_acme",
    )).toBe("not reported");
  });

  it("reports coverage and safe station detail for the selected registration", () => {
    const registration = {
      id: "prg_acme",
      adapterId: "github",
    } as ProviderRegistration;
    const ready = status([{
      adapterId: "github",
      registrationId: "prg_acme",
      capabilities: ["authentication-probe"],
      authenticated: true,
      accountLabel: "alice",
      detail: "Connected",
    }], "dev_ready", "Ready station");
    const missing = status([], "dev_missing", "Missing station");

    expect(providerRegistrationCoverage(
      registration,
      [ready, missing],
    )).toEqual({
      ready: [ready],
      details: [
        "Ready station: authenticated as alice",
        "Missing station: not reported",
      ],
    });
  });
});

function status(
  providerAuthentication: RepositoryStationStatus["providerAuthentication"],
  id = "dev_test",
  label = "Test station",
): RepositoryStationStatus {
  return {
    id,
    label,
    connected: true,
    sourceFolders: [],
    checkouts: [],
    providerAuthentication,
  };
}
