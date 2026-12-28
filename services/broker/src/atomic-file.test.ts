import { describe, expect, it, vi } from "vitest";
import { replaceFileAtomically } from "./atomic-file.js";

describe("replaceFileAtomically", () => {
  it("retries transient Windows replacement failures", async () => {
    const renameFile = vi.fn()
      .mockRejectedValueOnce(fileError("EPERM"))
      .mockRejectedValueOnce(fileError("EBUSY"))
      .mockResolvedValue(undefined);
    const wait = vi.fn(async () => undefined);

    await replaceFileAtomically("source.tmp", "state.json", renameFile, wait);

    expect(renameFile).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toEqual([[20], [40]]);
  });

  it("does not retry non-transient failures", async () => {
    const failure = fileError("ENOENT");
    const renameFile = vi.fn().mockRejectedValue(failure);
    const wait = vi.fn(async () => undefined);

    await expect(
      replaceFileAtomically("source.tmp", "state.json", renameFile, wait),
    ).rejects.toBe(failure);
    expect(renameFile).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it("stops after the bounded transient retry window", async () => {
    const failure = fileError("EACCES");
    const renameFile = vi.fn().mockRejectedValue(failure);
    const wait = vi.fn(async () => undefined);

    await expect(
      replaceFileAtomically("source.tmp", "state.json", renameFile, wait),
    ).rejects.toBe(failure);
    expect(renameFile).toHaveBeenCalledTimes(7);
    expect(wait).toHaveBeenCalledTimes(6);
  });
});

function fileError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`rename failed with ${code}`), { code });
}
