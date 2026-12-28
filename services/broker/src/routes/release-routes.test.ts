import { createHash } from "node:crypto";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceReleaseRepository } from "../device-release-repository.js";
import { registerReleaseRoutes } from "./release-routes.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("Device release routes", () => {
  it("isolates private canary bytes to the authenticated Device", async () => {
    const projectRoot = await fixture();
    const candidateRoot = join(projectRoot, "device-release-candidates");
    await cp(
      join(projectRoot, "device-releases", "linux", "x64", "1.2.3"),
      join(candidateRoot, "dvc_authorized", "linux", "x64", "1.2.3"),
      { recursive: true },
    );
    const app = Fastify();
    registerReleaseRoutes({
      app,
      requireReleaseView: async () => undefined,
      projectRoot,
      deviceReleases: new DeviceReleaseRepository(
        join(projectRoot, "device-releases"),
      ),
      deviceCandidateRoot: candidateRoot,
      authenticatedAgent: async (request) => request.headers["x-device"] === "authorized"
        ? { deviceId: "dvc_authorized" } as never
        : request.headers["x-device"] === "other"
          ? { deviceId: "dvc_other" } as never
          : undefined,
    });
    const path = "/releases/device-candidate/linux/x64/1.2.3/"
      + "faultline-update-linux-x64-1.2.3.tgz";
    expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(404);
    expect((await app.inject({
      method: "GET",
      url: path,
      headers: { "x-device": "other" },
    })).statusCode).toBe(404);
    const accepted = await app.inject({
      method: "GET",
      url: path,
      headers: { "x-device": "authorized" },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.headers["cache-control"]).toBe("private, no-store");
    await app.close();
  });

  it("protects catalog discovery and streams a verified immutable installer", async () => {
    const projectRoot = await fixture();
    const app = Fastify();
    registerReleaseRoutes({
      app,
      requireReleaseView: async (request, reply) => {
        if (request.headers["x-test-auth"] !== "tenant-admin") {
          return reply.code(401).send({
            error: "Authentication required",
          });
        }
      },
      projectRoot,
      deviceReleases: new DeviceReleaseRepository(join(projectRoot, "device-releases")),
    });

    expect((await app.inject({ method: "GET", url: "/api/device-releases" })).statusCode)
      .toBe(401);
    const catalog = await app.inject({
      method: "GET",
      url: "/api/device-releases",
      headers: { "x-test-auth": "tenant-admin" },
    });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json().releases).toHaveLength(1);

    const download = await app.inject({
      method: "GET",
      url: catalog.json().releases[0].downloadPath,
    });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe("signed installer");
    expect(download.headers["content-disposition"]).toContain(
      "faultline-linux-x64-1.2.3.run",
    );
    expect(download.headers.etag).toBe(`"sha256-${digest("signed installer")}"`);
    const update = await app.inject({
      method: "GET",
      url: catalog.json().releases[0].updateDownloadPath,
    });
    expect(update.statusCode).toBe(200);
    expect(digest(update.rawPayload)).toBe(
      catalog.json().releases[0].updateSha256,
    );
    expect(update.headers.etag).toBe(
      `"sha256-${catalog.json().releases[0].updateSha256}"`,
    );
    await app.close();
  });

  it("serves old per-Agent artifacts only in explicit compatibility mode", async () => {
    const projectRoot = await fixture();
    const legacyRoot = join(
      projectRoot,
      "data",
      "releases",
      "developer",
      "linux",
      "x64",
      "0.1.0",
    );
    await mkdir(legacyRoot, { recursive: true });
    await writeFile(join(legacyRoot, "manifest.json"), "legacy manifest");
    const disabled = Fastify();
    registerReleaseRoutes({
      app: disabled,
      requireReleaseView: async () => undefined,
      projectRoot,
      deviceReleases: new DeviceReleaseRepository(
        join(projectRoot, "device-releases"),
      ),
    });
    const path = "/releases/developer/linux/x64/0.1.0/manifest.json";
    expect((await disabled.inject({ method: "GET", url: path })).statusCode)
      .toBe(404);
    await disabled.close();

    const enabled = Fastify();
    registerReleaseRoutes({
      app: enabled,
      requireReleaseView: async () => undefined,
      projectRoot,
      deviceReleases: new DeviceReleaseRepository(
        join(projectRoot, "device-releases"),
      ),
      legacyAgentReleasesEnabled: true,
    });
    const download = await enabled.inject({ method: "GET", url: path });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe("legacy manifest");
    await enabled.close();
  });
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "faultline-release-routes-"));
  temporaryDirectories.push(root);
  const release = join(root, "device-releases", "linux", "x64", "1.2.3");
  const content = "signed installer";
  const filename = "faultline-linux-x64-1.2.3.run";
  await mkdir(release, { recursive: true });
  await writeFile(join(release, filename), content);
  const updateFilename = "faultline-update-linux-x64-1.2.3.tgz";
  const payload = join(release, "payload");
  const manifestContent = `${JSON.stringify({
    schemaVersion: 1,
    releaseId: "drel_1.2.3",
    version: "1.2.3",
    builtAt: "2026-07-23T12:00:00.000Z",
    platform: "linux",
    architecture: "x64",
    minimumBrokerContractVersion: 1,
    maximumBrokerContractVersion: 1,
    components: [{
      name: "developer-agent",
      version: "1.2.3",
      relativePath: "bin/developer-agent.js",
      size: 1,
      sha256: "b".repeat(64),
      installScope: "user",
      roles: ["developer"],
      executable: true,
    }],
    lifecycleRunnerVersion: "1.2.3",
    rollback: {
      compatibleFrom: ["1.0.0", "1.2.3"],
      minimumRetainedVersion: "1.2.3",
    },
    signingKeyId: "release-test",
    signature: "s".repeat(64),
  }, null, 2)}\n`;
  await mkdir(payload);
  await writeFile(join(payload, "manifest.json"), manifestContent);
  const updatePath = join(release, updateFilename);
  await tar.c({ cwd: payload, file: updatePath, gzip: true }, ["manifest.json"]);
  const updateContent = await readFile(updatePath);
  await rm(payload, { recursive: true });
  await writeFile(join(release, "release.json"), `${JSON.stringify({
    schemaVersion: 1,
    releaseId: "drel_1.2.3",
    version: "1.2.3",
    platform: "linux",
    architecture: "x64",
    manifestSha256: digest(manifestContent),
    artifact: {
      filename,
      size: Buffer.byteLength(content),
      sha256: digest(content),
      signature: "s".repeat(64),
      signingKeyId: "release-test",
    },
    updateArtifact: {
      filename: updateFilename,
      size: updateContent.byteLength,
      sha256: digest(updateContent),
      signature: "u".repeat(64),
      signingKeyId: "release-test",
    },
    builtAt: "2026-07-23T12:00:00.000Z",
  }, null, 2)}\n`);
  return root;
}

function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
