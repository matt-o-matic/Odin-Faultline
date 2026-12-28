import type { RepositoryConfiguration } from "@faultline/contracts";

export interface ConfigurationTarget {
  apply(configuration: RepositoryConfiguration): void;
}

export async function applyConfigurationTransaction<Result>(input: {
  next: RepositoryConfiguration;
  previous: RepositoryConfiguration;
  applyPrimary(configuration: RepositoryConfiguration): Result;
  followers: ConfigurationTarget[];
  persist(): Promise<void>;
  rollbackPersistence(): Promise<void>;
}): Promise<Result> {
  let persistenceAttempted = false;
  try {
    const result = input.applyPrimary(input.next);
    for (const follower of input.followers) follower.apply(input.next);
    persistenceAttempted = true;
    await input.persist();
    return result;
  } catch (error) {
    const failures: unknown[] = [error];
    const rollback = (apply: () => void) => {
      try {
        apply();
      } catch (rollbackError) {
        failures.push(rollbackError);
      }
    };
    rollback(() => {
      input.applyPrimary(input.previous);
    });
    for (const follower of input.followers) {
      rollback(() => {
        follower.apply(input.previous);
      });
    }
    if (persistenceAttempted) {
      try {
        await input.rollbackPersistence();
      } catch (rollbackError) {
        failures.push(rollbackError);
      }
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        "Intake configuration application and rollback failed.",
      );
    }
    throw error;
  }
}
