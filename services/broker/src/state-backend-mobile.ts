import {
  MobileDeviceRegistrationSchema,
  type MobileDeviceRegistration,
  type MobileDeviceRegistrationRequest,
} from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { MobileRegistrationOwnershipError } from "./mobile-registration.js";

export interface MobileRegistrationInput {
  organizationId: string;
  userId: string;
  registration: MobileDeviceRegistrationRequest;
  actor: string;
  observedAt: string;
}

export async function registerPostgresMobileDevice(
  pool: Pool,
  input: MobileRegistrationInput,
): Promise<MobileDeviceRegistration> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('faultline.organization_id', '*', true)");
    const identityLocks = [
      `mobile-installation:${input.registration.installationId}`,
      `mobile-token:${input.registration.pushToken}`,
    ].sort();
    for (const key of identityLocks) {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [key],
      );
    }
    const result = await client.query<{
      organization_id: string;
      id: string;
      document: MobileDeviceRegistration;
    }>(
      `SELECT organization_id, id, document
       FROM faultline_mobile_devices
       WHERE document->>'installationId' = $1 OR document->>'pushToken' = $2
       ORDER BY organization_id, id
       FOR UPDATE`,
      [input.registration.installationId, input.registration.pushToken],
    );
    const matches = result.rows.map((row) => row.document);
    if (matches.some((device) =>
      device.organizationId !== input.organizationId
      || device.userId !== input.userId
      || device.platform !== input.registration.platform)) {
      throw new MobileRegistrationOwnershipError();
    }
    const installationMatch = matches.find((device) =>
      device.installationId === input.registration.installationId);
    const tokenMatch = matches.find((device) =>
      device.pushToken === input.registration.pushToken);
    const existing = installationMatch ?? tokenMatch;
    const device = MobileDeviceRegistrationSchema.parse({
      id: existing?.id ?? `mob_${randomUUID()}`,
      organizationId: input.organizationId,
      userId: input.userId,
      installationId: input.registration.installationId,
      platform: input.registration.platform,
      pushToken: input.registration.pushToken,
      preferences: input.registration.preferences ?? existing?.preferences,
      enabled: true,
      registeredAt: existing?.registeredAt ?? input.observedAt,
      lastSeenAt: input.observedAt,
    });
    if (matches.length) {
      await client.query(
        `DELETE FROM faultline_mobile_devices
         WHERE organization_id = $1 AND id = ANY($2::text[])`,
        [input.organizationId, matches.map((match) => match.id)],
      );
    }
    await client.query(
      `INSERT INTO faultline_mobile_devices (organization_id, id, document, updated_at)
       VALUES ($1, $2, $3::jsonb, $4::timestamptz)`,
      [input.organizationId, device.id, JSON.stringify(device), input.observedAt],
    );
    const audit = {
      id: `aud_${randomUUID()}`,
      organizationId: input.organizationId,
      actor: input.actor,
      action: existing ? "mobile-device.refresh" : "mobile-device.register",
      targetType: "mobile-device",
      targetId: device.id,
      outcome: "succeeded",
      at: input.observedAt,
    };
    await client.query(
      `INSERT INTO faultline_audits (organization_id, id, document, created_at)
       VALUES ($1, $2, $3::jsonb, $4::timestamptz)`,
      [input.organizationId, audit.id, JSON.stringify(audit), input.observedAt],
    );
    await client.query("COMMIT");
    return device;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
