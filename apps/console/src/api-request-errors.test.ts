import { BrokerRequestError } from "@faultline/broker-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "./api.js";

afterEach(() => vi.unstubAllGlobals());

describe("console authentication request errors", () => {
  it("preserves status, revision, and Retry-After details", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: "Configuration changed; refresh and try again.",
      currentRevisionId: "rev_newer",
    }), {
      status: 409,
      headers: {
        "content-type": "application/json",
        "retry-after": "3",
      },
    })));

    const error = await request(
      "/api/auth/login",
      { method: "POST", body: "{}" },
      false,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BrokerRequestError);
    expect(error).toMatchObject({
      status: 409,
      currentRevisionId: "rev_newer",
      retryAfterMilliseconds: 3_000,
    });
  });
});
