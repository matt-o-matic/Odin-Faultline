export class T3TransportError extends Error {
  readonly code = "transport-failure" as const;
  readonly status = "transport" as const;
  readonly actionable = true as const;

  get engineFailure() {
    return {
      code: this.code,
      status: this.status,
      actionable: this.actionable,
      detail: this.message,
    } as const;
  }

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "T3TransportError";
  }
}

export class T3StreamEndedError extends T3TransportError {
  constructor(message = "T3 orchestration subscription ended before the thread reached an explicit terminal state.") {
    super(message);
    this.name = "T3StreamEndedError";
  }
}

export class T3AuthError extends Error {
  readonly code = "auth-failure" as const;
  readonly status = "auth" as const;
  readonly actionable = true as const;

  get engineFailure() {
    return {
      code: this.code,
      status: this.status,
      actionable: this.actionable,
      detail: this.message,
    } as const;
  }

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "T3AuthError";
  }
}

export class T3DependencyError extends Error {
  readonly code = "dependency-failure" as const;
  readonly status = "dependency" as const;
  readonly actionable = true as const;

  get engineFailure() {
    return {
      code: this.code,
      status: this.status,
      actionable: this.actionable,
      detail: this.message,
    } as const;
  }

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "T3DependencyError";
  }
}

/** T3 accepted the request but its orchestrator refused the command. */
export class T3CommandRejectedError extends T3DependencyError {
  constructor(message: string, readonly commandType?: string) {
    super(message);
    this.name = "T3CommandRejectedError";
  }
}

// T3 refuses `thread.settle` while a run is unfinished (including one still
// capturing its checkpoint) or a runtime request awaits a live answer.
export function isT3SettlementConflict(error: unknown): boolean {
  return error instanceof T3CommandRejectedError
    && error.commandType === "thread.settle"
    && /active or blocked work|cannot be settled/i.test(error.message);
}

export class T3ContractError extends Error {
  readonly code = "contract-failure" as const;
  readonly status = "contract" as const;
  readonly actionable = true as const;

  get engineFailure() {
    return {
      code: this.code,
      status: this.status,
      actionable: this.actionable,
      detail: this.message,
    } as const;
  }

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "T3ContractError";
  }
}

export class T3HttpError extends Error {
  readonly code = "http-failure" as const;
  readonly status = "http" as const;
  readonly actionable = true as const;

  get engineFailure() {
    return {
      code: this.code,
      status: this.status,
      actionable: this.actionable,
      detail: this.message,
    } as const;
  }

  constructor(message: string, readonly httpStatus: number) {
    super(message);
    this.name = "T3HttpError";
  }
}

export class T3RouteUnavailableError extends Error {
  readonly code = "route-unavailable" as const;
  readonly status = "dependency" as const;
  readonly actionable = true as const;

  get engineFailure() {
    return {
      code: this.code,
      status: this.status,
      actionable: this.actionable,
      detail: this.message,
      ...this.route,
    } as const;
  }

  constructor(
    message: string,
    readonly route?: { adapterId?: string; accountId?: string; modelId?: string },
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "T3RouteUnavailableError";
  }
}

export class T3ProviderError extends Error {
  readonly code = "provider-failure" as const;
  readonly status = "provider" as const;
  readonly actionable = true as const;

  get engineFailure() {
    return {
      code: this.code,
      status: this.status,
      actionable: this.actionable,
      detail: this.message,
    } as const;
  }

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "T3ProviderError";
  }
}
