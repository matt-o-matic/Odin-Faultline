import {
  describe,
  expect,
  it,
} from "vitest";
import {
  CliUsageError,
  parseCommand,
} from "./command.js";

describe("parseCommand", () => {
  it("normalizes legacy monitor role and log arguments to Intake", () => {
    expect(parseCommand(["logs", "--component", "monitor", "--json"]))
      .toEqual({ name: "logs", component: "intake", json: true });
    expect(parseCommand(["repair", "--installer", "/tmp/faultline.pkg", "--role", "monitor"]))
      .toMatchObject({ name: "repair", role: "intake" });
    expect(parseCommand(["remove", "--role", "monitor"]))
      .toMatchObject({ role: "intake", confirmed: false, removeWorktrees: false });
  });

  it("keeps removal defaults safe and explicit", () => {
    expect(parseCommand(["remove", "--yes"])).toEqual({
      name: "remove",
      json: false,
      removeWorktrees: false,
      removeMetadata: true,
      allowOffline: false,
      confirmed: true,
    });
  });

  it("requires a signed installer for repair and enrollment", () => {
    expect(() => parseCommand(["repair"])).toThrow(CliUsageError);
    expect(() => parseCommand(["enroll"])).toThrow(CliUsageError);
    expect(parseCommand([
      "repair",
      "--installer",
      "/tmp/faultline.run",
      "--role",
      "intake",
    ])).toMatchObject({
      name: "repair",
      installer: "/tmp/faultline.run",
      role: "intake",
    });
  });

  it("never accepts a pairing key through arguments", () => {
    expect(() => parseCommand([
      "enroll",
      "--installer",
      "/tmp/faultline.run",
      "--pairing-key",
      "flk_not-allowed",
    ])).toThrow(/unexpected argument/i);
  });

  it("rejects interactive enrollment in JSON mode", () => {
    expect(() => parseCommand([
      "enroll",
      "--installer",
      "/tmp/faultline.run",
      "--json",
    ])).toThrow(/interactive/i);
  });

  it("strictly parses the fixed privileged enrollment continuation", () => {
    expect(parseCommand([
      "machine-enrollment",
      "--action",
      "complete",
      "--payload-root",
      "/tmp/faultline",
      "--owner-user-id",
      "1001",
    ])).toEqual({
      name: "machine-enrollment",
      json: false,
      action: "complete",
      payloadRoot: "/tmp/faultline",
      ownerUserId: 1001,
    });
    expect(() => parseCommand([
      "machine-enrollment",
      "--action",
      "shell",
      "--payload-root",
      "/tmp/faultline",
      "--owner-user-id",
      "1001",
    ])).toThrow(/complete, cancel, or synchronize/i);
    expect(parseCommand([
      "machine-enrollment",
      "--action",
      "synchronize",
      "--payload-root",
      "/tmp/faultline",
      "--owner-user-id",
      "1001",
    ])).toMatchObject({ action: "synchronize" });
  });
});
