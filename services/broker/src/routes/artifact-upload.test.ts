import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactMetadataError } from "../state-backend-artifacts.js";
import { registerArtifactRoutes } from "./artifact-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

function harness(error: Error, stage: "lookup" | "metadata" | "storage" = "metadata") {
  const app = Fastify({ logger: false });
  apps.push(app);
  const remove = vi.fn(async () => undefined);
  const fail = async () => { throw error; };
  registerArtifactRoutes({
    app,
    authenticatedAgent: async () => ({ id: "dev_test", organizationId: "org_test" }),
    requirePortalPermission: () => async () => undefined,
    safeError: (value: Error) => value.message,
    store: {
      getArtifactByOperationKey: stage === "lookup" ? fail : async () => undefined,
      getRepositoryDesiredState: async () => ({ configuration: { retention: { detailedDays: 30 } } }),
      createArtifact: fail,
    },
    artifactStorage: {
      put: stage === "storage" ? fail : async () => ({ objectKey: "org_test/new", byteLength: 1, sha256: "a".repeat(64) }),
      delete: remove,
    },
  } as unknown as BrokerRouteContext);
  return { app, remove };
}

const upload = {
  method: "POST" as const,
  url: "/api/agent/artifacts",
  payload: {
    category: "verification-output", operationKey: "job_test:1:verification-output",
    jobId: "job_test", incidentId: "inc_test", contentBase64: "YQ==",
  },
};

it.each(["lookup", "metadata", "storage"] as const)("returns retryable 503 for a timeout during %s", async (stage) => {
  const { app, remove } = harness(Object.assign(new Error("private database details"), { code: "57014" }), stage);
  const response = await app.inject(upload);
  expect(response.statusCode).toBe(503);
  expect(response.headers["retry-after"]).toBe("1");
  expect(response.json()).toMatchObject({ code: "artifact_storage_unavailable", retryable: true, requestId: expect.any(String) });
  expect(response.body).not.toContain("private database details");
  expect(remove).toHaveBeenCalledTimes(stage === "metadata" ? 1 : 0);
});

it.each([400, 409] as const)("preserves explicit metadata rejection %s", async (status) => {
  const { app } = harness(new ArtifactMetadataError("Rejected metadata", status));
  const response = await app.inject(upload);
  expect(response.statusCode).toBe(status);
  expect(response.json()).toMatchObject({ code: "artifact_metadata_rejected", retryable: false });
});

it("does not classify an unexpected server failure as invalid client input", async () => {
  const { app } = harness(new Error("private server details"));
  const response = await app.inject(upload);
  expect(response.statusCode).toBe(500);
  expect(response.json()).toMatchObject({ code: "artifact_upload_failed", retryable: false });
  expect(response.body).not.toContain("private server details");
});
