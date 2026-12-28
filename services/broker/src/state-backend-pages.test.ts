import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  listPostgresIncidentDocumentPage,
  listPostgresAuditDocumentsPage,
  listPostgresJobDocumentPage,
  listPostgresIncidentLinkedDuplicateDocumentPage,
} from "./state-backend-pages.js";

describe("PostgreSQL incident pages", () => {
  it("filters run worktrees and selected IDs before paging, using the meaningful activity clock", async () => {
    const query = vi.fn(async (_statement: unknown, _parameters?: unknown[]) => ({ rows: [], rowCount: 0 }));
    await listPostgresJobDocumentPage(fakePool(query), { organizationId: "org_test", ids: ["job_a", "job_b"], workspace: "retained", sort: "oldest", page: 2, pageSize: 12 });
    const page = query.mock.calls.find(([sql]) => String(sql).includes("SELECT job.document"));
    expect(page?.[0]).toContain("job.organization_id = $1");
    expect(page?.[0]).toContain("job.id = ANY($2::text[])");
    expect(page?.[0]).toContain("COALESCE(job.document#>>'{engineWorkspace,status}', 'unknown') = $3");
    expect(page?.[0]).toContain("COALESCE(job.document->>'lastActivityAt', job.document->>'updatedAt') ASC");
    expect(page?.[1]).toEqual(["org_test", ["job_a", "job_b"], "retained", 12, 12]);
    expect(page?.[0]).toContain("job.document ? 'engineSessionId'");
  });
  it("orders a page by the clicked column and direction", async () => {
    const query = vi.fn(async (_statement: unknown, _parameters?: unknown[]) => ({ rows: [], rowCount: 0 }));
    await listPostgresJobDocumentPage(fakePool(query), { organizationId: "org_test", sort: "repository", direction: "desc", page: 1, pageSize: 20 });
    const runs = query.mock.calls.find(([sql]) => String(sql).includes("SELECT job.document"));
    expect(runs?.[0]).toContain("incident.document#>>'{error,repository,slug}')) DESC NULLS LAST, job.id ASC");

    query.mockClear();
    await listPostgresIncidentDocumentPage(fakePool(query), { organizationId: "org_test", sort: "agent", direction: "asc", page: 1, pageSize: 20 });
    const incidents = query.mock.calls.find(([sql]) => String(sql).includes("attention_job.document AS attention_job"));
    expect(incidents?.[0]).toMatch(/ORDER BY lower\(\(SELECT agent\.document->>'displayName' FROM faultline_agents agent[\s\S]*\)\) ASC NULLS LAST, incident\.id ASC/);
  });
  it("includes runs no engine has started only when the queue asks for them", async () => {
    const query = vi.fn(async (_statement: unknown, _parameters?: unknown[]) => ({ rows: [], rowCount: 0 }));
    await listPostgresJobDocumentPage(fakePool(query), { organizationId: "org_test", modes: ["working"], includeUnstarted: true, sort: "priority", page: 1, pageSize: 100 });
    const page = query.mock.calls.find(([sql]) => String(sql).includes("SELECT job.document"));
    expect(page?.[0]).not.toContain("engineSessionId");
    expect(page?.[1]).toEqual(["org_test", ["working"], 100, 0]);
  });
  it("projects cluster summaries without returning duplicate documents", async () => {
    const query = vi.fn(async (
      statement: unknown,
      _parameters?: unknown[],
    ) => {
      const sql = String(statement);
      if (sql.includes("count(*)::text AS total FROM faultline_incidents incident")) {
        return { rows: [{ total: "1" }], rowCount: 1 };
      }
      if (sql.includes("SELECT incident.document")) {
        return { rows: [{ document: { id: "inc_primary" } }], rowCount: 1 };
      }
      if (sql.includes("AS usd")) {
        return { rows: [{ incident_id: "inc_primary", usd: "5.9412" }], rowCount: 1 };
      }
      if (sql.includes("AS incident_id")) {
        return {
          rows: [{ incident_id: "inc_primary", count: "6076", occurrences: "9000" }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });
    const pool = fakePool(query);

    const result = await listPostgresIncidentDocumentPage(pool, {
      organizationId: "org_default",
      page: 1,
      pageSize: 12,
      sort: "newest",
    });

    expect(result.items).toEqual([{ id: "inc_primary" }]);
    expect(result.linkedDuplicateSummaries).toEqual([{
      incidentId: "inc_primary",
      count: 6_076,
      occurrences: 9_000,
    }]);
    expect(result).not.toHaveProperty("linkedDuplicates");
    expect(result.incidentCostSummaries).toEqual([{ incidentId: "inc_primary", estimatedUsd: 5.9412 }]);
    expect(query.mock.calls.find(([sql]) => String(sql).includes("SELECT incident.document"))?.[0])
      .toContain("incident.document#>>'{combinedInvestigation,primaryIncidentId}' IS NULL");
  });

  it("loads duplicate documents with an explicit limit and offset", async () => {
    const query = vi.fn(async (
      statement: unknown,
      _parameters?: unknown[],
    ) => {
      const sql = String(statement);
      if (sql.includes("AS primary_exists")) {
        return { rows: [{ primary_exists: true, total: "6076" }], rowCount: 1 };
      }
      if (sql.includes("LIMIT $3 OFFSET $4")) {
        return { rows: [{ document: { id: "inc_child" } }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const pool = fakePool(query);

    const result = await listPostgresIncidentLinkedDuplicateDocumentPage(
      pool,
      {
        organizationId: "org_default",
        incidentId: "inc_primary",
        page: 3,
        pageSize: 25,
      },
    );

    expect(result).toEqual({ items: [{ id: "inc_child" }], total: 6_076 });
    expect(query.mock.calls.find(([statement]) =>
      String(statement).includes("LIMIT $3 OFFSET $4"))?.[1])
      .toEqual(["org_default", "inc_primary", 25, 50]);
  });

  it("keeps combined children tenant scoped and bounded without classifying them as duplicates", async () => {
    const query = vi.fn(async (statement: unknown, _parameters?: unknown[]) => ({
      rows: String(statement).includes("AS primary_exists") ? [{ primary_exists: true, total: "2" }] : [],
      rowCount: 0,
    }));
    await listPostgresIncidentLinkedDuplicateDocumentPage(fakePool(query), {
      organizationId: "org_alpha", incidentId: "inc_primary", page: 2, pageSize: 1, relation: "combined",
    });
    const [sql, parameters] = query.mock.calls.find(([sql]) => String(sql).includes("LIMIT $3 OFFSET $4"))!;
    expect(sql).toContain("organization_id = $1");
    expect(sql).toContain("document#>>'{combinedInvestigation,primaryIncidentId}' = $2");
    expect(sql).toContain("document->>'duplicateOfIncidentId' IS NULL");
    expect(parameters).toEqual(["org_alpha", "inc_primary", 1, 1]);
  });
});

function fakePool(query: ReturnType<typeof vi.fn>): Pool {
  return {
    connect: async () => ({ query, release: vi.fn() }),
  } as unknown as Pool;
}

it("scopes incident activity relations to the tenant before audit count and pagination", async () => {
  const query = vi.fn(async (_sql: unknown, _parameters?: unknown[]) => ({ rows: [], rowCount: 0 }));
  await listPostgresAuditDocumentsPage(fakePool(query), "org_history", {
    incidentId: "inc_history", outcome: "failed", page: 2, pageSize: 20,
  });
  const statements = query.mock.calls.filter(([sql]) => String(sql).includes("FROM faultline_audits"));
  expect(statements).toHaveLength(2);
  for (const [sql] of statements) {
    expect(sql).toContain("organization_id = $1 AND document->>'targetId' IN");
    expect(sql).toContain("job.organization_id = command.organization_id");
    expect(sql).toContain("command.organization_id = $1 AND job.document->>'incidentId' = $2");
    expect(sql).toContain("document->>'outcome' = $3");
  }
  expect(statements[1]?.[1]).toEqual(["org_history", "inc_history", "failed", 20, 20]);
});
