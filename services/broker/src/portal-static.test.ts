import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { registerPortalStatic } from "./portal-static.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("portal static hosting", () => {
  it("serves immutable assets and the SPA shell without swallowing unknown APIs", async () => {
    const root = await fixture();
    const app = Fastify();
    await registerPortalStatic(app, root);

    const index = await app.inject({ method: "GET", url: "/devices" });
    expect(index.statusCode).toBe(200);
    expect(index.headers["cache-control"]).toBe("no-cache");
    expect(index.body).toContain("Faultline test");

    const asset = await app.inject({ method: "GET", url: "/assets/app.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toContain("immutable");
    expect(asset.headers["content-type"]).toContain("text/javascript");

    const api = await app.inject({ method: "GET", url: "/api/v1/not-real" });
    expect(api.statusCode).toBe(404);
    expect(api.json()).toEqual({ error: "Route not found" });
    await app.close();
  });

  it("does not serve traversal attempts or unknown file-like paths", async () => {
    const root = await fixture();
    await writeFile(join(root, "..", "outside.txt"), "not portal data");
    const app = Fastify();
    await registerPortalStatic(app, root);

    expect((await app.inject({ method: "GET", url: "/assets/missing.js" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/%2e%2e/outside.txt" })).statusCode).toBe(404);
    await app.close();
  });
});

async function fixture(): Promise<string> {
  const container = await mkdtemp(join(tmpdir(), "faultline-portal-static-"));
  temporaryDirectories.push(container);
  const root = join(container, "portal");
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "index.html"), "<h1>Faultline test</h1>");
  await writeFile(join(root, "assets", "app.js"), "console.log('test')");
  return root;
}
