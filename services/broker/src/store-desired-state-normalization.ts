import {
  RepositoryDesiredStateSchema,
  type RepositoryDesiredState,
} from "@faultline/contracts";

export function persistedDesiredStates(
  candidate: Record<string, unknown>,
): RepositoryDesiredState[] {
  if (
    candidate.repositoryDesiredStates !== undefined
    && !Array.isArray(candidate.repositoryDesiredStates)
  ) {
    throw invalidDesiredState(
      "Stored desired-state revisions are invalid",
    );
  }
  const desiredStates = (candidate.repositoryDesiredStates ?? []).map(
    (value, index) => {
      const parsed = RepositoryDesiredStateSchema.safeParse(value);
      if (!parsed.success) {
        throw invalidDesiredState(
          `Stored desired-state revision ${index + 1} is invalid`,
        );
      }
      return parsed.data;
    },
  );
  const legacy = RepositoryDesiredStateSchema.safeParse(
    candidate.repositoryDesiredState,
  );
  if (candidate.repositoryDesiredState !== undefined && !legacy.success) {
    throw invalidDesiredState("Stored legacy desired-state revision is invalid");
  }
  if (
    legacy.success
    && !desiredStates.some((state) =>
      state.organizationId === legacy.data.organizationId)
  ) {
    desiredStates.push(legacy.data);
  }
  return desiredStates;
}

function invalidDesiredState(detail: string): Error {
  return new Error(
    `${detail}; refusing to synthesize a replacement configuration.`,
  );
}
