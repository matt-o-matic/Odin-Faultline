import { describe, expect, it } from "vitest";
import { mutationOriginAllowed } from "./request-security.js";

describe("portal mutation origin checks", () => {
  it("accepts OAuth bearer clients without browser origin state", () => {
    expect(mutationOriginAllowed({ authorization: "Bearer mobile-token" })).toBe(true);
  });

  it("accepts a cookie request only from the configured public origin", () => {
    expect(mutationOriginAllowed({ origin: "https://faultline.example", publicUrl: "https://faultline.example/path" })).toBe(true);
    expect(mutationOriginAllowed({ origin: "https://evil.example", publicUrl: "https://faultline.example" })).toBe(false);
    expect(mutationOriginAllowed({ publicUrl: "https://faultline.example" })).toBe(false);
  });

  it("uses trusted proxy host and protocol when no explicit public URL is configured", () => {
    expect(mutationOriginAllowed({ origin: "https://hub.example", host: "broker:9681", forwardedHost: "hub.example", forwardedProtocol: "https" })).toBe(true);
  });
});
