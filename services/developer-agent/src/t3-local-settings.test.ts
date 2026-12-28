import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadT3LocalSettings,
} from "./t3-local-settings.js";

describe("local T3 settings", () => {
  it("uses installed Device defaults when no settings file exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-t3-settings-"));

    await expect(loadT3LocalSettings(root, {})).resolves.toEqual({
      endpoint: "http://127.0.0.1:3773",
      accessTokenFile: resolve(root, "t3-access-token"),
    });
  });

  it("loads token-free persistent settings and honors environment overrides", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-t3-settings-"));
    const token = resolve(root, "operator-token");
    await writeFile(resolve(root, "t3-settings.json"), JSON.stringify({
      schemaVersion: 1,
      serverUrl: "http://127.0.0.1:3773/",
      accessTokenFile: token,
      projectId: "project-from-file",
    }));

    await expect(loadT3LocalSettings(root, {
      T3_PROJECT_ID: "project-from-environment",
    })).resolves.toEqual({
      endpoint: "http://127.0.0.1:3773",
      accessTokenFile: token,
      projectId: "project-from-environment",
    });
  });

  it("rejects raw credentials, relative token paths, and symbolic links", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-t3-settings-"));
    const path = resolve(root, "t3-settings.json");
    await writeFile(path, JSON.stringify({
      schemaVersion: 1,
      accessToken: "must-not-be-stored",
    }));
    await expect(loadT3LocalSettings(root, {})).rejects.toThrow(/schema/i);

    await writeFile(path, JSON.stringify({
      schemaVersion: 1,
      accessTokenFile: "relative-token",
    }));
    await expect(loadT3LocalSettings(root, {})).rejects.toThrow(/absolute/i);

    const target = resolve(root, "settings-target.json");
    await writeFile(target, JSON.stringify({ schemaVersion: 1 }));
    const linkedRoot = await mkdtemp(join(tmpdir(), "faultline-t3-settings-link-"));
    await symlink(target, resolve(linkedRoot, "t3-settings.json"));
    await expect(loadT3LocalSettings(linkedRoot, {})).rejects.toThrow(/regular file/i);
  });
});
