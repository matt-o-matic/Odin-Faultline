import { afterEach, expect, it, vi } from "vitest";
import { BrokerClient, BrokerRequestError, clientUuid } from "./index.js";

afterEach(() => vi.unstubAllGlobals());

it("invokes the ambient fetch with its global receiver", async () => {
  let receiver: unknown;
  let requestedUrl = "";
  vi.stubGlobal("fetch", function (this: unknown, input: URL | RequestInfo) {
    receiver = this;
    requestedUrl = String(input);
    return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
  });

  const client = new BrokerClient({ baseUrl: "https://broker.example" });
  await client.runs();

  expect(receiver).toBe(globalThis);
  expect(requestedUrl).toBe("https://broker.example/api/v1/jobs?page=1&pageSize=100&sort=newest");
});

it("creates an RFC 4122 version 4 UUID when randomUUID is unavailable", () => {
  const id = clientUuid({
    getRandomValues(values) {
      values.forEach((_, index) => {
        values[index] = index;
      });
      return values;
    },
  });

  expect(id).toBe("00010203-0405-4607-8809-0a0b0c0d0e0f");
});

it("preserves revision-conflict detail without exposing response internals", async () => {
  const client = new BrokerClient({
    baseUrl: "https://broker.example",
    fetch: vi.fn(async () => new Response(JSON.stringify({
      error: "Configuration changed; refresh and try again.",
      currentRevisionId: "rev_newer",
    }), {
      status: 409,
      headers: { "content-type": "application/json" },
    })) as typeof fetch,
  });

  const error = await client.request("/api/configuration", {
    method: "PUT",
    body: "{}",
  }).catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(BrokerRequestError);
  expect(error).toMatchObject({
    message: "Configuration changed; refresh and try again.",
    status: 409,
    currentRevisionId: "rev_newer",
  });
});

it("preserves the broker retry delay for bounded client backoff", async () => {
  const client = new BrokerClient({
    baseUrl: "https://broker.example",
    fetch: vi.fn(async () => new Response(JSON.stringify({
      error: "Request rate limit exceeded",
    }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": "5",
      },
    })) as typeof fetch,
  });

  const error = await client.request("/api/incidents")
    .catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(BrokerRequestError);
  expect(error).toMatchObject({
    status: 429,
    retryAfterMilliseconds: 5_000,
  });
});
