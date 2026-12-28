import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import {
  LocalDoctor,
  safeDiagnosticDetail,
} from "./doctor.js";

const crypto = {
  probe: async () => ({
    available: true,
    assuranceLevel: "hardware_bound",
    provider: "windows_tpm",
    hardwareBacked: true,
    detail: "Test identity is available.",
  }),
  createKey: async () => {
    throw new Error("not used");
  },
  sign: async () => {
    throw new Error("not used");
  },
  deleteKey: async () => undefined,
  bindingCommitment: async () => {
    throw new Error("not used");
  },
} satisfies PlatformCryptoProvider;

describe("LocalDoctor", () => {
  it("uses operating-system TLS validation without following redirects", async () => {
    const fetcher = vi.fn(async () =>
      new Response(undefined, { status: 204 }));
    const results = await new LocalDoctor({
      brokerOrigin: "https://faultline.test",
      requiredPaths: [],
      services: [],
      crypto,
      fetch: fetcher,
    }).run();

    expect(fetcher).toHaveBeenCalledWith(
      new URL("https://faultline.test/health"),
      expect.objectContaining({
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(results).toContainEqual(expect.objectContaining({
      id: "broker",
      state: "pass",
    }));
  });

  it("rejects non-local plaintext broker origins before any request", async () => {
    const fetcher = vi.fn();
    const results = await new LocalDoctor({
      brokerOrigin: "http://faultline.test",
      requiredPaths: [],
      services: [],
      crypto,
      fetch: fetcher,
    }).run();

    expect(fetcher).not.toHaveBeenCalled();
    expect(results).toContainEqual(expect.objectContaining({
      id: "broker",
      state: "fail",
      detail: "Broker origin is not HTTPS.",
    }));
  });

  it("bounds and redacts diagnostic details", () => {
    const result = safeDiagnosticDetail(
      `https://user:password@example.test/path authorization=secret\r\0${
        "x".repeat(3_000)
      }`,
    );

    expect(result).not.toContain("user:password");
    expect(result).not.toContain("secret");
    expect(result).not.toContain("\r");
    expect(result).not.toContain("\0");
    expect(result.length).toBeLessThanOrEqual(2_000);
  });
});
