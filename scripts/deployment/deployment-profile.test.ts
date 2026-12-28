import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  assertDeploymentProfile,
  assertRemotePath,
  loadDeploymentProfile,
} from "./deployment-profile.js";

describe("deployment profile safety", () => {
  it("loads the single version-controlled Odin production profile", async () => {
    await expect(loadDeploymentProfile("odin-production")).resolves.toMatchObject({
      ssh: { target: "ubuntu@hub.example.com" },
      domain: "faultline.example.com",
      database: { name: "faultline", role: "faultline" },
      paths: {
        applicationRoot: "/opt/faultline",
        configurationRoot: "/etc/faultline",
      },
    });
    await expect(loadDeploymentProfile("../other")).rejects.toThrow(/unsupported/i);
  });

  it("rejects unapproved targets, database identities, and owned roots", async () => {
    const profile = JSON.parse(await readFile(
      "deploy/ubuntu/odin-production.profile.json",
      "utf8",
    ));
    expect(() => assertDeploymentProfile({
      ...profile,
      ssh: { ...profile.ssh, target: "root@attacker.example" },
    })).toThrow(/SSH target is not approved/i);
    expect(() => assertDeploymentProfile({
      ...profile,
      database: { ...profile.database, name: "postgres;drop_database" },
    })).toThrow(/safe PostgreSQL identifier/i);
    expect(() => assertDeploymentProfile({
      ...profile,
      paths: { ...profile.paths, backupRoot: "/var/backups/other" },
    })).toThrow(/remote backupRoot is not approved/i);
  });

  it("rejects roots, homes, traversal, relative paths, and shell text", () => {
    for (const path of [
      "/",
      "/root",
      "/root/faultline",
      "/home/ubuntu/faultline",
      "/opt/faultline/../other",
      "opt/faultline",
      "/opt/faultline;touch",
    ]) {
      expect(() => assertRemotePath(path, "test path")).toThrow();
    }
  });
});
