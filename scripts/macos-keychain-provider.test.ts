import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("macOS Keychain provider", () => {
  it("does not request ACL authorization during routine secret updates", async () => {
    const source = await readFile(new URL(
      "../packages/platform-crypto-native/src/macos-provider.mm",
      import.meta.url,
    ), "utf8");
    const store = source.slice(
      source.indexOf("void StoreProtectedSecret("),
      source.indexOf("std::string ReadProtectedSecret("),
    );

    const update = store.slice(0, store.indexOf("SecItemUpdate(query.get(), update.get())"));
    expect(update).not.toContain("kSecAttrAccess");
  });

  it("fails protected-secret operations instead of requesting authentication UI", async () => {
    const source = await readFile(new URL(
      "../packages/platform-crypto-native/src/macos-provider.mm",
      import.meta.url,
    ), "utf8");
    const query = source.slice(
      source.indexOf("CfRef<CFMutableDictionaryRef> SecretQuery("),
      source.indexOf("CfRef<SecAccessRef> SecretAccess("),
    );

    expect(query).toContain("kSecUseAuthenticationUIFail");
    expect(query).toContain("DisableKeychainUserInteraction()");
    const configure = source.slice(source.indexOf("void Configure("), source.indexOf("ProbeResult Probe("));
    expect(configure).toContain("DisableKeychainUserInteraction();");
  });

  it("allows hardware crypto while retaining non-interactive software-key access", async () => {
    const source = await readFile(new URL(
      "../packages/agent-runtime/src/index.ts",
      import.meta.url,
    ), "utf8");
    const initialization = source.slice(
      source.indexOf("if (this.identity.version === 4 && !this.platformCrypto)"),
      source.indexOf("return this.identity.agent;"),
    );

    expect(initialization).not.toContain("forceSoftware: macos");
    expect(initialization).toContain(
      'machineScope: macos && this.options.agentType === "monitor"',
    );
    expect(initialization).toContain(
      "macosTrustedApplications: macos ? [resolve(process.execPath)] : undefined",
    );
  });
});
