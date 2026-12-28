import { describe, expect, it } from "vitest";
import {
  compareColumn,
  incidentColumnOrderSql,
  INCIDENT_SORTS,
  parseListSort,
  runColumnOrderSql,
  RUN_SORTS,
} from "./list-sort.js";

describe("list column sorting", () => {
  it("accepts known sorts and directions and falls back to newest", () => {
    expect(parseListSort({ sort: "agent", direction: "desc" }, INCIDENT_SORTS))
      .toEqual({ sort: "agent", direction: "desc" });
    expect(parseListSort({ sort: "station" }, RUN_SORTS)).toEqual({ sort: "station" });
    expect(parseListSort({ sort: "id; DROP TABLE", direction: "sideways" }, INCIDENT_SORTS))
      .toEqual({ sort: "newest" });
  });

  it("orders columns in the requested direction, latest-first by default, with an id tie-break", () => {
    expect(incidentColumnOrderSql("service", "desc")).toMatch(/ DESC NULLS LAST, incident\.id ASC$/);
    expect(incidentColumnOrderSql("title", undefined)).toMatch(/ ASC NULLS LAST, incident\.id ASC$/);
    expect(incidentColumnOrderSql("lastSeen", undefined)).toMatch(/ DESC NULLS LAST, incident\.id ASC$/);
    expect(incidentColumnOrderSql("cost", "asc")).toMatch(/ ASC NULLS LAST, incident\.id ASC$/);
    expect(incidentColumnOrderSql("priority", "asc")).toBeUndefined();
    expect(runColumnOrderSql("state", "asc")).toMatch(/ ASC NULLS LAST, job\.id ASC$/);
    expect(runColumnOrderSql("cost", undefined)).toMatch(/ DESC NULLS LAST, job\.id ASC$/);
    expect(runColumnOrderSql("newest", "asc")).toBeUndefined();
  });

  it("compares in-memory values case-insensitively with empty values last", () => {
    expect(["b", undefined, "A"].sort((left, right) => compareColumn(left, right, "asc")))
      .toEqual(["A", "b", undefined]);
    expect(["b", undefined, "A"].sort((left, right) => compareColumn(left, right, "desc")))
      .toEqual(["b", "A", undefined]);
  });
});
