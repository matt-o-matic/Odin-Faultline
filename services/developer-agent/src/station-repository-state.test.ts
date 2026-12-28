import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryPolicySchema } from "@faultline/contracts";
import { discoverRepositoryCheckouts } from "./repository-service.js";
import { runCommand, type CommandRunner } from "./process.js";
import { createRepositoryCheckoutRefresh, startRepositoryCheckoutRecovery } from "./station-repository-state.js";
import { emptyDesiredState } from "./station-bootstrap.js";

afterEach(() => vi.useRealTimers());

describe("repository checkout recovery", () => {
  it("rediscovers and reports an existing checkout after a transient Git failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-checkout-recovery-"));
    let timer: NodeJS.Timeout | undefined;
    try {
      const checkout = join(root, "customer", "payments");
      await mkdir(join(root, "customer"));
      for (let index = 0; index < 150; index += 1) {
        await mkdir(join(root, `unrelated-${index}`, "nested"), { recursive: true });
      }
      await runCommand("git", ["init", checkout]);
      await runCommand("git", ["remote", "add", "origin", "git@github.com:example/payments.git"], { cwd: checkout });
      const policies = [RepositoryPolicySchema.parse({
        slug: "example/payments", testCommands: [],
      })];
      let failGit = true;
      let active = 0;
      let maximumActive = 0;
      const runner: CommandRunner = async (command, args, options) => {
        expect(options?.cwd).toBe(checkout);
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        try {
          if (failGit) throw new Error("Git probe timed out");
          return await runCommand(command, args, options);
        } finally {
          active -= 1;
        }
      };
      const discover = () => discoverRepositoryCheckouts(policies, "dev_test", [root], runner);
      let states = await discover();
      expect(states[0]?.status).toBe("checkout-required");
      failGit = false;
      const report = vi.fn(async () => undefined);
      const state = emptyDesiredState();
      state.configuration.repositories = policies;
      const refresh = createRepositoryCheckoutRefresh({
        stationId: "dev_test", state: () => state, sourceFolders: () => [root],
        apply: (next) => { states = next; },
      }, discover);
      timer = startRepositoryCheckoutRecovery({
        checkouts: () => states,
        refresh,
        report,
        failed: (error) => { throw error; },
      }, 10);
      await vi.waitFor(() => expect(states[0]).toMatchObject({ status: "available", path: checkout }), { timeout: 2_000 });
      expect(report).toHaveBeenCalledOnce();
      clearInterval(timer);
      expect(maximumActive).toBe(1);
      expect(active).toBe(0);
    } finally {
      clearInterval(timer);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("shares concurrent refreshes and discards discovery for a replaced policy", async () => {
    let state = emptyDesiredState();
    let finish!: (value: []) => void;
    const discover = vi.fn(() => new Promise<[]>((resolve) => { finish = resolve; }));
    const apply = vi.fn();
    const refresh = createRepositoryCheckoutRefresh({
      stationId: "dev_test", state: () => state, sourceFolders: () => [], apply,
    }, discover);
    const first = refresh();
    const second = refresh();
    expect(discover).toHaveBeenCalledOnce();
    state = emptyDesiredState();
    finish([]);
    await Promise.all([first, second]);
    expect(apply).not.toHaveBeenCalled();
    const third = refresh();
    finish([]);
    await third;
    expect(discover).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledOnce();
  });

  it("does not overlap scans and retries publication without rescanning a recovered checkout", async () => {
    vi.useFakeTimers();
    let available = false;
    let finish!: () => void;
    const refresh = vi.fn(() => new Promise<void>((resolve) => {
      finish = () => { available = true; resolve(); };
    }));
    const report = vi.fn().mockRejectedValueOnce(new Error("Hub unavailable")).mockResolvedValue(undefined);
    const failed = vi.fn();
    const timer = startRepositoryCheckoutRecovery({
      checkouts: () => [{ stationId: "dev_test", repositorySlug: "example/payments", sourceFolders: [],
        observedAt: new Date().toISOString(), status: available ? "available" : "checkout-required" }],
      refresh, report, failed,
    }, 100);
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refresh).toHaveBeenCalledOnce();
      finish();
      await vi.advanceTimersByTimeAsync(100);
      expect(report).toHaveBeenCalledTimes(2);
      expect(failed).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refresh).toHaveBeenCalledOnce();
      expect(report).toHaveBeenCalledTimes(2);
    } finally {
      clearInterval(timer);
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});
