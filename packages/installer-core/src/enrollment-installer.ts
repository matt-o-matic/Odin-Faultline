import { hostname } from "node:os";
import {
  AgentInventorySchema,
  CONTRACT_VERSION,
  deviceEnrollmentCancellationPayload,
  deviceEnrollmentFinalizationPayload,
  deviceEnrollmentProofPayload,
  deviceEnrollmentRenewalPayload,
  type DeviceRole,
  type EnrollmentStepName,
} from "@faultline/contracts";
import { SetupBrokerClient } from "@faultline/broker-client";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import { currentPlatform } from "./platform.js";
import { InstallerJournalStore, type InstallerJournal } from "./journal.js";
import { InstallerSecretVault } from "./secret-vault.js";
import { InstallerStepRunner, type InstallerStep } from "./step-runner.js";
import type { EnrollmentInstallInput, InstallerComponents } from "./types.js";

export class EnrollmentInstaller {
  private readonly runner: InstallerStepRunner;
  private client?: SetupBrokerClient;

  constructor(
    private readonly journalStore: InstallerJournalStore,
    private readonly vault: InstallerSecretVault,
    private readonly crypto: PlatformCryptoProvider,
    private readonly components: InstallerComponents,
    fetcher?: typeof fetch,
    private readonly endpointCrypto: (
      role: DeviceRole,
    ) => PlatformCryptoProvider | Promise<PlatformCryptoProvider> = () => crypto,
  ) {
    this.runner = new InstallerStepRunner(journalStore);
    this.fetcher = fetcher;
  }

  private readonly fetcher?: typeof fetch;

  async install(input: EnrollmentInstallInput): Promise<InstallerJournal> {
    await this.reserve(input);
    await this.installUserScope();
    await this.installMachineScope();
    await this.finalizeEnrollment();
    await this.activateUserScope();
    await this.activateMachineScope();
    return this.complete();
  }

  async installUserScope(): Promise<InstallerJournal> {
    const journal = await this.requiredJournal();
    await this.components.verifyPackage(journal);
    if (journal.deviceId) return journal;
    await this.authorizeSetupContinuation();
    const steps: InstallerStep[] = [
      this.packageStep(),
      this.managerScopeStep("user"),
    ];
    if (journal.authorizedRoles.includes("developer")) {
      steps.push(
        this.roleInstallStep("developer"),
        this.roleSupervisionStep("developer"),
        this.roleHealthStep("developer"),
      );
    }
    return this.runner.run(steps);
  }

  async installMachineScope(): Promise<InstallerJournal> {
    return this.installMachineScopeInternal(true);
  }

  async authorizeMachineScope(): Promise<InstallerJournal> {
    const journal = await this.requiredJournal();
    if (!journal.authorizedRoles.includes("intake")) return journal;
    await this.components.verifyPackage(journal);
    if (journal.deviceId) return journal;
    await this.authorizeSetupContinuation();
    const authorizedAt = new Date();
    return this.journalStore.update((state) => {
      if (!state.enrollmentTransactionId) {
        throw new Error("Enrollment transaction is unavailable.");
      }
      state.machineScopeAuthorization = {
        operationId: state.operationId,
        enrollmentTransactionId: state.enrollmentTransactionId,
        authorizedAt: authorizedAt.toISOString(),
        expiresAt: new Date(authorizedAt.getTime() + 5 * 60_000).toISOString(),
      };
    });
  }

  async installPreauthorizedMachineScope(): Promise<InstallerJournal> {
    return this.installMachineScopeInternal(false);
  }

  private async installMachineScopeInternal(
    authorizeWithSetupToken: boolean,
  ): Promise<InstallerJournal> {
    const journal = await this.requiredJournal();
    if (!journal.authorizedRoles.includes("intake")) return journal;
    await this.components.verifyPackage(journal);
    if (journal.deviceId) return journal;
    if (authorizeWithSetupToken) {
      await this.authorizeSetupContinuation();
    } else {
      await this.validateMachineScopeAuthorization();
    }
    const installed = await this.runner.run([
      this.packageStep(),
      this.managerScopeStep("machine"),
      this.roleInstallStep("intake"),
      this.roleSupervisionStep("intake"),
      this.roleHealthStep("intake"),
    ]);
    if (!authorizeWithSetupToken) {
      return this.journalStore.update((state) => {
        delete state.machineScopeAuthorization;
      });
    }
    return installed;
  }

