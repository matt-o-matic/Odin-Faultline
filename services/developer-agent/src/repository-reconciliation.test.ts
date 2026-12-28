import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ProviderRegistrationSchema, RepositoryCheckoutStateSchema, RepositoryPolicySchema } from "@faultline/contracts";
import { runCommand, type CommandRunner } from "./process.js";
import { discoverRepositoryCheckouts } from "./repository-service.js";
import { resolveCheckoutPolicies } from "./station-repository-state.js";
import { emptyDesiredState } from "./station-bootstrap.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it.each([false, true])("recognizes a GitHub-confirmed transfer (selected checkout: %s) and uses its default branch", async (selected) => {
  const root = await mkdtemp(join(tmpdir(), "faultline-repository-transfer-"));
  roots.push(root);
  const checkout = join(root, "old-folder");
  await runCommand("git", ["init", "-b", "main", checkout]);
  await runCommand("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "Initial"], { cwd: checkout });
  await runCommand("git", ["remote", "add", "origin", "git@github.com:new-owner/new-name.git"], { cwd: checkout });
  await runCommand("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: checkout });
  await runCommand("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: checkout });
  const policy = RepositoryPolicySchema.parse({
    slug: "old-owner/old-name", defaultBranch: "master",
    scm: { adapterId: "github", registrationId: "prg_test" },
    tracker: { adapterId: "github", registrationId: "prg_test" },
    ...(selected ? { checkoutSelections: [{ stationId: "dev_test", path: checkout }] } : {}),
  });
  const lookups: string[][] = [];
  const execute: CommandRunner = async (command, args, options) => {
    if (command !== "gh") return runCommand(command, args, options);
    lookups.push(args);
    return { stdout: JSON.stringify(args[0] === "repo"
      ? { nameWithOwner: "new-owner/new-name", url: "https://github.com/new-owner/new-name", defaultBranchRef: { name: "main" } }
      : { id: 123, full_name: "new-owner/new-name", html_url: "https://github.com/new-owner/new-name" }), stderr: "" };
  };
  const [checkoutState] = await discoverRepositoryCheckouts([policy], "dev_test", [root], execute);
  expect(checkoutState).toMatchObject({ repositorySlug: policy.slug, status: "available", path: checkout, defaultBranch: "main" });
  expect(lookups.filter((args) => args[0] === "api")).toHaveLength(2);
  const state = emptyDesiredState();
  state.configuration.providerRegistrations = [ProviderRegistrationSchema.parse({
    id: "prg_test", organizationId: state.organizationId, adapterId: "github",
    label: "GitHub", baseUrl: "https://github.com", organizationOrProject: "old-owner",
    enabled: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  })];
  state.configuration.repositories = [policy];
  expect(resolveCheckoutPolicies(state, [RepositoryCheckoutStateSchema.parse(checkoutState)]).get(policy.slug))
    .toMatchObject({ slug: policy.slug, localPath: checkout, defaultBranch: "main" });
  expect(policy.defaultBranch).toBe("master");
});

it("does not adopt another repository when GitHub reports different immutable identities", async () => {
  const root = await mkdtemp(join(tmpdir(), "faultline-repository-transfer-"));
  roots.push(root);
  await runCommand("git", ["init", root]);
  await runCommand("git", ["remote", "add", "origin", "git@github.com:new-owner/new-name.git"], { cwd: root });
  const execute: CommandRunner = async (command, args, options) => {
    if (command !== "gh") return runCommand(command, args, options);
    const first = args.includes("repos/old-owner/old-name");
    return { stdout: JSON.stringify(args[0] === "repo"
      ? { nameWithOwner: "new-owner/new-name", url: "https://github.com/new-owner/new-name", defaultBranchRef: { name: "main" } }
      : { id: first ? 123 : 456, full_name: "new-owner/new-name", html_url: "https://github.com/new-owner/new-name" }), stderr: "" };
  };
  const [state] = await discoverRepositoryCheckouts([RepositoryPolicySchema.parse({ slug: "old-owner/old-name" })], "dev_test", [root], execute);
  expect(state).toMatchObject({ status: "checkout-required" });
  expect(state?.path).toBeUndefined();
});
