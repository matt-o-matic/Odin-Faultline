import type {
  CommandAttempt,
  CommandHistoryQuery,
  CommandRecord,
} from "@faultline/contracts";
import { commandHistoryPage } from "./command-history.js";
import { StoreContext } from "./store-context.js";

export class CommandQueryStore {
  constructor(private readonly context: StoreContext) {}

  async listCommands(organizationId: string): Promise<CommandRecord[]> {
    return (await this.context.read({
      organizationId,
      collections: ["commands"],
    })).commands
      .filter((command) => command.organizationId === organizationId)
      .sort((left, right) =>
        right.envelope.requestedAt.localeCompare(
          left.envelope.requestedAt,
      ));
  }

  async getCommand(
    organizationId: string,
    commandId: string,
  ): Promise<CommandRecord | undefined> {
    return (await this.listCommands(organizationId)).find(
      (command) => command.envelope.commandId === commandId,
    );
  }

  async listCommandAttempts(
    organizationId: string,
    commandId: string,
  ): Promise<CommandAttempt[]> {
    return (await this.context.read({
      organizationId,
      collections: ["commandAttempts"],
    })).commandAttempts
      .filter((attempt) =>
        attempt.organizationId === organizationId
        && attempt.commandId === commandId)
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
  }

  async listCommandHistory(
    organizationId: string,
    query: CommandHistoryQuery,
  ) {
    const data = await this.context.read({
      organizationId,
      collections: ["commands", "commandAttempts"],
    });
    return commandHistoryPage(
      data.commands,
      data.commandAttempts,
      organizationId,
      query,
    );
  }
}
