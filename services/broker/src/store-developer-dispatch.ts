import { StoreContext } from "./store-context.js";
import {
  compareJobs,
  desiredStateFor,
  publicAgent,
} from "./store-data.js";

export class DeveloperDispatchStore {
  constructor(private readonly context: StoreContext) {}

  async developerDispatchSnapshot(organizationId: string) {
    const data = await this.context.readDeveloperDispatchData(organizationId);
    return {
      agents: data.agents
        .filter((agent) => agent.organizationId === organizationId)
        .map(publicAgent),
      observedStates: data.observedStates.filter(
        (state) => state.organizationId === organizationId,
      ),
      desiredState: desiredStateFor(data, organizationId),
      desiredStateRevisions: data.repositoryDesiredStates.filter(
        (state) => state.organizationId === organizationId,
      ),
      sessions: data.agentSessions.filter(
        (session) => session.organizationId === organizationId,
      ),
      commands: data.commands.filter(
        (command) => command.organizationId === organizationId,
      ),
      triageTasks: data.triageTasks
        .filter((task) =>
          task.organizationId === organizationId
          && task.state === "queued"
          && data.incidents.some((incident) =>
            incident.organizationId === organizationId
            && incident.id === task.incidentId
            && incident.state !== "closed"))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
      jobs: data.jobs
        .filter((job) =>
          job.organizationId === organizationId
          && job.state === "queued")
        .flatMap((job) => {
          const incident = data.incidents.find(
            (candidate) =>
              candidate.organizationId === organizationId
              && candidate.id === job.incidentId,
          );
          return incident && incident.state === "open"
            ? [{ job, incident }]
            : [];
        })
        .sort((left, right) => compareJobs(left.job, right.job)),
    };
  }
}