  private async validateMachineScopeAuthorization(): Promise<void> {
    const journal = await this.requiredJournal();
    const authorization = journal.machineScopeAuthorization;
    if (!authorization
      || authorization.operationId !== journal.operationId
      || authorization.enrollmentTransactionId
        !== journal.enrollmentTransactionId
      || !Number.isFinite(Date.parse(authorization.expiresAt))
      || Date.parse(authorization.expiresAt) < Date.now()) {
      throw new Error(
        "Owning-user authorization for machine setup is missing or expired.",
      );
    }
  }

  async finalizeEnrollment(): Promise<InstallerJournal> {
    await this.components.verifyPackage(await this.requiredJournal());
    return this.runner.run([
      this.aggregateReportStep("manager_installed"),
      this.aggregateReportStep("supervision_configured"),
      this.aggregateReportStep("health_verified"),
      this.finalizationStep(),
    ]);
  }

  async activateUserScope(): Promise<InstallerJournal> {
    const journal = await this.requiredJournal();
    if (!journal.authorizedRoles.includes("developer")) return journal;
    await this.components.verifyPackage(journal);
    return this.runner.run([this.roleActivationStep("developer")]);
  }

  async activateMachineScope(): Promise<InstallerJournal> {
    const journal = await this.requiredJournal();
    if (!journal.authorizedRoles.includes("intake")) return journal;
    await this.components.verifyPackage(journal);
    return this.runner.run([this.roleActivationStep("intake")]);
  }

  async synchronizeUserState(): Promise<InstallerJournal> {
    const journal = await this.requiredJournal();
    if (!journal.deviceId
      || journal.authorizedRoles.some((role) =>
        journal.steps[`${role}_activated`]?.state !== "succeeded")) {
      throw new Error(
        "All authorized roles must be active before synchronizing owner state.",
      );
    }
    await this.components.verifyPackage(journal);
    await this.components.synchronizeUserState(journal);
    return this.requiredJournal();
  }

  async synchronizeMachineState(): Promise<InstallerJournal> {
    const journal = await this.requiredJournal();
    if (journal.phase !== "active"
      || !journal.deviceId
      || !journal.authorizedRoles.includes("developer")
      || !journal.authorizedRoles.includes("intake")
      || journal.authorizedRoles.some((role) =>
        journal.steps[`${role}_activated`]?.state !== "succeeded")) {
      throw new Error(
        "The active two-role Device is required before synchronizing machine state.",
      );
    }
    await this.components.verifyPackage(journal);
    await this.components.synchronizeMachineState(journal);
    return this.requiredJournal();
  }

  async complete(): Promise<InstallerJournal> {
    const result = await this.requiredJournal();
    if (!result.deviceId || result.authorizedRoles.some((role) =>
      result.steps[`${role}_activated`]?.state !== "succeeded")) {
      throw new Error("All authorized roles must be activated before enrollment completes.");
    }
    const active = await this.journalStore.update((state) => {
      state.phase = "active";
      state.deviceId = result.deviceId;
      state.endpointIds = result.endpointIds;
    });
    return active.existingDeviceId
      ? this.journalStore.completeAddRole()
      : active;
  }

