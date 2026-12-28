import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type {
  StateBackend,
  StateReadScope,
  StateTransactionScope,
} from "./state-backend.js";
import { emptyData } from "./store-data.js";
import { StoreContext } from "./store-context.js";

describe("broker state access scopes", () => {
  it("derives SQL collection reads only from the requested row locks", async () => {
    let readScope: StateReadScope | undefined;
    let writeScope: StateTransactionScope | undefined;
    const backend: StateBackend = {
      initialize: async () => undefined,
      read: async (scope) => {
        readScope = scope;
        return emptyData();
      },
      write: async (_document, scope) => {
        writeScope = scope;
      },
      heartbeatAgentSession: async () => undefined,
      listOrganizationIds: async () => [],
      listArtifactDeletionOrganizationIds: async () => [],
    };
    const context = new StoreContext(backend);

    await context.mutate(() => undefined, {
      organizationId: "org_scope",
      locks: [{ collection: "pairingKeys" }],
    });

    const expectedScope = {
      organizationId: "org_scope",
      collections: ["pairingKeys"],
      locks: [{ collection: "pairingKeys" }],
    };
    expect(readScope).toEqual(expectedScope);
    expect(writeScope).toEqual(expectedScope);
  });

  it("keeps ordinary store reads and mutations collection-scoped", async () => {
    const directory = join(process.cwd(), "services", "broker", "src");
    const files = (await readdir(directory))
      .filter((file) =>
        file.startsWith("store-")
        && file.endsWith(".ts")
        && !file.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(10);
    const violations: string[] = [];

    for (const file of files) {
      const source = await readFile(join(directory, file), "utf8");
      const parsed = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
      );
      visit(parsed, (call) => {
        if (
          !ts.isPropertyAccessExpression(call.expression)
          || call.expression.expression.getText(parsed) !== "this.context"
        ) return;
        const method = call.expression.name.text;
        const owner = enclosingMethod(call);
        const line = parsed.getLineAndCharacterOfPosition(
          call.getStart(parsed),
        ).line + 1;
        if (method === "read") {
          const scope = call.arguments[0]?.getText(parsed) ?? "";
          if (!scope.includes("collections")) {
            violations.push(`${file}:${line} read without collections`);
          }
          if (!scope.includes("organizationId")
            && !crossTenantReaders.has(owner)) {
            violations.push(`${file}:${line} read without organizationId`);
          }
        }
        if (method === "readAll") {
          violations.push(`${file}:${line} readAll bypasses tenant scope`);
        }
        if (method === "mutateAll" && !explicitGlobalMutations.has(owner)) {
          violations.push(`${file}:${line} mutateAll bypasses tenant scope`);
        }
        if (method === "mutate") {
          if (call.arguments.length < 2) {
            violations.push(`${file}:${line} mutate without a scope`);
            return;
          }
          const scope = call.arguments[1]!.getText(parsed);
          if (!scope.includes("organizationId")
            && !organizationScopedMutationVariables.has(owner)) {
            violations.push(`${file}:${line} mutate without organizationId`);
          }
          const unqualified = unqualifiedLocks(call.arguments[1]!);
          if (hotPathMethods.has(owner) && unqualified.length) {
            violations.push(
              `${file}:${line} hot path has unqualified locks (${unqualified.join(", ")})`,
            );
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });
});

function visit(
  node: ts.Node,
  inspect: (call: ts.CallExpression) => void,
): void {
  if (ts.isCallExpression(node)) inspect(node);
  ts.forEachChild(node, (child) => visit(child, inspect));
}

const crossTenantReaders = new Set([
  "authenticateAgent",
  "beginEnrollment",
  "cancelEnrollmentWithBinding",
  "enrollAgent",
  "getAgent",
  "getTriageTask",
  "listPendingReclassificationRefs",
  "metricsSnapshot",
  "reconcilePublishedDeviceReleases",
]);

const explicitGlobalMutations = new Set([
  "closeBrokerAgentSessions",
  "expireStaleAgentSessions",
  "registerMobileDevice",
]);

const organizationScopedMutationVariables = new Set([
  "sweepOrganizations",
]);

const hotPathMethods = new Set([
  "claimNextJob",
  "claimNextTriageTask",
  "createEmailIncident",
  "leaseNextCommand",
  "recordError",
  "recordErrorBatch",
  "recordObservedState",
  "recordWorkItem",
  "updateJob",
]);

function enclosingMethod(node: ts.Node): string {
  let current: ts.Node | undefined = node;
  while (current) {
    if (ts.isMethodDeclaration(current) && current.name) {
      return current.name.getText().replace(/["']/g, "");
    }
    current = current.parent;
  }
  return "<module>";
}

function unqualifiedLocks(node: ts.Node): string[] {
  if (!ts.isObjectLiteralExpression(node)) return [];
  const locks = node.properties.find((property): property is ts.PropertyAssignment =>
    ts.isPropertyAssignment(property)
    && property.name.getText().replace(/["']/g, "") === "locks");
  if (!locks || !ts.isArrayLiteralExpression(locks.initializer)) return [];
  return locks.initializer.elements.flatMap((element) => {
    if (!ts.isObjectLiteralExpression(element)) return [];
    const collection = element.properties.find(
      (property): property is ts.PropertyAssignment =>
        ts.isPropertyAssignment(property)
        && property.name.getText().replace(/["']/g, "") === "collection",
    );
    const hasIds = element.properties.some((property) =>
      ts.isPropertyAssignment(property)
      && property.name.getText().replace(/["']/g, "") === "ids");
    return collection && !hasIds
      ? [collection.initializer.getText().replace(/["']/g, "")]
      : [];
  });
}
