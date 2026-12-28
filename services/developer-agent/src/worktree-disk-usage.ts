import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";

export async function measureWorktreeDiskUsage(
  path: string,
  options: { maximumEntries?: number; maximumDurationMs?: number; signal?: AbortSignal } = {},
): Promise<{ diskUsageBytes?: number; diskUsageObservedAt?: string }> {
  const deadline = Date.now() + (options.maximumDurationMs ?? 2_000);
  const maximumEntries = options.maximumEntries ?? 100_000;
  let entries = 0;
  let bytes = 0;
  const visited = new Set<string>();
  const pending = [path];
  try {
    const root = await lstat(path);
    if (!root.isDirectory() || root.isSymbolicLink()) return {};
    while (pending.length) {
      if (Date.now() >= deadline || options.signal?.aborted) return {};
      const current = pending.pop()!;
      const stats = await lstat(current);
      if (stats.isSymbolicLink() || stats.dev !== root.dev) continue;
      if (!stats.isDirectory() && !stats.isFile()) continue;
      const identity = `${stats.dev}:${stats.ino}`;
      if (visited.has(identity)) continue;
      visited.add(identity);
      if (!Number.isSafeInteger(stats.blocks) || stats.blocks < 0) return {};
      bytes += stats.blocks * 512;
      if (!Number.isSafeInteger(bytes)) return {};
      if (stats.isDirectory()) {
        const directory = await opendir(current);
        for await (const entry of directory) {
          if (++entries > maximumEntries || Date.now() >= deadline || options.signal?.aborted) return {};
          if (!entry.isSymbolicLink()) pending.push(join(current, entry.name));
        }
      }
    }
    return { diskUsageBytes: bytes, diskUsageObservedAt: new Date().toISOString() };
  } catch { return {}; }
}
