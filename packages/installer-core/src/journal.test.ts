import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InstallerJournalStore } from "./journal.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("InstallerJournalStore reset", () => {
  it("removes a cancelled journal so a new pairing operation can begin", async () => {
    const store = await journalStore();
    await createJournal(store);
    await store.update((journal) => {
      journal.phase = "cancelled";
    });

    await expect(store.resetCancelled()).resolves.toBe(true);
    await expect(store.load()).resolves.toBeUndefined();
  });

  it("refuses to reset a non-cancelled enrollment", async () => {
    const store = await journalStore();
    await createJournal(store);

    await expect(store.resetCancelled()).rejects.toThrow(/only a cancelled/i);
    await expect(store.load()).resolves.toEqual(
      expect.objectContaining({ phase: "new" }),
    );
  });
});

async function journalStore(): Promise<InstallerJournalStore> {
  const root = await mkdtemp(join(tmpdir(), "faultline-installer-journal-"));
  temporaryDirectories.push(root);
  return new InstallerJournalStore(join(root, "journal.json"));
}

async function createJournal(store: InstallerJournalStore): Promise<void> {
  await store.create({
    phase: "new",
    brokerUrl: "https://faultline.test/",
    installerVersion: "1.2.3",
    platform: { os: "windows", architecture: "x64", version: "test" },
    hostname: "desktop-fixture",
    friendlyName: "Desktop fixture",
    reducedAssuranceAcknowledged: false,
    authorizedRoles: [],
    endpoints: {},
    steps: {},
    endpointIds: [],
  });
}
