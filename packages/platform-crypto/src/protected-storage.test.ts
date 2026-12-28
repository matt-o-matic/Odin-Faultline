import { describe, expect, it, vi } from "vitest";
import {
  ProtectedStorage,
  type MacosProtectedSecretBinding,
} from "./protected-storage.js";

describe("ProtectedStorage macOS scope routing", () => {
  it("uses the System Keychain only with exact trusted applications", async () => {
    const binding = fakeBinding();
    const storage = new ProtectedStorage(".", undefined, {
      platform: "darwin",
      macosBinding: binding,
      macosTrustedApplications: [
        "/Applications/Faultline.app/Contents/MacOS/Faultline",
        "/Library/Application Support/Faultline/releases/1.2.3/runtime/machine/node",
      ],
    });

    const protectedValue = await storage.protect(
      "pkey_intake",
      Buffer.from("private-key"),
      true,
    );

    expect(protectedValue).toEqual({
      kind: "macos-keychain",
      service: "Faultline device identity",
      account: "pkey_intake",
      machineScope: true,
    });
    expect(binding.storeProtectedSecret).toHaveBeenCalledWith(
      "Faultline device identity",
      "pkey_intake",
      Buffer.from("private-key").toString("base64"),
      true,
      [
        "/Applications/Faultline.app/Contents/MacOS/Faultline",
        "/Library/Application Support/Faultline/releases/1.2.3/runtime/machine/node",
      ],
    );

    await storage.reveal(protectedValue);
    await storage.delete(protectedValue);
    expect(binding.readProtectedSecret).toHaveBeenCalledWith(
      "Faultline device identity",
      "pkey_intake",
      true,
    );
    expect(binding.deleteProtectedSecret).toHaveBeenCalledWith(
      "Faultline device identity",
      "pkey_intake",
      true,
    );
  });

  it("allows exact signed applications to use owning-user secrets", async () => {
    const binding = fakeBinding();
    const storage = new ProtectedStorage(".", undefined, {
      platform: "darwin",
      macosBinding: binding,
      macosTrustedApplications: [
        "/Applications/Faultline.app/Contents/MacOS/Faultline",
        "/Users/test/Library/Application Support/Faultline/runtime/node",
      ],
    });

    const protectedValue = await storage.protect(
      "pkey_developer",
      Buffer.from("private-key"),
      false,
    );

    expect(protectedValue).toMatchObject({
      kind: "macos-keychain",
      machineScope: false,
    });
    expect(binding.storeProtectedSecret).toHaveBeenCalledWith(
      "Faultline device identity",
      "pkey_developer",
      expect.any(String),
      false,
      [
        "/Applications/Faultline.app/Contents/MacOS/Faultline",
        "/Users/test/Library/Application Support/Faultline/runtime/node",
      ],
    );
  });

  it("refuses machine scope without an application allowlist", async () => {
    const binding = fakeBinding();
    const storage = new ProtectedStorage(".", undefined, {
      platform: "darwin",
      macosBinding: binding,
    });

    await expect(storage.protect(
      "pkey_intake",
      Buffer.from("private-key"),
      true,
    )).rejects.toThrow(/exact trusted applications/i);
    expect(binding.storeProtectedSecret).not.toHaveBeenCalled();
  });
});

function fakeBinding(): MacosProtectedSecretBinding {
  return {
    storeProtectedSecret: vi.fn(),
    readProtectedSecret: vi.fn().mockReturnValue(
      Buffer.from("private-key").toString("base64"),
    ),
    deleteProtectedSecret: vi.fn(),
  };
}
