import {
  redactCredentials,
  type DuplicateClassificationResult,
} from "@faultline/contracts";

/**
 * Builds the recorded fail-open result used whenever semantic duplicate
 * classification cannot run or cannot be trusted: no eligible route, an
 * engine without the capability, or a classification error. Model
 * failure never merges incidents — the occurrence proceeds as unique
 * with the reason on the audit trail.
 */
export function failOpenDuplicateClassification(
  reason: string,
): DuplicateClassificationResult {
  return {
    verdict: "unique",
    rationale: redactCredentials(reason).replace(/\s+/g, " ").trim().slice(0, 4_000)
      || "Duplicate classification was unavailable.",
    failOpen: true,
    classifiedAt: new Date().toISOString(),
  };
}
