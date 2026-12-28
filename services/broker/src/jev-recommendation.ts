import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import {
  incidentRepositorySlug,
  redactCredentials,
  type Incident,
  type InvestigationJob,
  type JevAssessment,
} from "@faultline/contracts";
import { evaluateDeveloperAssignment } from "./developer-assignment.js";
import { projectInvestigationLaunchOptions } from "./investigation-launch-options.js";
import { desiredStateFor, type BrokerData } from "./store-data.js";
import { normalizeData } from "./store-data.js";
import { jevMode } from "./jev-mode.js";
import type { StoreContext } from "./store-context.js";

function hasMergedReviewRequest(job: InvestigationJob): boolean {
  return job.providerReferences.some((reference) =>
    (reference.kind === "pull-request" || reference.kind === "merge-request")
    && reference.status.toUpperCase() === "MERGED");
}

export function actualInvestigationRoutes(job: InvestigationJob): NonNullable<
  JevAssessment["comparison"]
>["actualRoutes"] {
  const sessions = [...(job.t3Sessions ?? [])].sort((left, right) =>
    left.startedAt.localeCompare(right.startedAt));
  const routes = sessions.length
    ? sessions.map((session) => ({
        adapterId: session.adapterId,
        modelId: session.modelId,
        ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
      }))
    : (job.engineRoutes ?? []).filter((event) => Boolean(event.engineSessionId))
      .sort((left, right) => left.occurredAt.localeCompare(right.occurredAt))
      .map((event) => ({
        adapterId: event.selection.adapterId,
        modelId: event.selection.modelId,
        ...(event.selection.reasoningEffort
          ? { reasoningEffort: event.selection.reasoningEffort } : {}),
      }));
  return routes.filter((route, index) => routes.findIndex((candidate) =>
    candidate.adapterId === route.adapterId
    && candidate.modelId === route.modelId
    && candidate.reasoningEffort === route.reasoningEffort) === index);
}

const RankingSchema = z.object({
  model: z.string().trim().min(1).max(160),
  intelligence: z.number().int().min(1).max(10),
  judgement: z.number().int().min(1).max(10),
  design: z.number().int().min(1).max(10),
  writing: z.number().int().min(1).max(10),
  computer_use: z.number().int().min(1).max(10),
  cost_per_task: z.number().int().min(1).max(10),
  notes: z.string().max(2_000),
}).strict();
const RankingsSchema = z.array(RankingSchema).min(1).max(100);

const AnswerSchema = z.object({
  type: z.literal("choice"),
  choice: z.string(),
  confidence: z.number().min(0).max(1),
  probabilities: z.record(z.string(), z.number().min(0).max(1)),
}).passthrough();
const ResponseSchema = z.object({
  model: z.string(),
  answers: z.record(z.string(), z.unknown()),
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
  }),
});

type AssessmentInput = NonNullable<JevAssessment["input"]>;

function normalizedName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^claude/, "");
}

