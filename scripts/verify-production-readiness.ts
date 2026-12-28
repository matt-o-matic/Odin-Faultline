import {
  productionReadinessFindings,
} from "../services/broker/src/production-readiness.js";
import {
  productionSurfaceInventory,
  validateProductionSurfaceInventory,
} from "./production-surface-inventory.js";

const inventoryOnly = process.argv.includes("--inventory-only");
const asJson = process.argv.includes("--json");
const inventoryErrors = validateProductionSurfaceInventory();
const environmentFindings = inventoryOnly
  ? []
  : productionReadinessFindings(process.env);
const ready = !inventoryErrors.length && !environmentFindings.length;
const result = {
  ready,
  mode: inventoryOnly ? "inventory" : "production",
  inventory: {
    total: productionSurfaceInventory.length,
    productionReal: productionSurfaceInventory.filter(
      (surface) => surface.classification === "production-real",
    ).length,
    nonProductionOnly: productionSurfaceInventory.filter(
      (surface) => surface.classification === "non-production-only",
    ).length,
    unsupported: productionSurfaceInventory.filter(
      (surface) => surface.classification === "unsupported",
    ).length,
    errors: inventoryErrors,
  },
  findings: environmentFindings,
};

if (asJson) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (ready) {
  process.stdout.write(
    `Production readiness ${inventoryOnly ? "inventory" : "gate"} passed (${productionSurfaceInventory.length} classified surfaces).\n`,
  );
} else {
  process.stderr.write("Production readiness failed:\n");
  for (const error of inventoryErrors) {
    process.stderr.write(`- inventory: ${error}\n`);
  }
  for (const finding of environmentFindings) {
    process.stderr.write(`- ${finding.id}: ${finding.message}\n`);
  }
}

if (!ready) process.exitCode = 1;
