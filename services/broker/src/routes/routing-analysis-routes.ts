import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ArtifactStorage } from "../artifact-storage.js";
import {
  capabilityClaimsForRequest,
  type InternalCapabilityClaims,
} from "../internal-auth.js";
import type { BrokerStore } from "../store.js";

const RoutingAnalysisRequestSchema = z.object({
  purpose: z.string().trim().min(1).max(1_000),
  cursor: z.string().trim().min(1).max(512).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

export function validateRoutingAnalysisRequest(input: unknown): {
  purpose: string;
  cursor?: string;
  limit?: number;
} {
  return RoutingAnalysisRequestSchema.parse(input);
}

export function registerRoutingAnalysisRoutes(input: {
  app: FastifyInstance;
  store: BrokerStore;
  artifactStorage: ArtifactStorage;
  requireRoutingAnalysis(request: FastifyRequest, reply: FastifyReply): Promise<unknown>;
}): void {
  input.app.post(
    "/api/internal/routing-analysis/raw",
    { preHandler: input.requireRoutingAnalysis },
    async (request, reply) => {
      const claims = capabilityClaimsForRequest(request);
      if (!claims) {
        return reply.code(403).send({ error: "An authenticated routing-analysis capability is required." });
      }
      if (!Number.isFinite(Date.parse(claims.expiresAt)) || Date.parse(claims.expiresAt) <= Date.now()) {
        return reply.code(403).send({ error: "The authenticated routing-analysis capability has expired." });
      }
      if (!claims.scopes.includes("routing-analysis.raw.read")) {
        return reply.code(403).send({ error: "The authenticated capability does not permit raw routing analysis." });
      }
      let requestContext: { purpose: string; cursor?: string; limit?: number };
      try {
        requestContext = validateRoutingAnalysisRequest(request.body);
      } catch (error) {
        return reply.code(400).send({
          error: error instanceof Error ? error.message : "Routing-analysis request was rejected.",
        });
      }
      return readAuthorizedArtifacts(input, claims, requestContext, reply);
    },
  );
}

async function readAuthorizedArtifacts(
  input: {
    store: BrokerStore;
    artifactStorage: ArtifactStorage;
  },
  claims: InternalCapabilityClaims,
  requestContext: { purpose: string; cursor?: string; limit?: number },
  reply: FastifyReply,
) {
  const requestedAt = new Date().toISOString();
  const limit = requestContext.limit ?? 50;
  let start: z.infer<typeof RoutingAnalysisCursorSchema>;
  try {
    start = decodeCursor(requestContext.cursor);
  } catch (error) {
    return reply.code(400).send({
      error: error instanceof Error ? error.message : "Routing-analysis continuation cursor is invalid.",
    });
  }
  const artifacts: Array<Record<string, unknown>> = [];
  const failures: Array<{ organizationId: string; artifactId?: string; detail: string }> = [];
  let nextCursor: string | undefined;
  let cursorState = start;
  while (cursorState.organizationIndex < claims.organizationIds.length && artifacts.length < limit) {
    const organizationId = claims.organizationIds[cursorState.organizationIndex]!;
    const artifactCursor = cursorState.artifactCursor;
    const pageCursor = encodeCursor(cursorState);
    await input.store.recordAudit({
      organizationId,
      actor: claims.actor,
      action: "routing-analysis.raw-page",
      targetType: "organization",
      targetId: `${organizationId}:${artifactCursor ?? "start"}`,
      reason: `${requestContext.purpose}; scope=${claims.scopes.join(",")}; limit=${limit}; cursor=${pageCursor}; expiresAt=${claims.expiresAt}`,
      outcome: "attempted",
    });
    try {
      const page = await input.store.listArtifactPage({
        organizationId,
        categories: ["t3-transcript", "t3-orchestration-events"],
        cursor: artifactCursor,
        limit: limit - artifacts.length,
      });
      const pageRecords = page.items;
      let pageFailures = 0;
      for (const artifact of pageRecords) {
        try {
          artifacts.push({
            organizationId,
            artifact,
            content: Buffer.from(await input.artifactStorage.get(artifact.objectKey)).toString("utf8"),
          });
        } catch (error) {
          pageFailures += 1;
          const detail = error instanceof Error ? error.message : "Artifact read failed.";
          failures.push({
            organizationId,
            artifactId: artifact.id,
            detail: detail.slice(0, 240),
          });
        }
      }
      await input.store.recordAudit({
        organizationId,
        actor: claims.actor,
        action: "routing-analysis.raw-page",
        targetType: "organization",
        targetId: `${organizationId}:${artifactCursor ?? "start"}`,
        reason: `${requestContext.purpose}; scope=${claims.scopes.join(",")}; pageArtifacts=${pageRecords.length}; nextCursor=${page.nextCursor ?? "none"}`,
        outcome: pageFailures ? "partial" : "succeeded",
      });
      if (pageFailures) {
        nextCursor = encodeCursor(cursorState);
        break;
      }
      if (page.nextCursor) {
        nextCursor = encodeCursor({
          organizationIndex: cursorState.organizationIndex,
          artifactCursor: page.nextCursor,
        });
        break;
      }
      cursorState = {
        organizationIndex: cursorState.organizationIndex + 1,
        artifactCursor: undefined,
      };
      if (artifacts.length >= limit) {
        nextCursor = cursorState.organizationIndex < claims.organizationIds.length
          ? encodeCursor(cursorState)
          : undefined;
        break;
      }
    } catch (error) {
      failures.push({
        organizationId,
        detail: (error instanceof Error ? error.message : "Artifact listing failed.").slice(0, 240),
      });
      await input.store.recordAudit({
        organizationId,
        actor: claims.actor,
        action: "routing-analysis.raw-page",
        targetType: "organization",
        targetId: `${organizationId}:${artifactCursor ?? "start"}`,
        reason: `${requestContext.purpose}; scope=${claims.scopes.join(",")}; limit=${limit}`,
        outcome: "failed",
      });
      nextCursor = encodeCursor(cursorState);
      break;
    }
  }
  const complete = !nextCursor && cursorState.organizationIndex >= claims.organizationIds.length && failures.length === 0;
  await input.store.recordAudit({
    organizationId: claims.organizationIds[0] ?? "internal",
    actor: claims.actor,
    action: "routing-analysis.raw-final",
    targetType: "capability",
    targetId: claims.actor,
    reason: `${requestContext.purpose}; scope=${claims.scopes.join(",")}; pageSize=${limit}; nextCursor=${nextCursor ?? "none"}`,
    outcome: failures.length
      ? artifacts.length ? "partial" : "failed"
      : complete ? "succeeded" : "attempted",
  });
  const status = failures.length ? 206 : 200;
  return reply.code(status).send({
    actor: claims.actor,
    purpose: requestContext.purpose,
    scope: claims.scopes.join(","),
    organizationIds: claims.organizationIds,
    requestedAt,
    expiresAt: claims.expiresAt,
    artifacts,
    failures,
    pageSize: limit,
    ...(nextCursor ? { nextCursor } : {}),
    complete,
  });
}

const RoutingAnalysisCursorSchema = z.object({
  organizationIndex: z.number().int().nonnegative(),
  artifactCursor: z.string().trim().min(1).max(512).optional(),
}).strict();

function encodeCursor(value: z.infer<typeof RoutingAnalysisCursorSchema>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(value: string | undefined): z.infer<typeof RoutingAnalysisCursorSchema> {
  if (!value) return { organizationIndex: 0 };
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    return RoutingAnalysisCursorSchema.parse(decoded);
  } catch {
    throw new Error("Routing-analysis continuation cursor is invalid.");
  }
}
