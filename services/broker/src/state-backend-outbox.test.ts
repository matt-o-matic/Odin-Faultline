import { expect, it, vi } from "vitest";
import { PostgresStateBackend } from "./state-backend.js";
import * as outbox from "./state-backend-outbox.js";

it("continues claiming during repeated retention failures on minute-spaced polls", async () => {
  let now = 1_000_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const prune = vi.spyOn(outbox, "prunePostgresOutbox").mockRejectedValue(new Error("retention timeout"));
  const claim = vi.spyOn(outbox, "claimPostgresOutbox").mockResolvedValue([]);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const backend = new PostgresStateBackend("postgresql://localhost/unused");
  try {
    for (let poll = 0; poll < 3; poll += 1) {
      await expect(backend.claimOutbox()).resolves.toEqual([]);
      now += 60_000;
    }
    expect(prune).toHaveBeenCalledTimes(3);
    expect(claim).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(3);
    await backend.claimOutbox();
    await backend.claimOutbox();
    expect(prune).toHaveBeenCalledTimes(4);
    expect(claim).toHaveBeenCalledTimes(5);
  } finally {
    await backend.close();
    clock.mockRestore();
    prune.mockRestore();
    claim.mockRestore();
    warn.mockRestore();
  }
});
