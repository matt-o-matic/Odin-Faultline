import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sampleDeveloperEngines } from "./engine-status.js";

let root = "";
let tokenPath = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "faultline-engine-status-"));
  tokenPath = join(root, "internal-token");
  await writeFile(tokenPath, "internal-fixture-token\n", { mode: 0o600 });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("sampleDeveloperEngines", () => {
  it("reports connected and attention engines with their remediation detail", async () => {
    const requests: Array<{ url: string; authorization?: string }> = [];
    const engines = await sampleDeveloperEngines(
      "http://127.0.0.1:9683/health",
      tokenPath,
      async (url, init) => {
        requests.push({
          url: String(url),
          authorization: (init?.headers as Record<string, string>)?.authorization,
        });
        return Response.json({
          service: "developer-agent",
          t3: {
            authenticated: false,
            detail: "T3 credential file could not be read. Issue a station access token.",
          },
          codex: { authenticated: true, detail: "operator@example.test · pro" },
        });
      },
    );

    expect(requests).toEqual([{
      url: "http://127.0.0.1:9683/health",
      authorization: "Bearer internal-fixture-token",
    }]);
    expect(engines).toEqual([
      {
        id: "t3",
        label: "T3 Code",
        state: "attention",
        detail: "T3 credential file could not be read. Issue a station access token.",
      },
      {
        id: "codex",
        label: "Native Codex",
        state: "connected",
        detail: "operator@example.test · pro",
      },
    ]);
  });

  it("degrades to a single unknown entry when the endpoint cannot be sampled", async () => {
    const engines = await sampleDeveloperEngines(
      "http://127.0.0.1:9683/health",
      tokenPath,
      async () => new Response("down", { status: 503 }),
    );
    expect(engines).toEqual([{
      id: "engines",
      label: "Engines",
      state: "unknown",
      detail: expect.stringContaining("HTTP 503"),
    }]);
  });
});
