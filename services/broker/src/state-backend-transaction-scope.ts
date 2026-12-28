import type { PoolClient } from "pg";
import { LOCK_TABLES } from "./state-backend-locks.js";
import type { StateTransactionScope } from "./state-backend-types.js";

export type SqlClient = Pick<PoolClient, "query">;

export async function setTenantScope(
  client: SqlClient,
  organizationId?: string,
): Promise<void> {
  const scope = organizationId ?? "*";
  if (!scope.trim()) throw new Error("A PostgreSQL tenant scope cannot be empty.");
  await client.query(
    "SELECT set_config('faultline.organization_id', $1, true)",
    [scope],
  );
}

export async function lockTransaction(
  client: SqlClient,
  scope?: StateTransactionScope,
): Promise<void> {
  if (!scope?.locks?.length) return;
  const locks = [...scope.locks].sort((left, right) =>
    `${left.collection}:${left.ids?.join(",") ?? "*"}`.localeCompare(
      `${right.collection}:${right.ids?.join(",") ?? "*"}`,
    ));
  for (const lock of locks) {
    const table = LOCK_TABLES[lock.collection];
    const ids = [...new Set(lock.ids ?? [])].sort();
    if (ids.length === 0) {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`faultline-collection:${scope.organizationId ?? "*"}:${lock.collection}`],
      );
    } else {
      for (const id of ids) {
        // FOR UPDATE cannot lock a row that does not exist yet. This narrow
        // logical lock serializes competing creates of the same entity only.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`faultline-row:${scope.organizationId ?? "*"}:${lock.collection}:${id}`],
        );
      }
    }
    if (scope.organizationId && ids.length) {
      await client.query(
        `SELECT id FROM ${table}
         WHERE organization_id = $1 AND id = ANY($2::text[])
         ORDER BY id FOR UPDATE`,
        [scope.organizationId, ids],
      );
    } else if (scope.organizationId) {
      await client.query(
        `SELECT id FROM ${table}
         WHERE organization_id = $1 ORDER BY id FOR UPDATE`,
        [scope.organizationId],
      );
    } else if (ids.length) {
      await client.query(
        `SELECT organization_id, id FROM ${table}
         WHERE id = ANY($1::text[]) ORDER BY organization_id, id FOR UPDATE`,
        [ids],
      );
    } else {
      await client.query(
        `SELECT organization_id, id FROM ${table}
         ORDER BY organization_id, id FOR UPDATE`,
      );
    }
  }
}

export function writeCollections(
  scope: StateTransactionScope | undefined,
  appendOnly: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  if (!scope) return undefined;
  return new Set([
    ...(scope.locks ?? []).map((lock) => lock.collection),
    ...appendOnly,
  ]);
}

export function restrictedWriteIds(
  scope: StateTransactionScope | undefined,
): ReadonlyMap<string, ReadonlySet<string>> | undefined {
  if (!scope?.locks?.length) return undefined;
  const idsByCollection = new Map<string, Set<string>>();
  const unrestricted = new Set<string>();
  for (const lock of scope.locks) {
    const ids = [...new Set(lock.ids ?? [])];
    if (ids.length === 0) {
      unrestricted.add(lock.collection);
      idsByCollection.delete(lock.collection);
      continue;
    }
    if (unrestricted.has(lock.collection)) continue;
    const selected = idsByCollection.get(lock.collection) ?? new Set<string>();
    ids.forEach((id) => selected.add(id));
    idsByCollection.set(lock.collection, selected);
  }
  return idsByCollection;
}

export async function deleteMissing(
  client: SqlClient,
  table: string,
  keys: Array<[string, string]>,
  organizationId?: string,
  restrictedIds?: ReadonlySet<string>,
): Promise<void> {
  if (organizationId) {
    if (restrictedIds) {
      await client.query(
        `DELETE FROM ${table}
         WHERE organization_id = $1
           AND id = ANY($2::text[])
           AND NOT (id = ANY($3::text[]))`,
        [organizationId, [...restrictedIds], keys.map(([, id]) => id)],
      );
      return;
    }
    await client.query(
      `DELETE FROM ${table}
       WHERE organization_id = $1 AND NOT (id = ANY($2::text[]))`,
      [organizationId, keys.map(([, id]) => id)],
    );
    return;
  }
  if (keys.length) {
    await client.query(
      `DELETE FROM ${table} WHERE (organization_id, id) NOT IN (${keys
        .map((_, index) => `($${index * 2 + 1}, $${index * 2 + 2})`)
        .join(",")})`,
      keys.flat(),
    );
    return;
  }
  await client.query(`DELETE FROM ${table}`);
}
