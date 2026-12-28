import { describe, expect, it } from "vitest";
import {
  targetChildPath,
  targetPathEquals,
  targetPathIsSafeAbsolute,
  targetPathWithin,
} from "./target-path.js";

describe("target-platform checkout paths", () => {
  it("uses Windows semantics even when the broker runs elsewhere", () => {
    expect(targetPathEquals("windows", "D:\\Source", "d:/source/")).toBe(true);
    expect(targetChildPath("windows", "D:\\Source", "payments"))
      .toBe("D:\\Source\\payments");
  });

  it("uses case-sensitive POSIX semantics for Linux and macOS", () => {
    expect(targetPathEquals("linux", "/srv/source", "/srv/source/")).toBe(true);
    expect(targetPathEquals("macos", "/Users/Dev", "/Users/dev")).toBe(false);
    expect(targetChildPath("linux", "/srv/source", "payments"))
      .toBe("/srv/source/payments");
  });

  it("rejects relative roots and child-path injection", () => {
    expect(targetPathEquals("linux", "source", "source")).toBe(false);
    expect(() => targetChildPath("linux", "source", "payments"))
      .toThrow(/absolute path/i);
    expect(() => targetChildPath("windows", "D:\\Source", "..\\other"))
      .toThrow(/folder name/i);
  });

  it("checks remote-platform containment without using the broker OS", () => {
    expect(targetPathIsSafeAbsolute("windows", "D:\\Source")).toBe(true);
    expect(targetPathWithin(
      "windows",
      "D:\\Source",
      "d:/source/payments",
    )).toBe(true);
    expect(targetPathWithin(
      "windows",
      "D:\\Source",
      "D:\\Other\\payments",
    )).toBe(false);
    expect(targetPathWithin(
      "linux",
      "/srv/source",
      "/srv/source-other/payments",
    )).toBe(false);
  });
});
