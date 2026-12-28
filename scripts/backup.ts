import { runBackupOperation } from "./recovery/backup-operation.js";

const output = argument("--output")
  ?? `faultline-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const result = await runBackupOperation({ output });
process.stdout.write(`${result.output}\n`);

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