  async reserve(input: EnrollmentInstallInput): Promise<InstallerJournal> {
    const brokerUrl = secureBrokerUrl(input.brokerUrl);
    let journal = await this.journalStore.load();
    if (journal?.phase === "active") {
      const installed = input.existingDeviceIdentity;
      if (!installed || journal.deviceId !== installed.deviceId) {
        throw new Error(
          "This Device is already enrolled; a Device-bound add-role key is required.",
        );
      }
      if (journal.installerVersion !== input.installerVersion) {
        throw new Error(
          `This Device is installed at ${journal.installerVersion}; update it before adding a role from ${input.installerVersion}.`,
        );
      }
      await this.components.verifyPackage(journal);
      journal = await this.journalStore.beginAddRole({
        phase: "new",
        brokerUrl,
        installerVersion: input.installerVersion,
        platform: installed.platform,
        hostname: installed.hostname,
        friendlyName: installed.friendlyName,
        installationOwnershipId: installed.installationOwnershipId,
        reducedAssuranceAcknowledged:
          installed.assuranceLevel === "reduced",
        authorizedRoles: [],
        existingDeviceId: installed.deviceId,
        endpoints: {},
        steps: {},
        endpointIds: [],
      }, installed.deviceId);
    } else if (!journal) {
      journal = await this.journalStore.create({
        phase: "new",
        brokerUrl,
        installerVersion: input.installerVersion,
        platform: currentPlatform(),
        hostname: hostname(),
        friendlyName: input.friendlyName?.trim() || hostname(),
        reducedAssuranceAcknowledged: input.reducedAssuranceAcknowledged,
        authorizedRoles: [],
        endpoints: {},
        steps: {},
        endpointIds: [],
      });
    } else if (journal.brokerUrl !== brokerUrl) {
      throw new Error("The active enrollment journal belongs to a different broker.");
    } else if (!journal.enrollmentTransactionId && journal.phase === "new") {
      journal = await this.journalStore.update((state) => {
        state.friendlyName = input.friendlyName?.trim() || state.hostname;
        state.reducedAssuranceAcknowledged =
          input.reducedAssuranceAcknowledged;
      });
    }
    this.replaceClient(brokerUrl);
    await this.runner.run([this.packageStep()]);
    journal = await this.requiredJournal();
    if (!journal.deviceId) {
      await this.establishSetup(journal, input.pairingKey, input.existingDeviceIdentity);
    }
    return this.requiredJournal();
  }

  async cancel(reason?: string): Promise<InstallerJournal> {
    await this.cancelMachineScope();
    return this.cancelUserScope(reason);
  }

  async cancelMachineScope(): Promise<InstallerJournal> {
    const journal = await this.requiredJournal();
    if (journal.deviceId) {
      throw new Error("Finalized enrollment cannot be cancelled as setup.");
    }
    if (!journal.authorizedRoles.includes("intake")) return journal;
    await this.components.verifyPackage(journal);
    const rolledBack = await this.runner.rollback([
      this.packageStep(),
      ...this.machineLocalSteps(journal),
    ]);
    await this.deleteStagedKeys(rolledBack, ["intake"], false);
    return this.journalStore.update((state) => {
      delete state.machineScopeAuthorization;
    });
  }

  async cancelUserScope(reason?: string): Promise<InstallerJournal> {
    const journal = await this.requiredJournal();
    if (journal.deviceId) {
      throw new Error("Finalized enrollment cannot be cancelled as setup.");
    }
    await this.components.verifyPackage(journal);
    this.replaceClient(journal.brokerUrl);
    if (!journal.enrollmentTransactionId || !journal.bindingKeyId) {
      throw new Error("Enrollment cancellation proof state is incomplete.");
    }
    const cancellation = await this.crypto.sign(
      journal.bindingKeyId,
      deviceEnrollmentCancellationPayload(
        journal.enrollmentTransactionId,
        reason,
      ),
    );
    await this.brokerClient().cancelWithBinding(
      journal.enrollmentTransactionId,
      {
        reason,
        bindingSignature: cancellation.signature,
      },
    );
    const rolledBack = await this.runner.rollback([
      this.packageStep(),
      ...this.userLocalSteps(journal),
      this.aggregateReportStep("manager_installed"),
      this.aggregateReportStep("supervision_configured"),
      this.aggregateReportStep("health_verified"),
      this.finalizationStep(),
      ...(journal.authorizedRoles.includes("developer")
        ? [this.roleActivationStep("developer")]
        : []),
    ]);
    await this.deleteStagedKeys(
      rolledBack,
      journal.authorizedRoles.filter((role) => role === "developer"),
      false,
    );
    await this.vault.clear();
    const cancelled = await this.journalStore.update((state) => {
      state.phase = "cancelled";
    });
    const result = cancelled.existingDeviceId
      ? await this.journalStore.restorePriorActive()
      : cancelled;
    await this.deleteStagedKeys(rolledBack, [], true);
    return result;
  }

