import { openApiStream } from "./api-stream.js";
import { clientUuid } from "@faultline/broker-client";

export type T3SyncConnectionState =
  | "connecting"
  | "connected"
  | "offline";

export function openT3Sync(
  runId: string,
  onConnection: (state: T3SyncConnectionState) => void,
  onPresence?: (viewers: Array<{ actor: string; expiresAt: string }>) => void,
): () => void {
  const viewerId = `view_${clientUuid().replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const query = new URLSearchParams({ viewerId });
  const stream = openApiStream(
    `/api/v1/jobs/${encodeURIComponent(runId)}/t3-sync?${query}`,
  );
  onConnection("connecting");
  stream.onopen = () => onConnection("connected");
  stream.onerror = () => onConnection("offline");
  stream.addEventListener("sync.connected", () => {
    onConnection("connected");
  });
  stream.addEventListener("sync.presence", (event) => {
    try {
      const viewers: unknown = JSON.parse((event as MessageEvent<string>).data);
      if (Array.isArray(viewers)) onPresence?.(viewers.filter((viewer): viewer is { actor: string; expiresAt: string } =>
        typeof viewer?.actor === "string" && typeof viewer?.expiresAt === "string"));
    } catch { onPresence?.([]); }
  });
  return () => stream.close();
}
