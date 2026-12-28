import { z } from "zod";
import { createHash } from "node:crypto";
import { CodexClassifier, type PrReviewAssessmentInput } from "./codex-classifier.js";
import type { PrReviewSnapshot } from "@faultline/contracts";
import { runCommand, type CommandRunner } from "./process.js";
import { isSameGitHubRepository } from "./github-repository-alias.js";

const copilotLogins = new Set(["copilot-pull-request-reviewer", "copilot-pull-request-reviewer[bot]", "Copilot"]);
const options = { timeoutMs: 30_000, maxBuffer: 4 * 1024 * 1024 };
const sha = z.string().regex(/^[a-f0-9]{40,64}$/);
const identityFields = `id url number headRefOid state
  reviewRequests(first:100) { nodes { requestedReviewer { ... on Bot { login } ... on User { login } } } pageInfo { hasNextPage } }`;
const reviewFields = `reviews(last:100) { nodes {
  databaseId body state submittedAt author { login } commit { oid }
} pageInfo { hasPreviousPage } }`;
const requestSchema = z.object({
  nodes: z.array(z.object({ requestedReviewer: z.object({ login: z.string().optional() }).nullable() })),
  pageInfo: z.object({ hasNextPage: z.boolean() }),
});
const prSchema = z.object({
  id: z.string().min(1), url: z.string(), number: z.number().int(), headRefOid: sha,
  state: z.enum(["OPEN", "CLOSED", "MERGED"]), reviewRequests: requestSchema,
});
const reviewSchema = z.object({
  databaseId: z.number().int().positive(), body: z.string(), state: z.string(),
  submittedAt: z.string().datetime({ offset: true }).nullable(),
  author: z.object({ login: z.string() }).nullable(), commit: z.object({ oid: sha }).nullable(),
});

type Target = { repositorySlug: string; referenceUrl: string };
type Identity = Awaited<ReturnType<typeof parseTarget>>;

const classifier = new CodexClassifier();
const assessments = new Map<string, { fingerprint: string; result: Awaited<ReturnType<CodexClassifier["classifyPrReview"]>> }>();

export async function readGitHubPrReviews(target: Target, execute: CommandRunner = runCommand,
  classify = (input: PrReviewAssessmentInput, _review: { reviewId: string; headSha: string }) => classifier.classifyPrReview(input),
): Promise<PrReviewSnapshot> {
  const identity = await parseTarget(target, execute);
  const raw = await readPullRequest(identity, execute, true);
  const pr = prSchema.extend({ reviews: z.object({
    nodes: z.array(reviewSchema), pageInfo: z.object({ hasPreviousPage: z.boolean() }),
  }) }).parse(raw);
  await assertIdentity(pr, identity, execute);
  const snapshot: PrReviewSnapshot = {
    headSha: pr.headRefOid, state: pr.state.toLowerCase() as PrReviewSnapshot["state"], requested: isRequested(pr),
  };
  const reviews = pr.reviews.nodes.filter((review) => review.author && copilotLogins.has(review.author.login)
    && ["COMMENTED", "APPROVED", "CHANGES_REQUESTED"].includes(review.state)
    && review.submittedAt && review.commit);
  reviews.sort((a, b) => Date.parse(b.submittedAt!) - Date.parse(a.submittedAt!)
    || Number(b.commit!.oid === pr.headRefOid) - Number(a.commit!.oid === pr.headRefOid)
    || b.databaseId - a.databaseId);
  const review = reviews[0];
  if (!review) {
    if (pr.reviews.pageInfo.hasPreviousPage) throw new Error("The recent review window does not contain a completed Copilot review.");
    return snapshot;
  }
  snapshot.review = {
    id: String(review.databaseId), headSha: review.commit!.oid, submittedAt: review.submittedAt!,
    mediumOrHigher: 0, unclassified: 1,
  };
  if (snapshot.state !== "open" || snapshot.requested || review.commit!.oid !== snapshot.headSha) return snapshot;
  const openThreads = await readOpenThreads(identity, execute);
  const input = { latestReview: review.body, openThreads };
  const fingerprint = createHash("sha256").update(JSON.stringify([review.databaseId, snapshot.headSha, input])).digest("hex");
  const cached = assessments.get(target.referenceUrl);
  const result = cached?.fingerprint === fingerprint ? cached.result : await classify(input, { reviewId: String(review.databaseId), headSha: snapshot.headSha });
  assessments.delete(target.referenceUrl);
  assessments.set(target.referenceUrl, { fingerprint, result });
  if (assessments.size > 128) assessments.delete(assessments.keys().next().value!);
  snapshot.review = {
    id: String(review.databaseId), headSha: review.commit!.oid, submittedAt: review.submittedAt!,
    mediumOrHigher: Number(result.high || result.medium), manyLow: result.manyLow, unclassified: 0,
  };
  return snapshot;
}

