import type { InvestigationJob } from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import { recoverStrandedEngineFollowUpsInData } from "./store-conversation-recovery.js";

/**
 * Repairs runs whose queued engine follow-up became unreachable. A
 * boundary that parks a run unclaimed — an approval park, most often —
 * leaves it outside the queue, where neither the developer dispatcher
 * nor a station claim can reach the follow-up.
 */
export class FollowUpRecoveryStore {
  constructor(private readonly context: StoreContext) {}

  async recoverStrandedEngineFollowUps(
    organizationId: string,
    now = new Date().toISOString(),
  ): Promise<InvestigationJob[]> {
    const refs = await this.context.listStrandedEngineFollowUpJobRefs(
      organizationId,
    );
    const recovered: InvestigationJob[] = [];
    for (const ref of refs) {
      const current = await this.context.mutateJobWorkset(
        organizationId,
        ref.jobId,
        ref.incidentId,
        false,
        (data) => recoverStrandedEngineFollowUpsInData(
          data,
          organizationId,
          now,
        ),
      );
      recovered.push(...current);
    }
    if (recovered.length) {
      this.context.notifyDeveloperWorkAvailable(organizationId);
    }
    return recovered;
  }
}
