import type { DeviceRole } from "@faultline/contracts";

export type ElevatedEnrollmentAction =
  | "complete-machine"
  | "cancel-machine";

const actionArguments: Record<ElevatedEnrollmentAction, string> = {
  "complete-machine": "--faultline-elevated-complete-machine",
  "cancel-machine": "--faultline-elevated-cancel-machine",
};

export interface EnrollmentPrivilegeBoundary {
  requiresElevation(roles: readonly DeviceRole[]): boolean;
  requiresOwningUserAuthorization(): boolean;
  completeMachineScope(): Promise<void>;
  cancelMachineScope(): Promise<void>;
}

export function elevatedEnrollmentAction(
  arguments_: readonly string[],
): ElevatedEnrollmentAction | undefined {
  const selected = arguments_.flatMap((argument) =>
    (Object.entries(actionArguments) as Array<
      [ElevatedEnrollmentAction, string]
    >).flatMap(([action, expected]) => argument === expected ? [action] : []));
  if (selected.length > 1) {
    throw new Error("The elevated enrollment action is ambiguous.");
  }
  return selected[0];
}

export function elevatedEnrollmentArgument(
  action: ElevatedEnrollmentAction,
): string {
  return actionArguments[action];
}

export function validateElevatedEnrollmentArguments(
  arguments_: readonly string[],
  identityArgument: "--faultline-user-sid" | "--faultline-user-id",
): void {
  if (!elevatedEnrollmentAction(arguments_)) {
    throw new Error("The elevated enrollment action is missing.");
  }
  const identityIndexes = arguments_.flatMap((argument, index) =>
    argument === identityArgument ? [index] : []);
  if (identityIndexes.length !== 1
    || identityIndexes[0] === arguments_.length - 1) {
    throw new Error("The elevated enrollment identity is missing or ambiguous.");
  }
  const allowed = new Set([
    0,
    arguments_.findIndex((argument) =>
      Object.values(actionArguments).includes(argument)),
    identityIndexes[0]!,
    identityIndexes[0]! + 1,
  ]);
  if (arguments_.some((_argument, index) => !allowed.has(index))) {
    throw new Error("The elevated enrollment arguments are invalid.");
  }
}