export async function requestGitHubPrReview(
  target: Target & { expectedHeadSha: string; writeMode: "live" | "dry-run"; authorize?: () => Promise<boolean> },
  execute: CommandRunner = runCommand,
): Promise<{ requested: boolean }> {
  const identity = await parseTarget(target, execute);
  sha.parse(target.expectedHeadSha);
  if (target.writeMode !== "live") return { requested: false };
  const pr = prSchema.parse(await readPullRequest(identity, execute, false));
  await assertIdentity(pr, identity, execute);
  if (pr.state !== "OPEN") throw new Error("The pull request is no longer open.");
  if (pr.headRefOid !== target.expectedHeadSha) throw new Error("The pull request head changed before requesting a review.");
  if (isRequested(pr)) return { requested: true };
  const eventSchema = z.object({ id: z.number().int().positive(), event: z.string() });
  const path = `repos/${identity.slug}/issues/${identity.number}/events`;
  const before = await readPages(path, execute, eventSchema);
  const previous = Math.max(0, ...before.filter((event) => event.event === "copilot_work_started").map((event) => event.id));
  if (target.authorize && !await target.authorize()) return { requested: false };
  const result = await graphql(execute, ["-f", `query=mutation($pr:ID!) {
    requestReviewsByLogin(input:{pullRequestId:$pr,botLogins:["copilot-pull-request-reviewer"]}) {
      pullRequest { ${identityFields} }
    }
  }`, "-f", `pr=${pr.id}`]);
  const updated = prSchema.parse(z.object({ data: z.object({ requestReviewsByLogin: z.object({ pullRequest: z.unknown() }) }) })
    .parse(result).data.requestReviewsByLogin.pullRequest);
  await assertIdentity(updated, identity, execute);
  if (updated.headRefOid !== target.expectedHeadSha) throw new Error("The pull request head changed while requesting a review.");
  if (isRequested(updated)) return { requested: true };
  const after = await readPages(path, execute, eventSchema);
  if (after.some((event) => event.event === "copilot_work_started" && event.id > previous)) return { requested: true };
  throw new Error("GitHub did not confirm the Copilot review request. Check the PR before retrying.");
}

async function readOpenThreads(identity: Identity, execute: CommandRunner): Promise<PrReviewAssessmentInput["openThreads"]> {
  const commentsFields = `nodes { body author { login } } pageInfo { hasNextPage endCursor }`;
  const commentsSchema = z.object({
    nodes: z.array(z.object({ body: z.string(), author: z.object({ login: z.string() }).nullable() })),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  });
  const result: PrReviewAssessmentInput["openThreads"] = [];
  let cursor: string | null = null;
  do {
    const data = await graphql(execute, ["-f", `query=query($owner:String!,$name:String!,$number:Int!,$cursor:String) {
      repository(owner:$owner,name:$name) { pullRequest(number:$number) {
        reviewThreads(first:100,after:$cursor) { nodes { id isResolved path comments(first:100) { ${commentsFields} } }
          pageInfo { hasNextPage endCursor } }
      } }
    }`, "-f", `owner=${identity.owner}`, "-f", `name=${identity.name}`, "-F", `number=${identity.number}`,
    ...(cursor ? ["-f", `cursor=${cursor}`] : [])]);
    const page = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({ reviewThreads: z.object({
      nodes: z.array(z.object({ id: z.string(), isResolved: z.boolean(), path: z.string(), comments: commentsSchema })),
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    }) }) }) }) }).parse(data).data.repository.pullRequest.reviewThreads;
    for (const thread of page.nodes) {
      if (thread.isResolved) continue;
      const comments = [...thread.comments.nodes];
      let more = thread.comments.pageInfo;
      while (more.hasNextPage) {
        const raw = await graphql(execute, ["-f", `query=query($id:ID!,$cursor:String) {
          node(id:$id) { ... on PullRequestReviewThread { comments(first:100,after:$cursor) { ${commentsFields} } } }
        }`, "-f", `id=${thread.id}`, "-f", `cursor=${more.endCursor}`]);
        const next = z.object({ data: z.object({ node: z.object({ comments: commentsSchema }) }) }).parse(raw).data.node.comments;
        comments.push(...next.nodes);
        more = next.pageInfo;
      }
      result.push({ id: thread.id, path: thread.path,
        comments: comments.map(comment => ({ body: comment.body, author: comment.author?.login ?? null })) });
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return result;
}

