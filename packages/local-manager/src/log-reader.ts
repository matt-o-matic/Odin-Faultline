import { open, realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { redactCredentials } from "@faultline/contracts";
import { assertPathContained } from "@faultline/platform-paths";

export interface ManagedLog {
  component: "manager" | "developer" | "intake" | "updater" | "installer";
  path: string;
  ownedRoot: string;
}

export interface LocalLogExcerpt {
  component: ManagedLog["component"];
  file: string;
  content: string;
  truncated: boolean;
}

export class BoundedLogReader {
  constructor(private readonly logs: ManagedLog[]) {}

  async read(component?: ManagedLog["component"], maximumBytes = 256 * 1024): Promise<LocalLogExcerpt[]> {
    const boundedBytes = Math.max(1_024, Math.min(maximumBytes, 1024 * 1024));
    const selected = this.logs.filter((log) => !component || log.component === component);
    const results: LocalLogExcerpt[] = [];
    for (const log of selected) {
      const configured = assertPathContained(resolve(log.path), resolve(log.ownedRoot));
      const actual = await realpath(configured).catch(() => undefined);
      const actualRoot = await realpath(resolve(log.ownedRoot)).catch(() => resolve(log.ownedRoot));
      if (!actual) continue;
      assertPathContained(actual, actualRoot);
      const handle = await open(actual, "r");
      try {
        const stat = await handle.stat();
        const length = Math.min(stat.size, boundedBytes);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, Math.max(0, stat.size - length));
        results.push({
          component: log.component,
          file: basename(actual),
          content: redactCredentials(buffer.toString("utf8")),
          truncated: stat.size > length,
        });
      } finally {
        await handle.close();
      }
    }
    return results;
  }
}
