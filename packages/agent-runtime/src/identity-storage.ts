import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const writes = new Map<string, Promise<void>>();

export async function writeIdentity(path: string, identity: unknown): Promise<void> {
  const absolutePath = resolve(path);
  const pending = (writes.get(absolutePath) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${absolutePath}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporaryPath, "wx", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(identity, null, 2)}\n`, "utf8");
        await file.sync();
      } finally { await file.close(); }
      await rename(temporaryPath, absolutePath);
      if (process.platform !== "win32") {
        const directory = await open(dirname(absolutePath), "r");
        try { await directory.sync(); } finally { await directory.close(); }
      }
    } finally { await rm(temporaryPath, { force: true }); }
  });
  writes.set(absolutePath, pending);
  try { await pending; } finally {
    if (writes.get(absolutePath) === pending) writes.delete(absolutePath);
  }
}
