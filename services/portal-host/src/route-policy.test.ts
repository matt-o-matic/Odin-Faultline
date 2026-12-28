import { describe, expect, it } from "vitest";
import { isBrokerProxyPath } from "./route-policy.js";

describe("portal host route policy", () => {
  it.each([
    "/api",
    "/api/v1/devices",
    "/releases",
    "/releases/device/linux/x64/1.2.3/faultline.run",
  ])("proxies broker-owned path %s", (path) => {
    expect(isBrokerProxyPath(path)).toBe(true);
  });

  it.each([
    "/",
    "/devices",
    "/assets/application.js",
    "/release-notes",
    "/releases-malicious/file",
  ])("keeps portal-owned path %s local", (path) => {
    expect(isBrokerProxyPath(path)).toBe(false);
  });
});
