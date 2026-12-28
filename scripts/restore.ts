import { runRestoreOperation } from "./recovery/restore-operation.js";

const result = await runRestoreOperation({
  source: requiredArgument("--from"),
  rollbackOutput: requiredArgument("--rollback-output"),
  expectedDatabase: requiredArgument("--expected-database"),
  expectedArtifactRoot: argument("--expected-artifact-root"),
  healthUrl: argument("--health-url"),
  confirmedOverwrite: process.argv.includes(
    "--confirm-restoration-overwrites-existing-state",
  ),
});
process.stdout.write(
  `Faultline restore completed. Rollback backup retained at ${result.rollbackOutput}.\n`,
);

function requiredArgument(name: string): string {
  const value = argument(name);
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
