import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { DeviceIdSchema, type AgentInventory } from "@faultline/contracts";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import { DeviceReleaseRepository } from "../device-release-repository.js";

interface ReleaseRouteOptions {
  app: FastifyInstance;
  requireReleaseView(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<unknown>;
  projectRoot: string;
  deviceReleases: DeviceReleaseRepository;
  deviceCandidateRoot?: string;
  authenticatedAgent?(
    request: FastifyRequest,
  ): Promise<AgentInventory | undefined>;
  legacyAgentReleasesEnabled?: boolean;
}

export function registerReleaseRoutes(options: ReleaseRouteOptions): void {
  const {
    app,
    requireReleaseView,
    projectRoot,
    deviceReleases,
    deviceCandidateRoot,
    authenticatedAgent,
    legacyAgentReleasesEnabled = false,
  } = options;

  app.get(
    "/api/device-releases",
    { preHandler: requireReleaseView },
    async () => ({ releases: await deviceReleases.list() }),
  );

  app.get<{
    Params: {
      agentType: string;
      platform: string;
      architecture: string;
      version: string;
      file: string;
    };
  }>("/releases/:agentType/:platform/:architecture/:version/:file", async (request, reply) => {
    const { agentType, platform, architecture, version, file } = request.params;
    if (agentType === "device") {
      const artifact = await deviceReleases.artifact(platform, architecture, version, file);
      if (!artifact) return reply.code(404).send({ error: "Release not found" });
      return reply
        .type(contentType(artifact.release.filename))
        .header("content-disposition", `attachment; filename="${artifact.release.filename}"`)
        .header("content-length", String(artifact.release.size))
        .header("etag", `"sha256-${artifact.release.sha256}"`)
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "public, max-age=31536000, immutable")
        .send(artifact.stream());
    }
    if (!legacyAgentReleasesEnabled) {
      return reply.code(404).send({ error: "Release not found" });
    }
    return legacyAgentRelease(
      projectRoot,
      { agentType, platform, architecture, version, file },
      reply,
    );
  });

  app.get<{
    Params: {
      platform: string;
      architecture: string;
      version: string;
      file: string;
    };
  }>("/releases/device-update/:platform/:architecture/:version/:file", async (request, reply) => {
    const { platform, architecture, version, file } = request.params;
    const artifact = await deviceReleases.updateArtifact(platform, architecture, version, file);
    if (!artifact) return reply.code(404).send({ error: "Release not found" });
    return reply
      .type("application/gzip")
      .header("content-disposition", `attachment; filename="${artifact.release.updateFilename}"`)
      .header("content-length", String(artifact.release.updateSize))
      .header("etag", `"sha256-${artifact.release.updateSha256}"`)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "public, max-age=31536000, immutable")
      .send(artifact.stream());
  });

  app.get<{
    Params: {
      platform: string;
      architecture: string;
      version: string;
      file: string;
    };
  }>("/releases/device-candidate/:platform/:architecture/:version/:file", async (request, reply) => {
    const agent = await authenticatedAgent?.(request);
    if (!agent?.deviceId
      || !DeviceIdSchema.safeParse(agent.deviceId).success
      || !deviceCandidateRoot) {
      return reply.code(404).send({ error: "Candidate release not found" });
    }
    const { platform, architecture, version, file } = request.params;
    const candidateDeviceRoot = resolve(deviceCandidateRoot, agent.deviceId);
    const candidateDeviceExists = await stat(candidateDeviceRoot)
      .then((entry) => entry.isDirectory())
      .catch(() => false);
    if (!candidateDeviceExists) {
      return reply.code(404).send({ error: "Candidate release not found" });
    }
    const candidates = new DeviceReleaseRepository(
      candidateDeviceRoot,
    );
    const artifact = await candidates.updateArtifact(
      platform,
      architecture,
      version,
      file,
    );
    if (!artifact) {
      return reply.code(410).send({
        error: `Candidate release ${version} is no longer available for this Device`,
      });
    }
    return reply
      .type("application/gzip")
      .header("content-disposition", `attachment; filename="${artifact.release.updateFilename}"`)
      .header("content-length", String(artifact.release.updateSize))
      .header("etag", `"sha256-${artifact.release.updateSha256}"`)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "private, no-store")
      .send(artifact.stream());
  });
}

async function legacyAgentRelease(
  projectRoot: string,
  input: {
    agentType: string;
    platform: string;
    architecture: string;
    version: string;
    file: string;
  },
  reply: import("fastify").FastifyReply,
) {
  const { agentType, platform, architecture, version, file } = input;
  if (!/^(monitor|developer)$/.test(agentType)
    || !/^(windows|linux|macos)$/.test(platform)
    || !/^[\w.-]{1,80}$/.test(architecture)
    || !/^[\w.-]{1,120}$/.test(version)
    || !/^(manifest\.json|agent\.tgz|install-agent\.js)$/.test(file)) {
    return reply.code(404).send({ error: "Release not found" });
  }
  const releaseRoot = resolve(
    projectRoot,
    process.env.FAULTLINE_RELEASE_ROOT ?? "data/releases",
  );
  const content = await readFile(
    resolve(releaseRoot, agentType, platform, architecture, version, file),
  ).catch(() => undefined);
  if (!content) return reply.code(404).send({ error: "Release not found" });
  return reply
    .type(contentType(file))
    .header("cache-control", "public, max-age=31536000, immutable")
    .send(content);
}

function contentType(filename: string): string {
  if (filename.endsWith(".json")) return "application/json";
  if (filename.endsWith(".js")) return "text/javascript";
  if (filename.endsWith(".exe")) return "application/vnd.microsoft.portable-executable";
  if (filename.endsWith(".pkg")) return "application/vnd.apple.installer+xml";
  if (filename.endsWith(".run")) return "application/octet-stream";
  return "application/gzip";
}
