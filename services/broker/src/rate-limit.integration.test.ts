import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import { RequestRateLimiter } from "./rate-limit.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const integration = describe.runIf(Boolean(databaseUrl));
const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
let first: RequestRateLimiter;
let second: RequestRateLimiter;

integration("PostgreSQL request rate limiting", () => {
  beforeAll(async () => {
    first = new RequestRateLimiter(databaseUrl);
    second = new RequestRateLimiter(databaseUrl);
    await first.initialize();
    await second.initialize();
  });

  afterAll(async () => {
    await first?.close();
    await second?.close();
  });

  it("enforces one shared window across broker processes", async () => {
    const key = `cross-broker-rate:${runId}`;
    const decisions = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        (index % 2 ? first : second).consume(key, 5, 60_000)),
    );
    expect(decisions.filter((decision) => decision.allowed)).toHaveLength(5);
    expect(decisions.filter((decision) => !decision.allowed)).toHaveLength(5);
    expect(decisions.every((decision) =>
      decision.limit === 5
      && decision.remaining >= 0
      && decision.remaining <= 4)).toBe(true);
    expect((await first.consume(
      `${key}:other-identity`,
      5,
      60_000,
    )).allowed).toBe(true);
  });
});