export async function buildJevInput(
  data: BrokerData,
  incident: Incident,
  projectRoot: string,
  retrospective = false,
): Promise<AssessmentInput> {
  const rankings = RankingsSchema.parse(JSON.parse(await readFile(
    resolve(projectRoot, "config/model-rankings.json"),
    "utf8",
  )));
  const rankingHash = createHash("sha256")
    .update(JSON.stringify(rankings)).digest("hex");
  const repositorySlug = incidentRepositorySlug(incident);
  const options = projectInvestigationLaunchOptions(
    data, incident.organizationId, incident,
  );
  const desired = desiredStateFor(data, incident.organizationId);
  const eligibleStations = data.agents.flatMap((agent) => {
    const observed = data.observedStates.find((state) =>
      state.agentId === agent.id
      && state.organizationId === incident.organizationId);
    const decision = evaluateDeveloperAssignment({
      agent,
      desiredState: desired,
      observed,
      requestedRepositories: repositorySlug ? [repositorySlug] : [],
    });
    return decision.eligible && repositorySlug
      && decision.repositories.has(repositorySlug) && observed
      ? [{ observed }]
      : [];
  });
  const choices: AssessmentInput["choices"] = [];
  for (const model of options.models.filter((candidate) =>
    repositorySlug && candidate.repositories.includes(repositorySlug))) {
    const name = normalizedName(model.displayName ?? model.modelId);
    const matchingRankings = rankings.filter((item) =>
      normalizedName(item.model) === name
      || normalizedName(model.modelId) === normalizedName(item.model));
    if (matchingRankings.length !== 1) continue;
    const ranking = matchingRankings[0]!;
    const stationLimits = eligibleStations.flatMap(({ observed }) => {
      const catalogs = observed.engineRouting?.catalogs ?? [];
      const accountIds = catalogs
        .filter((catalog) => catalog.adapterId === model.adapterId
          && catalog.availability === "available")
        .flatMap((catalog) => catalog.models)
        .filter((candidate) => candidate.modelId === model.modelId)
        .map((candidate) => candidate.accountId);
      const reports = observed.engineAccountReports
        ?? (observed.engineAccounts ? [observed.engineAccounts] : []);
      return reports.filter((report) => report.adapterId === model.adapterId)
        .flatMap((report) => report.accounts)
        .filter((account) => accountIds.includes(account.id)
          && account.active && account.authenticated)
        .map((account) => ({
          availability: account.limits.availability,
          collectedAt: account.limits.collectedAt,
          windows: account.limits.windows.map((window) => ({
            label: window.label,
            usedPercent: window.usedPercent,
            ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
          })),
        }));
    });
    if (!stationLimits.length) continue;
    const existing = choices.find((choice) => choice.route.modelId === model.modelId);
    if (existing) {
      existing.stationLimits.push(...stationLimits);
      continue;
    }
    choices.push({
      key: `route_${choices.length + 1}`,
      route: { adapterId: model.adapterId, modelId: model.modelId },
      label: model.displayName ?? model.modelId,
      ranking,
      stationLimits,
    });
  }
  const source = redactCredentials(JSON.stringify({
    title: incident.title,
    severity: incident.severity,
    repository: repositorySlug,
    error: incident.error,
    email: incident.email,
    azureDevOps: incident.azureDevOps,
    ...(retrospective ? {} : { triage: incident.triage, timeline: incident.timeline }),
  }));
  const truncated = source.length > 20_000;
  return {
    rubricVersion: 2,
    rankingHash,
    state: truncated ? `${source.slice(0, 19_970)} [truncated]` : source,
    truncated,
    choices,
  };
}

