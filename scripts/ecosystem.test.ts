import { createRequire } from "node:module";
import { afterEach, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const ecosystemPath = require.resolve("../ecosystem.config.cjs");
const priorSensitive = process.env.HF_TOKEN;
const priorBrokerUrl = process.env.FAULTLINE_BROKER_URL;

afterEach(() => {
  if (priorSensitive === undefined) delete process.env.HF_TOKEN;
  else process.env.HF_TOKEN = priorSensitive;
  if (priorBrokerUrl === undefined) delete process.env.FAULTLINE_BROKER_URL;
  else process.env.FAULTLINE_BROKER_URL = priorBrokerUrl;
  delete require.cache[ecosystemPath];
});

it("does not copy unrelated caller credentials into local PM2 services", () => {
  process.env.HF_TOKEN = "must-not-reach-a-faultline-child";
  process.env.FAULTLINE_BROKER_URL = "http://127.0.0.1:9681";
  delete require.cache[ecosystemPath];
  const configuration = require(ecosystemPath) as { apps: Array<{ env: Record<string, string>; filter_env: string[] }> };

  for (const app of configuration.apps) {
    expect(app.env.HF_TOKEN).toBeUndefined();
    expect(app.env.FAULTLINE_BROKER_URL).toBe("http://127.0.0.1:9681");
    expect(app.filter_env).toContain("HF_TOKEN");
  }
  expect(configuration.apps.find((app) => app.env.FAULTLINE_BROKER_PORT === "9681")?.env.FAULTLINE_BROKER_HOST).toBe("0.0.0.0");
  expect(configuration.apps.find((app) => app.env.FAULTLINE_PORTAL_PORT === "9680")?.env.FAULTLINE_PORTAL_HOST).toBe("0.0.0.0");
});