  private async establishSetup(
    journal: InstallerJournal,
    pairingKey: string | undefined,
    existingIdentity: EnrollmentInstallInput["existingDeviceIdentity"],
  ): Promise<void> {
    if (!journal.bindingKeyId) {
      if (!pairingKey) throw new Error("A pairing key is required to begin enrollment.");
      const commitment = await this.crypto.bindingCommitment(pairingKey);
      if (existingIdentity) {
        if (commitment.commitment !== existingIdentity.machineCommitment) {
          throw new Error("Installed Device identity does not match this machine.");
        }
        journal = await this.journalStore.update((state) => {
          state.bindingKeyId = existingIdentity.keyId;
          state.bindingPublicJwk = existingIdentity.publicJwk;
          state.machineCommitment = existingIdentity.machineCommitment;
          state.machineCommitmentProof = commitment.challengeProof;
          state.assuranceLevel = existingIdentity.assuranceLevel;
          state.assuranceProvider = existingIdentity.assuranceProvider;
          state.assuranceEvidence = existingIdentity.assuranceEvidence;
        });
      } else {
        const capability = await this.crypto.probe();
        if (capability.assuranceLevel === "reduced" && !journal.reducedAssuranceAcknowledged) {
          throw new Error("Reduced-assurance device identity requires explicit acknowledgment.");
        }
        const binding = await this.crypto.createKey("device", "Faultline Device binding");
        journal = await this.journalStore.update((state) => {
          state.bindingKeyId = binding.keyId;
          state.bindingPublicJwk = binding.publicJwk;
          state.machineCommitment = commitment.commitment;
          state.machineCommitmentProof = commitment.challengeProof;
          state.assuranceLevel = binding.assuranceLevel;
          state.assuranceProvider = binding.assuranceEvidence.provider;
          state.assuranceEvidence = binding.assuranceEvidence;
        });
      }
    }
    if (!journal.enrollmentTransactionId) {
      if (!pairingKey) throw new Error("A pairing key is required to reserve enrollment.");
      const reservation = await this.brokerClient().begin({
        pairingKey,
        existingDeviceId: journal.existingDeviceId,
        bindingKey: {
          algorithm: "ES256",
          publicJwk: journal.bindingPublicJwk!,
        },
        platform: journal.platform,
        hostname: journal.hostname,
        friendlyName: journal.friendlyName,
        machineCommitment: journal.machineCommitment!,
        machineCommitmentProof: journal.machineCommitmentProof,
        assuranceLevel: journal.assuranceLevel!,
        assuranceEvidence: journal.assuranceEvidence!,
        reducedAssuranceAcknowledged: journal.reducedAssuranceAcknowledged,
        installerVersion: journal.installerVersion,
        idempotencyKey: journal.operationId,
      });
      if (reservation.existingDeviceId !== journal.existingDeviceId) {
        throw new Error(
          "Pairing authorization does not match the installed Device.",
        );
      }
      journal = await this.journalStore.update((state) => {
        state.phase = "reserved";
        state.enrollmentTransactionId = reservation.enrollmentTransactionId;
        state.authorizedRoles = reservation.requestedRoles;
        state.existingDeviceId = reservation.existingDeviceId;
        state.proofNonce = reservation.proofNonce;
        state.proofNonceExpiresAt = reservation.proofNonceExpiresAt;
        state.leaseExpiresAt = reservation.leaseExpiresAt;
      });
    }
    const enrollmentTransactionId = journal.enrollmentTransactionId;
    if (!enrollmentTransactionId) throw new Error("Enrollment reservation state is incomplete.");
    const storedToken = await this.vault.loadSetupToken(enrollmentTransactionId);
    if (storedToken) {
      this.brokerClient().restoreSetupToken(storedToken);
      return;
    }
    if (!journal.proofNonce || !journal.bindingKeyId) {
      throw new Error("Enrollment proof state is incomplete; an administrator must release the reservation.");
    }
    const proof = await this.crypto.sign(
      journal.bindingKeyId,
      deviceEnrollmentProofPayload(enrollmentTransactionId, journal.proofNonce),
    );
    const setup = await this.brokerClient().prove(enrollmentTransactionId, {
      nonce: journal.proofNonce,
      signature: proof.signature,
    });
    await this.vault.saveSetupToken(enrollmentTransactionId, setup.setupToken);
    await this.journalStore.update((state) => {
      state.phase = "installing";
      state.setupTokenExpiresAt = setup.setupTokenExpiresAt;
      state.leaseExpiresAt = setup.leaseExpiresAt;
      state.finalizeNonce = setup.finalizeNonce;
      state.finalizeNonceExpiresAt = setup.finalizeNonceExpiresAt;
      state.proofNonce = undefined;
      state.proofNonceExpiresAt = undefined;
    });
  }

