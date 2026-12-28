import type { InstallerJournal, InstallerJournalStore } from "./journal.js";

export interface InstallerStep {
  id: string;
  check(journal: InstallerJournal): Promise<boolean>;
  apply(journal: InstallerJournal): Promise<void>;
  rollback(journal: InstallerJournal): Promise<void>;
}

export class InstallerStepRunner {
  constructor(private readonly journal: InstallerJournalStore) {}

  async run(steps: InstallerStep[]): Promise<InstallerJournal> {
    for (const step of steps) {
      let current = await this.requiredJournal();
      if (current.steps[step.id]?.state === "succeeded" || await step.check(current)) {
        await this.mark(step.id, "succeeded");
        continue;
      }
      await this.mark(step.id, "applying");
      current = await this.requiredJournal();
      try {
        await step.apply(current);
        await this.mark(step.id, "succeeded");
      } catch (error) {
        await this.journal.update((state) => {
          state.phase = "failed";
          state.steps[step.id] = {
            state: "failed",
            updatedAt: new Date().toISOString(),
            failureCode: safeFailureCode(error),
          };
        });
        throw error;
      }
    }
    return this.requiredJournal();
  }

  async rollback(steps: InstallerStep[]): Promise<InstallerJournal> {
    const completed = [...steps].reverse();
    for (const step of completed) {
      let current = await this.requiredJournal();
      if (current.steps[step.id]?.state !== "succeeded") continue;
      await this.mark(step.id, "rolling_back");
      current = await this.requiredJournal();
      try {
        await step.rollback(current);
        await this.mark(step.id, "rolled_back");
      } catch (error) {
        await this.journal.update((state) => {
          state.steps[step.id] = {
            state: "failed",
            updatedAt: new Date().toISOString(),
            failureCode: safeFailureCode(error),
          };
        });
        throw error;
      }
    }
    return this.requiredJournal();
  }

  private mark(id: string, state: InstallerJournal["steps"][string]["state"]): Promise<InstallerJournal> {
    return this.journal.update((journal) => {
      journal.steps[id] = { state, updatedAt: new Date().toISOString() };
    });
  }

  private async requiredJournal(): Promise<InstallerJournal> {
    const journal = await this.journal.load();
    if (!journal) throw new Error("Installer journal does not exist.");
    return journal;
  }
}

function safeFailureCode(error: unknown): string {
  const name = error instanceof Error ? error.name : "InstallerError";
  return name.replace(/[^\w.-]/g, "_").slice(0, 120) || "InstallerError";
}
