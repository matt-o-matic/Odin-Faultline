import { describe, expect, it, vi } from "vitest";
import { retryPostgresTransaction } from "./postgres-transaction-retry.js";

describe("PostgreSQL transaction retry", () => {
  it("retries transient deadlocks and serialization failures", async () => {
    const operation = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("deadlock"), { code: "40P01" }))
      .mockRejectedValueOnce(Object.assign(new Error("serialization"), { code: "40001" }))
      .mockResolvedValue("committed");

    await expect(retryPostgresTransaction(operation)).resolves.toBe("committed");
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it("does not retry permanent database failures", async () => {
    const failure = Object.assign(new Error("constraint"), { code: "23505" });
    const operation = vi.fn().mockRejectedValue(failure);

    await expect(retryPostgresTransaction(operation)).rejects.toBe(failure);
    expect(operation).toHaveBeenCalledOnce();
  });
});