  private packageStep(): InstallerStep {
    return this.localStep(
      "package_verified",
      (state) => this.components.packageVerified(state),
      (state) => this.components.verifyPackage(state),
    );
  }

  private userLocalSteps(journal: InstallerJournal): InstallerStep[] {
    const steps: InstallerStep[] = [this.managerScopeStep("user")];
    if (journal.authorizedRoles.includes("developer")) {
      steps.push(
        this.roleInstallStep("developer"),
        this.roleSupervisionStep("developer"),
        this.roleHealthStep("developer"),
      );
    }
    return steps;
  }

  private machineLocalSteps(journal: InstallerJournal): InstallerStep[] {
    const steps: InstallerStep[] = [];
    if (journal.authorizedRoles.includes("intake")) {
      steps.push(
        this.managerScopeStep("machine"),
        this.roleInstallStep("intake"),
        this.roleSupervisionStep("intake"),
        this.roleHealthStep("intake"),
      );
    }
    return steps;
  }

  private managerScopeStep(scope: "user" | "machine"): InstallerStep {
    return this.localStep(
      `manager_${scope}_installed`,
      (state) => this.components.managerScopeInstalled(scope, state),
      (state) => this.components.installManagerScope(scope, state),
      "manager_installed",
      (state) => this.components.removeManagerScope(scope, state),
    );
  }

  private roleInstallStep(role: DeviceRole): InstallerStep {
    const step = role === "developer" ? "developer_installed" : "intake_installed";
    return this.localStep(
      step,
      (journal) => this.components.roleInstalled(role, journal),
      async (journal) => {
        await this.components.installRole(role, journal);
        const provider = await this.endpointCrypto(role);
        const key = await provider.createKey(role, `Faultline ${role} endpoint`);
        await this.journalStore.update((state) => {
          state.endpoints[role] = {
            keyId: key.keyId,
            publicJwk: key.publicJwk,
            assuranceLevel: key.assuranceLevel,
            assuranceEvidence: key.assuranceEvidence,
            keyCreatedAt: key.createdAt,
            capabilities: [],
            installedVersion: state.installerVersion,
          };
        });
        await this.reportStep(step);
      },
    );
  }

  private roleSupervisionStep(role: DeviceRole): InstallerStep {
    return this.localStep(
      `${role}_supervision_configured`,
      (journal) => this.components.roleSupervisionConfigured(role, journal),
      (journal) => this.components.configureRoleSupervision(role, journal),
      "supervision_configured",
      (journal) => this.components.removeRoleSupervision(role, journal),
    );
  }

  private roleHealthStep(role: DeviceRole): InstallerStep {
    return this.localStep(
      `${role}_health_verified`,
      async (journal) => journal.endpoints[role]?.healthy === true,
      async (journal) => {
        await this.components.startSetupRole(role, journal);
        const result = await this.components.roleHealth(role, journal);
        if (!result.healthy) throw new Error(`${role} endpoint failed its setup health check.`);
        await this.journalStore.update((state) => {
          const endpoint = state.endpoints[role];
          if (!endpoint) throw new Error(`${role} endpoint key state is unavailable.`);
          endpoint.capabilities = result.capabilities;
          endpoint.installedVersion = result.installedVersion;
          endpoint.owningUserLabel = result.owningUserLabel;
          endpoint.healthy = true;
        });
      },
      "health_verified",
      async () => undefined,
    );
  }

  private aggregateReportStep(step: EnrollmentStepName): InstallerStep {
    return {
      id: `broker_${step}`,
      check: async (journal) =>
        journal.steps[`broker_${step}`]?.state === "succeeded",
      apply: async (journal) => {
        if (!await this.aggregateStepReady(step, journal)) {
          throw new Error(`Local enrollment work is not ready to report ${step}.`);
        }
        await this.reportStep(step);
        if (step === "health_verified") {
          await this.journalStore.update((state) => {
            state.phase = "verifying";
          });
        }
      },
      rollback: async () => undefined,
    };
  }

