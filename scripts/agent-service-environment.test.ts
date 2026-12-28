import { describe, expect, it } from "vitest";
import {
  environmentLinesForAgent,
  managedAgentEnvironment,
} from "./agent-service-environment.js";

describe("managed agent service environment", () => {
  it("keeps raw T3 credentials out of managed service metadata", () => {
    const entries = managedAgentEnvironment("developer", {
      T3_SERVER_URL: "http://127.0.0.1:4000",
      T3_ACCESS_TOKEN_FILE: "/private/t3/credential",
      T3_ACCESS_TOKEN: "must-not-be-managed",
      T3_TOKEN: "must-not-be-managed",
    });
    expect(entries).toEqual(expect.arrayContaining([
      ["T3_ACCESS_TOKEN_FILE", "/private/t3/credential"],
    ]));
    expect(entries.map(([name]) => name)).not.toContain("T3_ACCESS_TOKEN");
    expect(entries.map(([name]) => name)).not.toContain("T3_TOKEN");
    const rendered = [
      environmentLinesForAgent("developer", Object.fromEntries(entries), "xml"),
      environmentLinesForAgent("developer", Object.fromEntries(entries), "env"),
      environmentLinesForAgent("developer", Object.fromEntries(entries), "plist"),
    ].join("\n");
    expect(rendered).not.toContain("must-not-be-managed");
  });
});
