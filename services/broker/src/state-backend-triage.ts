import type { Pool } from "pg";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export async function findPostgresTriageTaskById(
  pool: Pool,
  taskId: string,
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<{ document: Record<string, unknown> }>(
      `SELECT document FROM faultline_triage_tasks
       WHERE id = $1
       LIMIT 1`,
      [taskId],
    );
    await client.query("COMMIT");
    return result.rows[0]?.document;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