export async function askJev(
  input: AssessmentInput,
  key: string,
  fetcher: typeof fetch = fetch,
): Promise<NonNullable<JevAssessment["result"]>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetcher("https://api.typesafe.ai/v1/systemone", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.JEV_MODEL ?? "jev-latest",
        state: input.state,
        questions: {
          complexity: {
            type: "score",
            instructions: "Rate the coding investigation complexity from the incident evidence.",
            criteria: ["Small, local change", "Moderate investigation", "Hard, uncertain, or broad investigation"],
          },
          design: {
            type: "score",
            instructions: "Rate how much visual or interaction design judgment this investigation needs.",
            criteria: ["None", "Some", "Substantial"],
          },
          recommendation: {
            type: "choice",
            instructions: input.rubricVersion === 2
              ? "Choose the best available coding investigation model for this incident. Balance expected quality, task cost, and the observed remaining rate limits. Choose a model even when incident evidence is limited, and express uncertainty through confidence. These are options for a human to review; do not assume any station will claim the work."
              : "Choose the best coding investigation model and reasoning effort. Balance expected quality, task cost, and the observed remaining rate limits. These are options for a human to review; do not assume any station will claim the work. Choose insufficient_information if the evidence does not support a route.",
            criteria: Object.fromEntries([
              ...input.choices.map((choice) => [choice.key, {
                route: choice.label,
                modelRanking: choice.ranking,
                eligibleStationLimits: choice.stationLimits,
              }]),
              ...(input.rubricVersion === 1
                ? [["insufficient_information", "The incident or route data cannot support a responsible selection."]]
                : []),
            ]),
          },
        },
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`TypeSafe request failed (${response.status}).`);
    const body = ResponseSchema.parse(await response.json());
    const answer = AnswerSchema.parse(body.answers.recommendation);
    const selected = input.choices.find((choice) => choice.key === answer.choice);
    if (!selected && !(input.rubricVersion === 1 && answer.choice === "insufficient_information")) {
      throw new Error("Jev did not select an available route.");
    }
    return {
      ...(selected ? { route: selected.route } : {}),
      choiceKey: answer.choice,
      confidence: answer.confidence,
      probabilities: answer.probabilities,
      answers: body.answers,
      providerModel: body.model,
      inputTokens: body.usage.input_tokens,
      outputTokens: body.usage.output_tokens,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export class JevRecommendationStore {
  constructor(private readonly context: StoreContext, private readonly projectRoot: string) {}

  async rerun(organizationId: string, incidentId: string): Promise<JevAssessment | undefined> {
    const mode = jevMode();
    if (mode === "off") return undefined;
    return this.context.mutate((data) => {
      const incident = data.incidents.find((item) => item.id === incidentId);
      if (!incident) return undefined;
      const now = new Date().toISOString();
      const assessment: JevAssessment = {
        id: `jev_${randomUUID()}`,
        source: "manual",
        rubricVersion: 2,
        mode,
        status: "pending",
        createdAt: now,
        updatedAt: now,
        attempts: 0,
      };
      incident.jevAssessments = [assessment, ...(incident.jevAssessments ?? [])];
      return assessment;
    }, {
      organizationId,
      collections: ["incidents"],
      locks: [{ collection: "incidents", ids: [incidentId] }],
    });
  }

  async backfillRecentMerged(): Promise<number> {
    if (jevMode() !== "shadow" || !process.env.JEV_API_KEY?.trim()) return 0;
    const candidates = this.context.backend.listRecentMergedJevCandidates
      ? (await this.context.backend.listRecentMergedJevCandidates(20)).map((candidate) => ({
          ...candidate,
          job: normalizeData({ jobs: [candidate.job] }, candidate.organizationId, false).jobs[0],
        }))
      : await this.recentMergedFromFile();
    let queued = 0;
    for (const { organizationId, incidentId, job } of candidates) {
      if (!job) continue;
      const added = await this.context.mutate((data) => {
        const incident = data.incidents.find((item) => item.id === incidentId);
        if (!incident || incident.closure?.closedBy !== "system:pr-merge"
          || incident.jevAssessments?.some((item) =>
            item.rubricVersion === 2
            && (item.source === "automatic" || item.source === "retrospective"))) return false;
        const now = new Date().toISOString();
        incident.jevAssessments = [{
          id: `jev_${randomUUID()}`,
          source: "retrospective",
          rubricVersion: 2,
          mode: "shadow",
          comparison: { jobId: job.id, actualRoutes: actualInvestigationRoutes(job) },
          status: "pending",
          createdAt: now,
          updatedAt: now,
          attempts: 0,
        }, ...(incident.jevAssessments ?? [])];
        return true;
      }, {
        organizationId,
        collections: ["incidents"],
        locks: [{ collection: "incidents", ids: [incidentId] }],
      });
      if (added) queued += 1;
    }
    return queued;
  }

  private async recentMergedFromFile(): Promise<Array<{
    organizationId: string; incidentId: string; job: InvestigationJob;
  }>> {
    const data = await this.context.read({ collections: ["incidents", "jobs"] });
    const incidents = data.incidents
      .filter((incident) => incident.closure?.closedBy === "system:pr-merge")
      .sort((left, right) => (right.closure?.closedAt ?? "").localeCompare(left.closure?.closedAt ?? ""));
    return incidents.flatMap((incident) => {
      const job = data.jobs.filter((candidate) => candidate.organizationId === incident.organizationId
        && candidate.incidentId === incident.id && hasMergedReviewRequest(candidate))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
      return job ? [{ organizationId: incident.organizationId, incidentId: incident.id, job }] : [];
    }).slice(0, 20);
  }

  async feedback(
    organizationId: string,
    incidentId: string,
    assessmentId: string,
    verdict: "agree" | "disagree",
    note: string | undefined,
    actor: string,
  ): Promise<JevAssessment | undefined> {
    return this.context.mutate((data) => {
      const assessment = data.incidents.find((item) => item.id === incidentId)
        ?.jevAssessments?.find((item) => item.id === assessmentId);
      if (!assessment || assessment.status !== "complete") return undefined;
      assessment.feedback = {
        verdict,
        ...(note ? { note } : {}),
        actor,
        at: new Date().toISOString(),
      };
      return assessment;
    }, {
      organizationId,
      collections: ["incidents"],
      locks: [{ collection: "incidents", ids: [incidentId] }],
    });
  }

  async processNext(): Promise<boolean> {
    if (jevMode() === "off") return false;
    const now = Date.now();
    const dueRef = await this.context.backend.nextDueJevAssessmentRef?.(
      new Date(now).toISOString(),
      new Date(now - 60_000).toISOString(),
    );
    const organizationIds = this.context.backend.nextDueJevAssessmentRef
      ? (dueRef ? [dueRef.organizationId] : [])
      : await this.context.listOrganizationIds();
    for (const organizationId of organizationIds) {
      const candidate = dueRef ?? (await this.context.read({
        organizationId,
        collections: ["incidents"],
      })).incidents.flatMap((incident) =>
        (incident.jevAssessments ?? []).filter((assessment) =>
          (assessment.status === "pending" && assessment.attempts < 3
            && (!assessment.retryAt || Date.parse(assessment.retryAt) <= now))
          || (assessment.status === "running" && Date.parse(assessment.updatedAt) < now - 60_000),
        ).map((assessment) => ({ incidentId: incident.id, assessmentId: assessment.id })),
      )[0];
      if (!candidate) continue;
      const claimed = await this.context.mutate((current) => {
        const assessment = current.incidents.find((item) => item.id === candidate.incidentId)
          ?.jevAssessments?.find((item) => item.id === candidate.assessmentId);
        if (!assessment) return false;
        if (assessment.attempts >= 3 && assessment.status === "running") {
          assessment.status = "failed";
          assessment.failure = "Jev processing stopped before a result was saved.";
          assessment.updatedAt = new Date().toISOString();
          return false;
        }
        if (assessment.attempts >= 3
          || (assessment.status === "pending" && assessment.retryAt
            && Date.parse(assessment.retryAt) > Date.now())
          || (assessment.status === "running"
            && Date.parse(assessment.updatedAt) >= Date.now() - 60_000)
          || (assessment.status !== "pending" && assessment.status !== "running")) return false;
        assessment.status = "running";
        assessment.attempts += 1;
        assessment.updatedAt = new Date().toISOString();
        delete assessment.retryAt;
        return true;
      }, {
        organizationId,
        collections: ["incidents"],
        locks: [{ collection: "incidents", ids: [candidate.incidentId] }],
      });
      if (!claimed) continue;
      let input: AssessmentInput | undefined;
      let result: JevAssessment["result"];
      let failure: string | undefined;
      let status: JevAssessment["status"] = "complete";
      try {
        const key = process.env.JEV_API_KEY?.trim();
        if (!key) {
          status = "unavailable";
          failure = "Jev API key is not configured on the Hub.";
        } else {
          const snapshot = await this.context.read({
            organizationId,
            collections: ["incidents", "agents", "observedStates", "repositoryDesiredStates"],
          });
          const incident = snapshot.incidents.find((item) => item.id === candidate.incidentId);
          if (!incident) throw new Error("Incident is unavailable.");
          input = incident.jevAssessments?.find((item) =>
            item.id === candidate.assessmentId)?.input
            ?? await buildJevInput(snapshot, incident, this.projectRoot,
              incident.jevAssessments?.find((item) => item.id === candidate.assessmentId)
                ?.source === "retrospective");
          const inputSnapshot = input;
          await this.context.mutate((current) => {
            const assessment = current.incidents.find((item) => item.id === candidate.incidentId)
              ?.jevAssessments?.find((item) => item.id === candidate.assessmentId);
            if (assessment?.status === "running") assessment.input ??= inputSnapshot;
          }, {
            organizationId,
            collections: ["incidents"],
            locks: [{ collection: "incidents", ids: [candidate.incidentId] }],
          });
          if (!input.choices.length) {
            status = "unavailable";
            failure = "No eligible ranked coding route is currently available.";
          } else {
            result = await askJev(input, key);
            if (!result.route) {
              status = "unavailable";
              failure = "Jev reported insufficient information for a route recommendation.";
            }
          }
        }
      } catch (error) {
        failure = error instanceof Error ? redactCredentials(error.message).slice(0, 1_000) : "Jev assessment failed.";
        status = "failed";
      }
      await this.context.mutate((current) => {
        const assessment = current.incidents.find((item) => item.id === candidate.incidentId)
          ?.jevAssessments?.find((item) => item.id === candidate.assessmentId);
        if (!assessment || assessment.status !== "running") return;
        assessment.updatedAt = new Date().toISOString();
        if (input) assessment.input = input;
        if (result) assessment.result = result;
        if (failure) assessment.failure = failure;
        assessment.status = status;
        if (status === "unavailable" && input && !input.choices.length
          && assessment.attempts < 3) {
          assessment.status = "pending";
          assessment.retryAt = new Date(Date.now() + 60_000).toISOString();
          delete assessment.input;
        } else if (status === "failed" && assessment.attempts < 3) {
          assessment.status = "pending";
          assessment.retryAt = new Date(Date.now() + assessment.attempts * 30_000).toISOString();
        }
      }, {
        organizationId,
        collections: ["incidents"],
        locks: [{ collection: "incidents", ids: [candidate.incidentId] }],
      });
      return true;
    }
    return false;
  }
}
