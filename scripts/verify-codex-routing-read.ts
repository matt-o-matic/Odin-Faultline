import { CodexEngineAdapter } from "../services/developer-agent/src/codex-engine.js";
import { StationEngineRouter } from "../services/developer-agent/src/engine-router.js";

const adapter = new CodexEngineAdapter();
const accounts = await adapter.refreshAccounts();
const active = accounts.accounts.find(
  (account) => account.active && account.authenticated,
);
if (!active) {
  throw new Error(
    "No authenticated local Codex account is available for routing verification.",
  );
}
const router = new StationEngineRouter([adapter]);
await router.refreshCatalogs();
const catalog = adapter.modelCatalog();
if (catalog.availability !== "available") {
  throw new Error(
    catalog.unavailableReason ?? "Codex model catalog is unavailable.",
  );
}

const [nano, mini, duplicate, simple, complex, visual] = await Promise.all([
  router.select("nano-triage", {
    reason: "Verify the live nano route.",
  }),
  router.select("mini-triage", {
    reason: "Verify the live mini route.",
  }),
  router.select("duplicate-classification", {
    reason: "Verify the live duplicate route.",
  }),
  router.select("simple-fix", {
    reason: "Verify the live simple-fix route.",
  }),
  router.select("complex-fix", {
    reason: "Verify the live complex-fix route.",
  }),
  router.select("visual-validation", {
    reason: "Verify the live visual-validation route.",
  }),
]);
const luna = catalog.models.find((model) =>
  model.available && model.modelId === "gpt-5.6-luna");
const terra = catalog.models.find((model) =>
  model.available && model.modelId === "gpt-5.6-terra");
const sol = catalog.models.find((model) =>
  model.available && model.modelId === "gpt-5.6-sol");
if (!luna) {
  throw new Error("Codex Luna is unavailable for routing verification.");
}
for (const route of [nano, mini, duplicate, simple]) {
  if (route.modelId !== luna.modelId || route.reasoningEffort !== "max") {
    throw new Error(
      `${route.taskKind} did not select available Codex Luna at max reasoning.`,
    );
  }
}
if (terra && visual.modelId !== terra.modelId) {
  throw new Error(
    "Visual validation did not select available Codex Terra.",
  );
}
if (sol
  && (complex.modelId !== sol.modelId
    || complex.reasoningEffort !== "xhigh")) {
  throw new Error(
    "Complex fixes did not select available Codex Sol at xhigh.",
  );
}
if (!visual.advertised.inputModalities.includes("image")) {
  throw new Error(
    "Visual validation selected a model without image input.",
  );
}

process.stdout.write([
  "Live Codex routing catalog verified without running an engine turn.",
  `nano=${nano.modelId}`,
  `mini=${mini.modelId}`,
  `duplicate=${duplicate.modelId}`,
  `simple=${simple.modelId}`,
  `lightweightReasoning=${simple.reasoningEffort ?? "engine-default"}`,
  `complex=${complex.modelId}`,
  `complexReasoning=${complex.reasoningEffort ?? "engine-default"}`,
  `visual=${visual.modelId}`,
].join(" ") + "\n");