  private async aggregateStepReady(
    step: EnrollmentStepName,
    journal: InstallerJournal,
  ): Promise<boolean> {
    if (step === "manager_installed") {
      return [
        "manager_user_installed",
        ...(journal.authorizedRoles.includes("intake")
          ? ["manager_machine_installed"]
          : []),
      ].every((name) => journal.steps[name]?.state === "succeeded");
    }
    if (step === "supervision_configured") {
      return journal.authorizedRoles.every((role) =>
        journal.steps[`${role}_supervision_configured`]?.state
          === "succeeded");
    }
    if (step === "health_verified") {
      return journal.authorizedRoles.every((role) =>
        journal.steps[`${role}_health_verified`]?.state === "succeeded"
        && journal.endpoints[role]?.healthy === true);
    }
    return journal.steps[step]?.state === "succeeded";
  }

  private finalizationStep(): InstallerStep {
    return {
      id: "broker_finalized",
      check: async (journal) => Boolean(journal.deviceId),
      apply: async () => {
        await this.ensureLease();
        const journal = await this.requiredJournal();
        if (!journal.bindingKeyId || !journal.finalizeNonce || !journal.enrollmentTransactionId) {
          throw new Error("Enrollment finalization state is incomplete.");
        }
        const signature = await this.crypto.sign(
          journal.bindingKeyId,
          deviceEnrollmentFinalizationPayload(journal.enrollmentTransactionId, journal.finalizeNonce),
        );
        const result = await this.brokerClient().finalize(journal.enrollmentTransactionId, {
          endpointKeys: Object.fromEntries(journal.authorizedRoles.map((role) => [role, {
            algorithm: "ES256",
            publicJwk: {
              ...journal.endpoints[role]!.publicJwk,
              kid: journal.endpoints[role]!.keyId,
            },
          }])),
          endpointHealth: Object.fromEntries(journal.authorizedRoles.map((role) => [role, {
            healthy: true,
            installedVersion: journal.endpoints[role]!.installedVersion,
            owningUserLabel: journal.endpoints[role]!.owningUserLabel,
            capabilities: journal.endpoints[role]!.capabilities,
            supportedContractVersions: [CONTRACT_VERSION],
          }])),
          bindingNonce: journal.finalizeNonce,
          bindingSignature: signature.signature,
        });
        await this.vault.clear();
        await this.journalStore.update((state) => {
          state.phase = "activating";
          state.deviceId = result.device.deviceId;
          state.endpointIds = result.endpoints.map((endpoint) => endpoint.endpointId);
          for (const endpoint of result.endpoints) {
            const role = endpoint.role;
            const local = state.endpoints[role];
            if (!local) throw new Error(`Broker finalized unexpected ${role} endpoint.`);
            local.agent = AgentInventorySchema.parse({
              id: endpoint.endpointId,
              deviceId: endpoint.deviceId,
              organizationId: endpoint.organizationId,
              type: role === "intake" ? "monitor" : "developer",
              role,
              displayName: `${result.device.friendlyName} ${role === "intake" ? "Intake" : "Developer"}`,
              platform: result.device.platform,
              capabilities: endpoint.capabilities,
              supportedContractVersions: [CONTRACT_VERSION],
              negotiatedContractVersion: CONTRACT_VERSION,
              status: "active",
              lifecycleState: endpoint.lifecycleState,
              healthState: endpoint.healthState,
              readinessState: endpoint.readinessState,
              owningUserLabel: endpoint.owningUserLabel,
              installedVersion: endpoint.installedVersion,
              enrolledAt: result.device.enrolledAt,
              lastHeartbeatAt: endpoint.lastSeenAt,
            });
          }
          state.finalizeNonce = undefined;
          state.finalizeNonceExpiresAt = undefined;
          state.setupTokenExpiresAt = undefined;
        });
      },
      rollback: async () => undefined,
    };
  }

  private roleActivationStep(role: DeviceRole): InstallerStep {
    return {
      id: `${role}_activated`,
      check: async (journal) =>
        journal.steps[`${role}_activated`]?.state === "succeeded",
      apply: async (journal) => {
        if (!journal.deviceId || !journal.endpoints[role]?.agent) {
          throw new Error("Broker endpoint activation metadata is incomplete.");
        }
        await this.components.activateRole(role, journal);
      },
      rollback: async () => undefined,
    };
  }

  private localStep(
    id: string,
    check: InstallerStep["check"],
    apply: InstallerStep["apply"],
    rollbackStep: EnrollmentStepName | "package_verified" =
      id as EnrollmentStepName | "package_verified",
    rollback?: InstallerStep["rollback"],
  ): InstallerStep {
    return {
      id,
      check,
      apply,
      rollback: rollback
        ?? ((journal) => this.components.rollbackStep(rollbackStep, journal)),
    };
  }

