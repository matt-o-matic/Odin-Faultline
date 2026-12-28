import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyRequest } from "fastify";
import { PortalAuth } from "./auth.js";
import { openToken, sealToken } from "./sealed-token.js";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))));

describe("durable portal sessions", () => {
  it("survives a broker auth-object restart without persisting a bearer token", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-auth-"));
    directories.push(directory);
    const path = join(directory, "portal-auth.json");
    const first = new PortalAuth(path);
    const login = await first.setup("Tenant admin", "a sufficiently long password");
    expect(await readFile(path, "utf8")).not.toContain(login.token);
    const restarted = new PortalAuth(path);
    expect(await restarted.configured()).toBe(true);
    const request = { headers: { cookie: `faultline_session=${login.token}` } } as FastifyRequest;
    expect(restarted.session(request)).toMatchObject({ displayName: "Tenant admin", roles: ["tenant-admin"] });
  });

  it("rejects tampered sealed tokens", () => {
    const secret = "a-test-secret-that-is-at-least-thirty-two-characters";
    const token = sealToken({ value: 42 }, secret);
    expect(openToken<{ value: number }>(token, secret)).toEqual({ value: 42 });
    expect(openToken(`${token.slice(0, -2)}aa`, secret)).toBeUndefined();
  });
});
