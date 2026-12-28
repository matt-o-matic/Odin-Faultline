import { ProtectedStorage, type ProtectedValue } from "@faultline/platform-crypto";

interface VaultRecord {
  schemaVersion: 1;
  setup?: {
    enrollmentTransactionId: string;
    protectedToken: ProtectedValue;
  };
}

export class InstallerSecretVault {
  private readonly storage: ProtectedStorage;
  private readonly registry = "installer-secrets.json";

  constructor(
    dataRoot: string,
    nativeBindingPath?: string,
    macosTrustedApplications?: readonly string[],
    platform?: NodeJS.Platform,
  ) {
    this.storage = new ProtectedStorage(dataRoot, nativeBindingPath, {
      macosTrustedApplications,
      platform,
    });
  }

  async saveSetupToken(enrollmentTransactionId: string, token: string): Promise<void> {
    const value = Buffer.from(token, "utf8");
    try {
      const protectedToken = await this.storage.protect(
        `setup-${enrollmentTransactionId}`,
        value,
        process.platform === "win32",
      );
      await this.storage.writeRegistry(this.registry, {
        schemaVersion: 1,
        setup: { enrollmentTransactionId, protectedToken },
      } satisfies VaultRecord);
    } finally {
      value.fill(0);
    }
  }

  async loadSetupToken(enrollmentTransactionId: string): Promise<string | undefined> {
    const record = await this.storage.readRegistry<VaultRecord>(this.registry, { schemaVersion: 1 });
    if (record.setup?.enrollmentTransactionId !== enrollmentTransactionId) return undefined;
    const value = await this.storage.reveal(record.setup.protectedToken);
    try {
      return value.toString("utf8");
    } finally {
      value.fill(0);
    }
  }

  async clear(): Promise<void> {
    const record = await this.storage.readRegistry<VaultRecord>(this.registry, { schemaVersion: 1 });
    if (record.setup) await this.storage.delete(record.setup.protectedToken);
    await this.storage.removeRegistry(this.registry);
  }
}
