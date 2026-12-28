import { describe, expect, it, vi } from "vitest";
import {
  RepositoryConfigurationSchema,
  type RepositoryConfiguration,
} from "@faultline/contracts";
import { applyConfigurationTransaction } from "./configuration-transaction.js";

describe("monitor configuration transaction", () => {
  it("rolls every runtime target back when durable persistence fails", async () => {
    const previous = configuration("src_previous");
    const next = configuration("src_next");
    const primary = vi.fn((value: RepositoryConfiguration) =>
      value.monitorSources[0]?.id);
    const follower = vi.fn();
    const rollbackPersistence = vi.fn(async () => undefined);

    await expect(applyConfigurationTransaction({
      previous,
      next,
      applyPrimary: primary,
      followers: [{ apply: follower }],
      persist: async () => {
        throw new Error("disk unavailable");
      },
      rollbackPersistence,
    })).rejects.toThrow(/disk unavailable/i);

    expect(primary.mock.calls.map(([value]) =>
      value.monitorSources[0]?.id)).toEqual([
      "src_next",
      "src_previous",
    ]);
    expect(follower.mock.calls.map(([value]) =>
      value.monitorSources[0]?.id)).toEqual([
      "src_next",
      "src_previous",
    ]);
    expect(rollbackPersistence).toHaveBeenCalledOnce();
  });

  it("reports success only after every target and persistence succeed", async () => {
    const previous = configuration("src_previous");
    const next = configuration("src_next");
    const order: string[] = [];
    const result = await applyConfigurationTransaction({
      previous,
      next,
      applyPrimary: () => {
        order.push("primary");
        return { repositories: 1 };
      },
      followers: [{
        apply: () => {
          order.push("follower");
        },
      }],
      persist: async () => {
        order.push("persist");
      },
      rollbackPersistence: async () => {
        order.push("rollback-persistence");
      },
    });
    expect(result).toEqual({ repositories: 1 });
    expect(order).toEqual(["primary", "follower", "persist"]);
  });

  it("attempts every rollback even when one runtime rollback fails", async () => {
    const previous = configuration("src_previous");
    const next = configuration("src_next");
    const followerRollbacks: string[] = [];
    const rollbackPersistence = vi.fn(async () => undefined);

    await expect(applyConfigurationTransaction({
      previous,
      next,
      applyPrimary: (value) => {
        if (value === previous) throw new Error("primary rollback failed");
        return undefined;
      },
      followers: [{
        apply: (value) => {
          if (value === next) throw new Error("activation failed");
          followerRollbacks.push(value.monitorSources[0]!.id);
        },
      }],
      persist: async () => undefined,
      rollbackPersistence,
    })).rejects.toThrow(/rollback failed/i);

    expect(followerRollbacks).toEqual(["src_previous"]);
    expect(rollbackPersistence).not.toHaveBeenCalled();
  });
});

function configuration(sourceId: string): RepositoryConfiguration {
  return RepositoryConfigurationSchema.parse({
    monitorSources: [{
      id: sourceId,
      label: sourceId,
      adapterId: "flat-file",
      environment: "production",
      monitorAgentIds: ["mon_test"],
      paths: ["/var/log/faultline.log"],
    }],
  });
}