async function parseTarget(target: Target, execute: CommandRunner) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(target.repositorySlug)) throw new Error("Invalid GitHub repository slug.");
  const url = new URL(target.referenceUrl);
  const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/);
  const mismatch = new Error("GitHub PR URL does not match the recorded repository.");
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search || url.hash
    || !match || !Number.isSafeInteger(Number(match[3]))) throw mismatch;
  // A transferred or renamed repository keeps its recorded slug while new PR URLs use the current name.
  const slug = `${match[1]}/${match[2]}`;
  if (slug.toLowerCase() !== target.repositorySlug.toLowerCase()
    && !await isSameGitHubRepository(target.repositorySlug, slug, execute)) throw mismatch;
  return { slug, owner: match[1]!, name: match[2]!, number: Number(match[3]), url: url.toString().replace(/\/$/, "") };
}

/** GitHub answers for a moved repository under its current name, so accept that URL once GitHub confirms the alias. */
async function assertIdentity(pr: z.infer<typeof prSchema>, identity: Identity, execute: CommandRunner) {
  if (pr.number !== identity.number) throw new Error("GitHub returned a different pull request.");
  if (pr.url.toLowerCase() === identity.url.toLowerCase()) return;
  const current = pr.url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)$/);
  if (!current || Number(current[3]) !== identity.number
    || !await isSameGitHubRepository(identity.slug, `${current[1]}/${current[2]}`, execute)) {
    throw new Error("GitHub returned a different pull request.");
  }
  Object.assign(identity, { slug: `${current[1]}/${current[2]}`, owner: current[1]!, name: current[2]!, url: pr.url });
}

function isRequested(pr: z.infer<typeof prSchema>): boolean {
  if (pr.reviewRequests.pageInfo.hasNextPage) throw new Error("GitHub returned too many requested reviewers to inspect safely.");
  return pr.reviewRequests.nodes.some((node) => node.requestedReviewer?.login && copilotLogins.has(node.requestedReviewer.login));
}

async function readPullRequest(identity: Identity, execute: CommandRunner, reviews: boolean) {
  const result = await graphql(execute, ["-f", `query=query($owner:String!,$name:String!,$number:Int!) {
    repository(owner:$owner,name:$name) { pullRequest(number:$number) { ${identityFields} ${reviews ? reviewFields : ""} } }
  }`, "-f", `owner=${identity.owner}`, "-f", `name=${identity.name}`, "-F", `number=${identity.number}`]);
  return z.object({ data: z.object({ repository: z.object({ pullRequest: z.unknown() }) }) }).parse(result).data.repository.pullRequest;
}

async function graphql(execute: CommandRunner, args: string[]) {
  const { stdout } = await execute("gh", ["api", "--hostname", "github.com", "graphql", ...args], options);
  const result = JSON.parse(stdout) as { errors?: unknown[] };
  if (result.errors?.length) throw new Error("GitHub could not complete the PR review request.");
  return result;
}

async function readPages<T>(path: string, execute: CommandRunner, schema: z.ZodType<T>): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const { stdout } = await execute("gh", ["api", "--hostname", "github.com", "--method", "GET", `${path}?per_page=100&page=${page}`], options);
    const records = z.array(schema).parse(JSON.parse(stdout));
    all.push(...records);
    if (records.length < 100) return all;
  }
  throw new Error("The pull request review data exceeded the bounded page limit.");
}
