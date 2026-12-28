import { readFile } from "node:fs/promises";
import { OrganizationIdSchema, safeErrorMessage } from "@faultline/contracts";
import { PostgresStateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";
import { tenantHistoryResetToken } from "./store-history-reset.js";

try {
  const input = parseArguments(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL?.trim()
    || (process.env.DATABASE_URL_FILE
      ? (await readFile(process.env.DATABASE_URL_FILE, "utf8")).trim()
      : undefined);
  if (!databaseUrl) {
    throw new Error("DATABASE_URL or DATABASE_URL_FILE is required.");
  }
  const store = new BrokerStore(new PostgresStateBackend(databaseUrl));
  const preview = await store.previewTenantHistoryReset(input.organizationId);
  const previewToken = tenantHistoryResetToken(preview);
  if (!input.execute) {
    process.stdout.write(`${JSON.stringify({ preview, previewToken }, null, 2)}\n`);
  } else {
    if (input.confirmPreview !== previewToken) {
      throw new Error(
        "The confirmation token does not match the current reset preview.",
      );
    }
    const result = await store.resetTenantHistory(
      input.organizationId,
      input.actor,
      input.confirmPreview,
      {
        activateSemanticClustering: input.activateSemanticClustering,
        acknowledgedIncapableDeveloperIds:
          input.acknowledgedIncapableDeveloperIds,
        confirmedRemovedWorkspaceJobIds:
          input.confirmedRemovedWorkspaceJobIds,
      },
    );
    process.stdout.write(`${JSON.stringify({ result }, null, 2)}\n`);
  }
} catch (error) {
  process.stderr.write(
    `${safeErrorMessage(error, "Tenant history reset failed.")}\n`,
  );
  process.exitCode = 1;
}

function parseArguments(arguments_: readonly string[]): {
  organizationId: string;
  actor: string;
  execute: boolean;
  confirmPreview?: string;
  activateSemanticClustering: boolean;
  acknowledgedIncapableDeveloperIds: string[];
  confirmedRemovedWorkspaceJobIds: string[];
} {
  let organizationId = "";
  let actor = "";
  let execute = false;
  let confirmPreview: string | undefined;
  let activateSemanticClustering = false;
  let acknowledgedIncapableDeveloperIds: string[] = [];
  let confirmedRemovedWorkspaceJobIds: string[] = [];
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--organization-id") {
      organizationId = arguments_[index + 1] ?? "";
      index += 1;
    } else if (argument === "--actor") {
      actor = arguments_[index + 1] ?? "";
      index += 1;
    } else if (argument === "--confirm-preview") {
      confirmPreview = arguments_[index + 1];
      index += 1;
    } else if (argument === "--execute") {
      execute = true;
    } else if (argument === "--activate-semantic-clustering") {
      activateSemanticClustering = true;
    } else if (argument === "--acknowledge-incapable-developers") {
      acknowledgedIncapableDeveloperIds = commaSeparated(
        arguments_[index + 1] ?? "",
      );
      index += 1;
    } else if (argument === "--confirm-removed-workspaces") {
      confirmedRemovedWorkspaceJobIds = commaSeparated(
        arguments_[index + 1] ?? "",
      );
      index += 1;
    } else {
      throw new Error(`Unknown tenant history reset option: ${argument}`);
    }
  }
  organizationId = OrganizationIdSchema.parse(organizationId);
  if (execute) {
    if (!actor.trim()) throw new Error("--actor is required with --execute.");
    if (!/^[a-f0-9]{64}$/u.test(confirmPreview ?? "")) {
      throw new Error(
        "--confirm-preview must be the SHA-256 token from the current dry-run.",
      );
    }
  }
  return {
    organizationId,
    actor: actor.trim(),
    execute,
    confirmPreview,
    activateSemanticClustering,
    acknowledgedIncapableDeveloperIds,
    confirmedRemovedWorkspaceJobIds,
  };
}

function commaSeparated(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}
