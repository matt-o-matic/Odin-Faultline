import { describe, expect, it } from "vitest";
import {
  publicCapabilityIds,
  publicPlatform,
  publicSourceHealth,
} from "./monitor-targets.js";

describe("monitor target projection", () => {
  it("accepts only public platform and capability fields", () => {
    expect(publicCapabilityIds([
      { id: "monitor.source.flat-file", version: 1, secret: "omit" },
      { version: 1 },
      "invalid",
    ])).toEqual(["monitor.source.flat-file"]);
    expect(publicPlatform({
      os: "linux",
      architecture: "arm64",
      version: "6.8",
      hardwareSerial: "must-not-leave-agent",
    })).toEqual({
      os: "linux",
      architecture: "arm64",
      version: "6.8",
    });
    expect(publicPlatform({
      os: "freebsd",
      architecture: "x64",
      version: "14",
    })).toBeUndefined();
  });

  it("projects safe source health and rejects malformed entries", () => {
    expect(publicSourceHealth([
      {
        id: "src_api",
        status: "online",
        detail: "Following api.log",
        lastActivityAt: "2026-07-24T12:00:00.000Z",
        lastPolledAt: "2026-07-24T12:05:00.000Z",
        lastSuccessfulPollAt: "2026-07-24T12:05:01.000Z",
        nextPollAt: "2026-07-24T12:10:00.000Z",
        lastPollResultCount: 3,
        lastPollNewEventCount: 1,
        credential: "must-not-leave-agent",
      },
      { id: "src_bad", status: "unknown", detail: "invalid" },
    ])).toEqual([{
      id: "src_api",
      status: "online",
      detail: "Following api.log",
      lastActivityAt: "2026-07-24T12:00:00.000Z",
      lastPolledAt: "2026-07-24T12:05:00.000Z",
      lastSuccessfulPollAt: "2026-07-24T12:05:01.000Z",
      nextPollAt: "2026-07-24T12:10:00.000Z",
      lastPollResultCount: 3,
      lastPollNewEventCount: 1,
    }]);
  });
});
