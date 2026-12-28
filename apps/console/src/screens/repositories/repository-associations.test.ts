import type {
  RepositoryPolicy,
  RuntimeProcessBinding,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  associationOwner,
  appendCommand,
  commandValidationError,
  formatCommands,
  logChoices,
  parseCommandLines,
  processChoices,
} from "./repository-associations.js";

describe("repository association view", () => {
  it("keeps configured process and log bindings visible when not observed", () => {
    const processes = [{
      name: "observed-api",
      status: "online",
      logs: [{ path: "/logs/api.log", kind: "out" }],
    }] as RuntimeProcessBinding[];

    expect(processChoices(processes, ["remote-worker"])).toEqual([
      "observed-api",
      "remote-worker",
    ]);
    expect(logChoices(processes, ["/logs/remote.log"])).toEqual([
      {
        path: "/logs/api.log",
        label: "observed-api · out",
        observed: true,
      },
      {
        path: "/logs/remote.log",
        label: "Configured log path",
        observed: false,
      },
    ]);
  });

  it("reports exclusive owners for every association class", () => {
    const policy = {
      slug: "acme/owner",
      associations: {
        processes: ["api"],
        logPaths: ["/logs/api.log"],
        services: ["checkout"],
      },
    } as RepositoryPolicy;

    expect(associationOwner([policy], "processes", "api", "acme/new"))
      .toBe("acme/owner");
    expect(associationOwner([policy], "logPaths", "/logs/api.log", "acme/new"))
      .toBe("acme/owner");
    expect(associationOwner([policy], "services", "checkout", "acme/new"))
      .toBe("acme/owner");
  });

  it("parses normal command entry into argument arrays", () => {
    expect(parseCommandLines(
      'npm test\nnpm run check\nnpm test -- "payments api"',
    )).toEqual([
      ["npm", "test"],
      ["npm", "run", "check"],
      ["npm", "test", "--", "payments api"],
    ]);
  });

  it("keeps existing JSON-array policies editable", () => {
    expect(parseCommandLines('["npm","run","ci"]')).toEqual([
      ["npm", "run", "ci"],
    ]);
    expect(parseCommandLines(formatCommands([
      ["npm", "test", "--", "payments api"],
      ["C:\\Program Files\\node.exe", "--version"],
    ]))).toEqual([
      ["npm", "test", "--", "payments api"],
      ["C:\\Program Files\\node.exe", "--version"],
    ]);
  });

  it("rejects shell syntax and reports invalid quoting before save", () => {
    expect(commandValidationError("npm test && npm run lint"))
      .toMatch(/shell syntax/i);
    expect(commandValidationError('npm test "payments'))
      .toMatch(/unclosed quote/i);
  });

  it("adds guided commands without duplicating configuration", () => {
    expect(appendCommand("npm test", ["npm", "run", "check"]))
      .toBe("npm test\nnpm run check");
    expect(appendCommand("npm test", ["npm", "test"])).toBe("npm test");
  });
});
