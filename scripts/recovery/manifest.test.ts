import { describe, expect, it } from "vitest";
import {
  createRecoveryManifest,
  parseRecoveryManifest,
} from "./manifest.js";

describe("recovery manifest", () => {
  it("rejects extra fields, duplicate members, and traversal names", () => {
    const manifest = fixture();
    expect(() => parseRecoveryManifest({
      ...manifest,
      databaseUrl: "postgresql://secret@example.test/faultline",
    })).toThrow(/unexpected or missing fields/i);
    expect(() => parseRecoveryManifest({
      ...manifest,
      files: [manifest.files[0], manifest.files[0]],
    })).toThrow(/duplicate/i);
    expect(() => parseRecoveryManifest({
      ...manifest,
      files: [{
        ...manifest.files[0],
        name: "../database.dump",
      }],
    })).toThrow(/unsafe/i);
  });
});

function fixture() {
  return createRecoveryManifest({
    databaseName: "faultline",
    artifacts: {
      mode: "external-versioned-object-store",
      boundaryHash: "b".repeat(64),
    },
    files: [{
      name: "database.dump",
      kind: "postgresql-dump",
      sha256: "c".repeat(64),
      bytes: 12,
    }],
  });
}