  private async reportStep(step: EnrollmentStepName): Promise<void> {
    const journal = await this.requiredJournal();
    this.replaceClient(journal.brokerUrl);
    if (!journal.enrollmentTransactionId) throw new Error("No enrollment transaction is active.");
    const token = await this.vault.loadSetupToken(journal.enrollmentTransactionId);
    if (!token) throw new Error("The protected setup credential is unavailable.");
    this.brokerClient().restoreSetupToken(token);
    const result = await this.brokerClient().updateStep(
      journal.enrollmentTransactionId,
      step,
      { state: "succeeded" },
    );
    await this.journalStore.update((state) => {
      state.leaseExpiresAt = result.leaseExpiresAt;
    });
  }

  private async authorizeSetupContinuation(): Promise<void> {
    const journal = await this.requiredJournal();
    if (journal.deviceId
      || journal.steps.broker_manager_installed?.state === "succeeded") {
      return;
    }
    this.replaceClient(journal.brokerUrl);
    if (!journal.enrollmentTransactionId) {
      throw new Error("No enrollment transaction is active.");
    }
    const token = await this.vault.loadSetupToken(journal.enrollmentTransactionId);
    if (!token) throw new Error("The protected setup credential is unavailable.");
    this.brokerClient().restoreSetupToken(token);
    await this.brokerClient().updateStep(
      journal.enrollmentTransactionId,
      "manager_installed",
      { state: "pending" },
    );
  }

  private async ensureLease(): Promise<void> {
    const journal = await this.requiredJournal();
    this.replaceClient(journal.brokerUrl);
    if (!journal.enrollmentTransactionId) throw new Error("No enrollment transaction is active.");
    const token = await this.vault.loadSetupToken(journal.enrollmentTransactionId);
    if (!token) throw new Error("The protected setup credential is unavailable.");
    this.brokerClient().restoreSetupToken(token);
    const renewBefore = Date.now() + 5 * 60_000;
    if (new Date(journal.leaseExpiresAt ?? 0).getTime() > renewBefore
      && new Date(journal.finalizeNonceExpiresAt ?? 0).getTime() > renewBefore) return;
    if (!journal.bindingKeyId || !journal.finalizeNonce) throw new Error("Enrollment renewal proof state is incomplete.");
    const proof = await this.crypto.sign(
      journal.bindingKeyId,
      deviceEnrollmentRenewalPayload(journal.enrollmentTransactionId, journal.finalizeNonce),
    );
    const renewed = await this.brokerClient().renew(journal.enrollmentTransactionId, {
      nonce: journal.finalizeNonce,
      signature: proof.signature,
    });
    await this.vault.saveSetupToken(journal.enrollmentTransactionId, renewed.setupToken);
    await this.journalStore.update((state) => {
      state.setupTokenExpiresAt = renewed.setupTokenExpiresAt;
      state.leaseExpiresAt = renewed.leaseExpiresAt;
      state.finalizeNonce = renewed.finalizeNonce;
      state.finalizeNonceExpiresAt = renewed.finalizeNonceExpiresAt;
    });
  }

  private async deleteStagedKeys(
    journal: InstallerJournal,
    roles: DeviceRole[],
    includeBinding: boolean,
  ): Promise<void> {
    for (const role of roles) {
      const endpoint = journal.endpoints[role];
      if (endpoint) {
        const provider = await this.endpointCrypto(role);
        await provider.deleteKey(endpoint.keyId).catch(() => undefined);
      }
    }
    if (includeBinding && journal.bindingKeyId && !journal.existingDeviceId) {
      await this.crypto.deleteKey(journal.bindingKeyId).catch(() => undefined);
    }
  }

  private replaceClient(baseUrl: string): void {
    this.client = new SetupBrokerClient({ baseUrl, fetch: this.fetcher });
  }

  private brokerClient(): SetupBrokerClient {
    if (!this.client) throw new Error("Installer broker client is not initialized.");
    return this.client;
  }

  private async requiredJournal(): Promise<InstallerJournal> {
    const journal = await this.journalStore.load();
    if (!journal) throw new Error("Installer journal does not exist.");
    return journal;
  }
}

function secureBrokerUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("Faultline enrollment requires HTTPS outside localhost.");
  }
  return url.toString();
}
