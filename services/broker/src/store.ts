import { OdinIngestionStore } from "./store-odin-ingestion.js";
import type { StateBackend } from "./state-backend.js";
import { ConfigurationStore } from "./store-configuration.js";
import { ConversationStore } from "./store-conversations.js";
import { PrBabysittingStore } from "./store-pr-babysitting.js";
import { FollowUpRecoveryStore } from "./store-follow-up-recovery.js";
import { ControlStore } from "./store-control.js";
import { StoreContext, type StoreOptions } from "./store-context.js";
import { DeviceStore } from "./store-device.js";
import { DeviceHardwareUpgradeStore } from "./store-device-hardware-upgrade.js";
import { DeviceReleaseStore } from "./store-device-releases.js";
import { DeviceViewStore } from "./store-device-view.js";
import { RetentionStore } from "./store-retention.js";
import { WorkStore } from "./store-work.js";
import { SessionStore } from "./store-sessions.js";
import { IdentityStore } from "./store-identity.js";
import { CommandQueryStore } from "./store-command-query.js";
import { DeveloperDispatchStore } from "./store-developer-dispatch.js";
import { WorkQueryStore } from "./store-work-query.js";
import { TriageStore } from "./store-triage.js";
import { TenantPolicyStore } from "./store-tenant-policies.js";
import { ObservedStateStore } from "./store-observed-state.js";
import { SessionCleanupStore } from "./store-session-cleanup.js";
import { RunLifecycleStore } from "./store-run-lifecycle.js";
import { IncidentLifecycleStore } from "./store-incident-lifecycle.js";
import { IncidentCorrectionsStore } from "./store-incident-corrections.js";
import { ApprovalStore } from "./store-approvals.js";
import { HistoryResetStore } from "./store-history-reset.js";
import { T3SyncStore } from "./store-t3-sync.js";
import { EmailIntakeStore } from "./store-email-intake.js";
import { AzureDevOpsStore } from "./store-azure-devops.js";
import { InvestigationLaunchStore } from "./store-investigation-launch.js";
import { JevRecommendationStore } from "./jev-recommendation.js";
import { T3UsageBackfillStore } from "./t3-usage-backfill.js";
import { T3FollowUpBackfillStore } from "./t3-follow-up-backfill.js";
import { ReportsStore } from "./store-reports.js";

export type {
  BrokerMetricsSnapshot,
  BrokerQuotaSnapshot,
  IncidentListOptions,
  JobListOptions,
  MutationReceiptSummary,
} from "./store-data.js";

export class BrokerStore {
  readonly reports: ReportsStore["reports"];
  readonly rerunJevAssessment: JevRecommendationStore["rerun"];
  readonly recordJevFeedback: JevRecommendationStore["feedback"];
  readonly processNextJevAssessment: JevRecommendationStore["processNext"];
  readonly backfillRecentMergedJevAssessments: JevRecommendationStore["backfillRecentMerged"];
  readonly backfillT3Usage: T3UsageBackfillStore["backfill"];
  readonly backfillT3FollowUps: T3FollowUpBackfillStore["backfill"];
  readonly setPrBabysitting: PrBabysittingStore["setPrBabysitting"];
  readonly claimPrBabysittingTask: PrBabysittingStore["claimPrBabysittingTask"];
  readonly reportPrBabysitting: PrBabysittingStore["reportPrBabysitting"];
  readonly recordPrReviewComparison: PrBabysittingStore["recordPrReviewComparison"];
  readonly odin: OdinIngestionStore;
  readonly backend: StateBackend;
  readonly initialize: StoreContext["initialize"];
  readonly onCommandAvailable: StoreContext["onCommandAvailable"];
  readonly onDeveloperWorkAvailable: StoreContext["onDeveloperWorkAvailable"];
  readonly reserveMutation: ControlStore["reserveMutation"];
  readonly completeMutation: ControlStore["completeMutation"];
  readonly listMutationReceipts: ControlStore["listMutationReceipts"];
  readonly releaseAmbiguousMutation: ControlStore["releaseAmbiguousMutation"];
  readonly createEnrollmentToken: ControlStore["createEnrollmentToken"];
  readonly enrollAgent: ControlStore["enrollAgent"];
  readonly listAgents: ControlStore["listAgents"];
  readonly quotaSnapshot: ControlStore["quotaSnapshot"];
  readonly metricsSnapshot: ControlStore["metricsSnapshot"];
  readonly updateObservedState: ObservedStateStore["updateObservedState"];
  readonly listObservedStates: ObservedStateStore["listObservedStates"];
  readonly openAgentSession: SessionStore["openAgentSession"];
  readonly heartbeatAgentSession: SessionStore["heartbeatAgentSession"];
  readonly isAgentSessionActive: SessionStore["isAgentSessionActive"];
  readonly closeAgentSession: SessionStore["closeAgentSession"];
  readonly expireStaleAgentSessions: SessionStore["expireStaleAgentSessions"];
  readonly closeBrokerAgentSessions: SessionStore["closeBrokerAgentSessions"];
  readonly listAgentSessions: SessionStore["listAgentSessions"];
  readonly beginOidcAuthorization: IdentityStore["beginOidcAuthorization"];
  readonly consumeOidcAuthorization: IdentityStore["consumeOidcAuthorization"];
  readonly establishTenantMembership: IdentityStore["establishTenantMembership"];
  readonly createPortalSession: IdentityStore["createPortalSession"];
  readonly authenticatePortalSession: IdentityStore["authenticatePortalSession"];
  readonly findRefreshablePortalSession: IdentityStore["findRefreshablePortalSession"];
  readonly renewPortalSession: IdentityStore["renewPortalSession"];
  readonly rotatePortalSession: IdentityStore["rotatePortalSession"];
  readonly revokePortalSession: IdentityStore["revokePortalSession"];
  readonly disableTenantMembership: IdentityStore["disableTenantMembership"];
  readonly setTenantMembershipRoles: IdentityStore["setTenantMembershipRoles"];
  readonly restoreTenantMembershipProviderRoles: IdentityStore["restoreTenantMembershipProviderRoles"];
  readonly enableTenantMembership: IdentityStore["enableTenantMembership"];
  readonly listTenantMemberships: IdentityStore["listTenantMemberships"];
  readonly listPortalSessions: IdentityStore["listPortalSessions"];
  readonly setAgentStatus: ControlStore["setAgentStatus"];
  readonly mintAgentAccessToken: ControlStore["mintAgentAccessToken"];
  readonly rotateAgentDeviceKey: ControlStore["rotateAgentDeviceKey"];
  readonly authenticateAgent: ControlStore["authenticateAgent"];
  readonly createCommand: ControlStore["createCommand"];
  readonly createCommands: ControlStore["createCommands"];
  readonly listCommands: CommandQueryStore["listCommands"];
  readonly getCommand: CommandQueryStore["getCommand"];
  readonly listCommandAttempts: CommandQueryStore["listCommandAttempts"];
  readonly listCommandHistory: CommandQueryStore["listCommandHistory"];
  readonly listAudits: ControlStore["listAudits"];
  readonly listAuditPage: ControlStore["listAuditPage"];
  readonly recordAudit: ControlStore["recordAudit"];
  readonly registerMobileDevice: ControlStore["registerMobileDevice"];
  readonly listMobileDevices: ControlStore["listMobileDevices"];
  readonly disableMobileTokens: ControlStore["disableMobileTokens"];
  readonly removeMobileDevice: ControlStore["removeMobileDevice"];
  readonly leaseNextCommand: ControlStore["leaseNextCommand"];
  readonly updateCommand: ControlStore["updateCommand"];
  readonly renewCommandLeases: ControlStore["renewCommandLeases"];
  readonly createApproval: ApprovalStore["createApproval"];
  readonly getApproval: ApprovalStore["getApproval"];
  readonly getApprovalDetail: ApprovalStore["getApprovalDetail"];
  readonly listApprovals: ApprovalStore["listApprovals"];
  readonly decideApproval: ApprovalStore["decideApproval"];
  readonly reconcileApprovedParkedApprovals: ApprovalStore["reconcileApprovedParkedApprovals"];
  readonly consumeApproval: ApprovalStore["consumeApproval"];
  readonly listDevices: DeviceStore["listDevices"];
  readonly getDevice: DeviceStore["getDevice"];
  readonly upgradeDeviceHardware: DeviceHardwareUpgradeStore["upgradeDeviceHardware"];
  readonly deviceHardwareUpgradeStatus: DeviceHardwareUpgradeStore["deviceHardwareUpgradeStatus"];
  readonly renameDevice: DeviceStore["renameDevice"];
  readonly createPairingKey: DeviceStore["createPairingKey"];
  readonly listPairingKeys: DeviceStore["listPairingKeys"];
  readonly revealPairingKey: DeviceStore["revealPairingKey"];
  readonly revokePairingKey: DeviceStore["revokePairingKey"];
  readonly beginEnrollment: DeviceStore["beginEnrollment"];
  readonly proveEnrollment: DeviceStore["proveEnrollment"];
  readonly renewEnrollment: DeviceStore["renewEnrollment"];
  readonly cancelEnrollment: DeviceStore["cancelEnrollment"];
  readonly cancelEnrollmentWithBinding: DeviceStore["cancelEnrollmentWithBinding"];
  readonly releaseEnrollmentReservation: DeviceStore["releaseEnrollmentReservation"];
  readonly updateEnrollmentStep: DeviceStore["updateEnrollmentStep"];
  readonly finalizeEnrollment: DeviceStore["finalizeEnrollment"];
  readonly authorizeSelfDecommission: DeviceStore["authorizeSelfDecommission"];
  readonly createDecommission: DeviceStore["createDecommission"];
  readonly cancelDecommission: DeviceStore["cancelDecommission"];
  readonly reportDecommission: DeviceStore["reportDecommission"];
  readonly forceRemoveDevice: DeviceStore["forceRemoveDevice"];
  readonly listEnrollmentTransactions: DeviceViewStore["listEnrollmentTransactions"];
  readonly getDeviceLifecycle: DeviceViewStore["getDeviceLifecycle"];
  readonly getRepositoryDesiredState: ConfigurationStore["getRepositoryDesiredState"];
  readonly validateRepositoryConfiguration: ConfigurationStore["validateRepositoryConfiguration"];
  readonly publishRepositoryConfiguration: ConfigurationStore["publishRepositoryConfiguration"];
  readonly listRepositoryDesiredStateRevisions: ConfigurationStore["listRepositoryDesiredStateRevisions"];
  readonly getRepositoryDesiredStateRevision: ConfigurationStore["getRepositoryDesiredStateRevision"];
  readonly rollbackRepositoryDesiredState: ConfigurationStore["rollbackRepositoryDesiredState"];
  readonly saveRepositoryPolicy: ConfigurationStore["saveRepositoryPolicy"];
  readonly removeRepositoryPolicy: ConfigurationStore["removeRepositoryPolicy"];
  readonly saveProviderRegistration: ConfigurationStore["saveProviderRegistration"];
  readonly removeProviderRegistration: ConfigurationStore["removeProviderRegistration"];
  readonly saveMonitorSource: ConfigurationStore["saveMonitorSource"];
  readonly removeMonitorSource: ConfigurationStore["removeMonitorSource"];
  readonly saveStationPolicy: ConfigurationStore["saveStationPolicy"];
  readonly saveDeviceReleaseOverride: DeviceReleaseStore["saveDeviceReleaseOverride"];
  readonly reconcilePublishedDeviceReleases: DeviceReleaseStore["reconcilePublishedDeviceReleases"];
  readonly stageAgentRelease: ConfigurationStore["stageAgentRelease"];
  readonly promoteAgentRelease: ConfigurationStore["promoteAgentRelease"];
  readonly ensureActiveAgentReleasePolicy: ConfigurationStore["ensureActiveAgentReleasePolicy"];
  readonly saveRetentionPolicy: TenantPolicyStore["saveRetentionPolicy"];
  readonly saveTriagePolicy: TenantPolicyStore["saveTriagePolicy"];
  readonly sweepConvergedLegacyHolds: TenantPolicyStore["sweepConvergedLegacyHolds"];
  readonly setRepositoryCheckoutPath: ConfigurationStore["setRepositoryCheckoutPath"];
  readonly listIncidents: WorkQueryStore["listIncidents"];
  readonly listIncidentLinkedDuplicates:
    WorkQueryStore["listIncidentLinkedDuplicates"];
  readonly listIncidentEmailSiblings:
    WorkQueryStore["listIncidentEmailSiblings"];
  readonly getIncident: WorkStore["getIncident"];
  readonly getIncidentDetail: WorkStore["getIncidentDetail"];
  readonly acknowledgeIncident: IncidentLifecycleStore["acknowledgeIncident"];
  readonly closeIncident: IncidentLifecycleStore["closeIncident"];
  readonly reopenIncident: IncidentLifecycleStore["reopenIncident"];
  readonly setIncidentRepositoryOverride:
    IncidentLifecycleStore["setIncidentRepositoryOverride"];
  readonly bulkUpdateIncidents: IncidentLifecycleStore["bulkUpdateIncidents"];
  readonly previewEventSignatureSuppression: IncidentLifecycleStore["previewEventSignatureSuppression"];
  readonly suppressEventSignature: IncidentLifecycleStore["suppressEventSignature"];
  readonly revokeEventSignatureSuppression: IncidentLifecycleStore["revokeEventSignatureSuppression"];
  readonly linkIncidentDuplicate: IncidentCorrectionsStore["linkIncidentDuplicate"];
  readonly separateIncident: IncidentCorrectionsStore["separateIncident"];
  readonly dismissDuplicateSuggestion: IncidentCorrectionsStore["dismissDuplicateSuggestion"];
  readonly listJobs: WorkQueryStore["listJobs"];
  readonly developerDispatchSnapshot: DeveloperDispatchStore["developerDispatchSnapshot"];
  readonly getRunDetail: WorkStore["getRunDetail"];
  readonly listRunActivity: WorkStore["listRunActivity"];
  readonly recordError: WorkStore["recordError"];
  readonly recordErrorBatch: WorkStore["recordErrorBatch"];
  readonly claimNextTriageTask: TriageStore["claimNextTriageTask"];
  readonly recoverExpiredTriageTaskLeases:
    TriageStore["recoverExpiredTriageTaskLeases"];
  readonly getTriageTask: TriageStore["getTriageTask"];
  readonly updateTriageTask: TriageStore["updateTriageTask"];
  readonly getInvestigationLaunchOptions:
    InvestigationLaunchStore["getInvestigationLaunchOptions"];
  readonly createJob: InvestigationLaunchStore["createJob"];
  readonly createEmailLaunch: InvestigationLaunchStore["createEmailLaunch"];
  readonly claimNextJob: WorkStore["claimNextJob"];
  readonly renewJobLeases: WorkStore["renewJobLeases"];
  readonly acceptJobCancellation: WorkStore["acceptJobCancellation"];
  readonly getJob: WorkStore["getJob"];
  readonly recordedProviderAuditReferences: WorkStore["recordedProviderAuditReferences"];
  readonly setJobPriority: RunLifecycleStore["setJobPriority"];
  readonly cancelJob: RunLifecycleStore["cancelJob"];
  readonly retryJob: RunLifecycleStore["retryJob"];
  readonly resolvePossibleDuplicate: RunLifecycleStore["resolvePossibleDuplicate"];
  readonly setInvestigationComment: RunLifecycleStore["setInvestigationComment"];
  readonly setRecurrenceComment: RunLifecycleStore["setRecurrenceComment"];
  readonly getAgentInvestigationResult: RunLifecycleStore["getAgentInvestigationResult"];
  readonly listSessionCleanupCandidates: SessionCleanupStore["listSessionCleanupCandidates"];
  readonly setSessionCleanup: SessionCleanupStore["setSessionCleanup"];
  readonly authorizeTicketClosure: SessionCleanupStore["authorizeTicketClosure"];
  readonly setPullRequestStatus: SessionCleanupStore["setPullRequestStatus"];
  readonly removeQueuedJobs: RunLifecycleStore["removeQueuedJobs"];
  readonly recoverExpiredJobLeases: RunLifecycleStore["recoverExpiredJobLeases"];
  readonly acceptRunWork: RunLifecycleStore["acceptRunWork"];
  readonly setJobArchived: RunLifecycleStore["setJobArchived"];
  readonly deleteArchivedJob: RunLifecycleStore["deleteArchivedJob"];
  readonly queueEngineFollowUp: ConversationStore["queueEngineFollowUp"];
  readonly recoverStrandedEngineFollowUps:
    FollowUpRecoveryStore["recoverStrandedEngineFollowUps"];
  readonly requestT3PauseAfterTurn:
    ConversationStore["requestT3PauseAfterTurn"];
  readonly requestT3StopNow: ConversationStore["requestT3StopNow"];
  readonly resumeT3Automation: ConversationStore["resumeT3Automation"];
  readonly listT3Sessions: ConversationStore["listT3Sessions"];
  readonly requestT3Sync: T3SyncStore["request"];
  readonly releaseT3Sync: T3SyncStore["release"];
  readonly listActiveT3SyncDemands: T3SyncStore["listActive"];
  readonly getActiveT3SyncDemand: T3SyncStore["getActive"];
  readonly updateT3Sync: T3SyncStore["update"];
  readonly queueVerificationResume:
    ConversationStore["queueVerificationResume"];
  readonly queueOperatorSubmission:
    ConversationStore["queueOperatorSubmission"];
  readonly markRunOperatorControlled:
    ConversationStore["markRunOperatorControlled"];
  readonly requestWorkspaceCleanup: ConversationStore["requestWorkspaceCleanup"];
  readonly getWorkspaceJob: ConversationStore["getWorkspaceJob"];
  readonly updateWorkspace: ConversationStore["updateWorkspace"];
  readonly createArtifact: WorkStore["createArtifact"];
  readonly listArtifacts: WorkStore["listArtifacts"];
  readonly listArtifactPage: WorkStore["listArtifactPage"];
  readonly getArtifact: WorkStore["getArtifact"];
  readonly getArtifactByOperationKey: WorkStore["getArtifactByOperationKey"];
  readonly runRetentionSweep: RetentionStore["runRetentionSweep"];
  readonly runTenantRetentionSweep: RetentionStore["runTenantRetentionSweep"];
  readonly claimArtifactDeletionJobs: RetentionStore["claimArtifactDeletionJobs"];
  readonly completeArtifactDeletion: RetentionStore["completeArtifactDeletion"];
  readonly failArtifactDeletion: RetentionStore["failArtifactDeletion"];
  readonly listArtifactDeletionJobs: RetentionStore["listArtifactDeletionJobs"];
  readonly updateJob: WorkStore["updateJob"];
  readonly previewTenantHistoryReset:
    HistoryResetStore["previewTenantHistoryReset"];
  readonly resetTenantHistory: HistoryResetStore["resetTenantHistory"];
  readonly listEmailConfiguration: EmailIntakeStore["listConfiguration"];
  readonly listHubSourceSummaries: ConfigurationStore["listHubSourceSummaries"];
  readonly listDueEmailAccountRefs: EmailIntakeStore["listDueAccountRefs"];
  readonly listPendingEmailReclassificationRefs: EmailIntakeStore["listPendingReclassificationRefs"];
  readonly saveEmailCredential: EmailIntakeStore["saveCredential"];
  readonly revokeEmailCredential: EmailIntakeStore["revokeCredential"];
  readonly markEmailCredentialVerified: EmailIntakeStore["markCredentialVerified"];
  readonly resetEmailAccountHealth: EmailIntakeStore["resetAccountHealth"];
  readonly saveEmailAccountState: EmailIntakeStore["saveAccountState"];
  readonly claimEmailAccountLease: EmailIntakeStore["claimAccountLease"];
  readonly getWorkerEmailCredential: EmailIntakeStore["getWorkerCredential"];
  readonly saveEmailDeliveryReceipt: EmailIntakeStore["saveDeliveryReceipt"];
  readonly recordEmailDelivery: EmailIntakeStore["recordEmailDelivery"];
  readonly saveEmailAttachment: EmailIntakeStore["saveAttachment"];
  readonly saveEmailConversation: EmailIntakeStore["saveConversation"];
  readonly saveEmailConversationActivity: EmailIntakeStore["saveConversationActivity"];
  readonly saveEmailIntake: EmailIntakeStore["saveIntake"];
  readonly getEmailIntakeByReceipt: EmailIntakeStore["getIntakeByReceipt"];
  readonly createEmailIncident: EmailIntakeStore["createEmailIncident"];
  readonly getIncidentEmailSource: EmailIntakeStore["getIncidentEmailSource"];
  readonly listEmailIntakes: EmailIntakeStore["listIntakes"];
  readonly listEmailIntakeReview: EmailIntakeStore["listReviewIntakes"];
  readonly getEmailIntakeDetail: EmailIntakeStore["getIntakeDetail"];
  readonly getIncidentEmailEvidenceAttachments: EmailIntakeStore["getIncidentEvidenceAttachments"];
  readonly saveEmailFilterAssessment: EmailIntakeStore["saveFilterAssessment"];
  readonly setEmailAttachmentRelevance: EmailIntakeStore["setAttachmentRelevance"];
  readonly saveEmailReprocessJob: EmailIntakeStore["saveReprocessJob"];
  readonly getEmailReprocessJob: EmailIntakeStore["getReprocessJob"];
  readonly listEmailReprocessJobs: EmailIntakeStore["listReprocessJobs"];
  readonly overrideEmailIntake: EmailIntakeStore["overrideIntake"];
  readonly attachEmailConversationUpdate: EmailIntakeStore["attachConversationUpdate"];
  readonly linkEmailIncidentOccurrence: EmailIntakeStore["linkEmailIncidentOccurrence"];
  readonly applyEmailSemanticDedupe: EmailIntakeStore["applySemanticDedupe"];
  readonly refreshEmailIncidentsForIntake: EmailIntakeStore["refreshIncidentsForIntake"];
  readonly listAzureDevOpsConfiguration: AzureDevOpsStore["listConfiguration"];
  readonly listDueAzureDevOpsSourceRefs: AzureDevOpsStore["listDueSourceRefs"];
  readonly saveAzureDevOpsCredential: AzureDevOpsStore["saveCredential"];
  readonly revokeAzureDevOpsCredential: AzureDevOpsStore["revokeCredential"];
  readonly markAzureDevOpsCredentialVerified: AzureDevOpsStore["markCredentialVerified"];
  readonly getAzureDevOpsCredential: AzureDevOpsStore["getCredential"];
  readonly claimAzureDevOpsSourceLease: AzureDevOpsStore["claimSourceLease"];
  readonly saveAzureDevOpsSourceState: AzureDevOpsStore["saveSourceState"];
  readonly recordAzureDevOpsWorkItem: AzureDevOpsStore["recordWorkItem"];
  readonly updateLinkedAzureDevOpsWorkItem: AzureDevOpsStore["updateLinkedWorkItem"];
  readonly listAzureDevOpsLinksForSource: AzureDevOpsStore["listLinksForSource"];
  readonly saveAzureDevOpsLink: AzureDevOpsStore["saveLink"];
  readonly saveOutboundAzureDevOpsLink: AzureDevOpsStore["saveOutboundLink"];

  constructor(backend: string | StateBackend, options: StoreOptions = {}) {
    const context = new StoreContext(backend, options);
    this.odin = new OdinIngestionStore(context);
    const control = new ControlStore(context);
    const devices = new DeviceStore(context);
    const deviceReleases = new DeviceReleaseStore(context);
    const deviceViews = new DeviceViewStore(context);
    const configuration = new ConfigurationStore(context);
    const conversations = new ConversationStore(context);
    const prBabysitting = new PrBabysittingStore(context, conversations);
    this.setPrBabysitting = prBabysitting.setPrBabysitting.bind(prBabysitting);
    this.claimPrBabysittingTask = prBabysitting.claimPrBabysittingTask.bind(prBabysitting);
    this.reportPrBabysitting = prBabysitting.reportPrBabysitting.bind(prBabysitting);
    this.recordPrReviewComparison = prBabysitting.recordPrReviewComparison.bind(prBabysitting);
    const followUpRecovery = new FollowUpRecoveryStore(context);
    const retention = new RetentionStore(context);
    const work = new WorkStore(context);
    const investigationLaunch = new InvestigationLaunchStore(context);
    const sessions = new SessionStore(context);
    const identity = new IdentityStore(context);
    const commandQueries = new CommandQueryStore(context);
    const developerDispatch = new DeveloperDispatchStore(context);
    const workQueries = new WorkQueryStore(context);
    const reports = new ReportsStore(context);
    this.reports = reports.reports.bind(reports);
    const triage = new TriageStore(context);
    const tenantPolicies = new TenantPolicyStore(context, configuration);
    const observedStates = new ObservedStateStore(context);
    const hardwareUpgrades = new DeviceHardwareUpgradeStore(context);
    const runLifecycle = new RunLifecycleStore(context);
    const sessionCleanup = new SessionCleanupStore(context);
    const incidentLifecycle = new IncidentLifecycleStore(
      context,
      control.createCommands.bind(control),
    );
    const incidentCorrections = new IncidentCorrectionsStore(context);
    const approvals = new ApprovalStore(context);
    const historyReset = new HistoryResetStore(context);
    const t3Sync = new T3SyncStore(context);
    const emailIntake = new EmailIntakeStore(context, context.emailCredentialKey);
    const azureDevOps = new AzureDevOpsStore(context, context.emailCredentialKey);
    this.backend = context.backend;
    this.upgradeDeviceHardware = hardwareUpgrades.upgradeDeviceHardware.bind(hardwareUpgrades);
    this.deviceHardwareUpgradeStatus = hardwareUpgrades.deviceHardwareUpgradeStatus.bind(hardwareUpgrades);
    this.initialize = context.initialize.bind(context);
    this.onCommandAvailable = context.onCommandAvailable.bind(context);
    this.onDeveloperWorkAvailable =
      context.onDeveloperWorkAvailable.bind(context);
    this.reserveMutation = control.reserveMutation.bind(control);
    this.completeMutation = control.completeMutation.bind(control);
    this.listMutationReceipts = control.listMutationReceipts.bind(control);
    this.releaseAmbiguousMutation = control.releaseAmbiguousMutation.bind(control);
    this.createEnrollmentToken = control.createEnrollmentToken.bind(control);
    this.enrollAgent = control.enrollAgent.bind(control);
    this.listAgents = control.listAgents.bind(control);
    this.quotaSnapshot = control.quotaSnapshot.bind(control);
    this.metricsSnapshot = control.metricsSnapshot.bind(control);
    this.updateObservedState =
      observedStates.updateObservedState.bind(observedStates);
    this.listObservedStates =
      observedStates.listObservedStates.bind(observedStates);
    this.openAgentSession = sessions.openAgentSession.bind(sessions);
    this.heartbeatAgentSession = sessions.heartbeatAgentSession.bind(sessions);
    this.isAgentSessionActive = sessions.isAgentSessionActive.bind(sessions);
    this.closeAgentSession = sessions.closeAgentSession.bind(sessions);
    this.expireStaleAgentSessions = sessions.expireStaleAgentSessions.bind(sessions);
    this.closeBrokerAgentSessions = sessions.closeBrokerAgentSessions.bind(sessions);
    this.listAgentSessions = sessions.listAgentSessions.bind(sessions);
    this.beginOidcAuthorization = identity.beginOidcAuthorization.bind(identity);
    this.consumeOidcAuthorization = identity.consumeOidcAuthorization.bind(identity);
    this.establishTenantMembership = identity.establishTenantMembership.bind(identity);
    this.createPortalSession = identity.createPortalSession.bind(identity);
    this.authenticatePortalSession = identity.authenticatePortalSession.bind(identity);
    this.findRefreshablePortalSession = identity.findRefreshablePortalSession.bind(identity);
    this.renewPortalSession = identity.renewPortalSession.bind(identity);
    this.rotatePortalSession = identity.rotatePortalSession.bind(identity);
    this.revokePortalSession = identity.revokePortalSession.bind(identity);
    this.disableTenantMembership = identity.disableTenantMembership.bind(identity);
    this.setTenantMembershipRoles = identity.setTenantMembershipRoles.bind(identity);
    this.restoreTenantMembershipProviderRoles = identity.restoreTenantMembershipProviderRoles.bind(identity);
    this.enableTenantMembership = identity.enableTenantMembership.bind(identity);
    this.listTenantMemberships = identity.listTenantMemberships.bind(identity);
    this.listPortalSessions = identity.listPortalSessions.bind(identity);
    this.setAgentStatus = control.setAgentStatus.bind(control);
    this.mintAgentAccessToken = control.mintAgentAccessToken.bind(control);
    this.rotateAgentDeviceKey = control.rotateAgentDeviceKey.bind(control);
    this.authenticateAgent = control.authenticateAgent.bind(control);
    this.createCommand = control.createCommand.bind(control);
    this.createCommands = control.createCommands.bind(control);
    this.listCommands = commandQueries.listCommands.bind(commandQueries);
    this.getCommand = commandQueries.getCommand.bind(commandQueries);
    this.listCommandAttempts =
      commandQueries.listCommandAttempts.bind(commandQueries);
    this.listCommandHistory =
      commandQueries.listCommandHistory.bind(commandQueries);
    this.listAudits = control.listAudits.bind(control);
    this.listAuditPage = control.listAuditPage.bind(control);
    this.recordAudit = control.recordAudit.bind(control);
    this.registerMobileDevice = control.registerMobileDevice.bind(control);
    this.listMobileDevices = control.listMobileDevices.bind(control);
    this.disableMobileTokens = control.disableMobileTokens.bind(control);
    this.removeMobileDevice = control.removeMobileDevice.bind(control);
    this.leaseNextCommand = control.leaseNextCommand.bind(control);
    this.updateCommand = control.updateCommand.bind(control);
    this.renewCommandLeases = control.renewCommandLeases.bind(control);
    this.createApproval = approvals.createApproval.bind(approvals);
    this.getApproval = approvals.getApproval.bind(approvals);
    this.getApprovalDetail = approvals.getApprovalDetail.bind(approvals);
    this.listApprovals = approvals.listApprovals.bind(approvals);
    this.decideApproval = approvals.decideApproval.bind(approvals);
    this.reconcileApprovedParkedApprovals =
      approvals.reconcileApprovedParkedApprovals.bind(approvals);
    this.consumeApproval = approvals.consumeApproval.bind(approvals);
    this.listDevices = devices.listDevices.bind(devices);
    this.getDevice = devices.getDevice.bind(devices);
    this.renameDevice = devices.renameDevice.bind(devices);
    this.createPairingKey = devices.createPairingKey.bind(devices);
    this.listPairingKeys = devices.listPairingKeys.bind(devices);
    this.revealPairingKey = devices.revealPairingKey.bind(devices);
    this.revokePairingKey = devices.revokePairingKey.bind(devices);
    this.beginEnrollment = devices.beginEnrollment.bind(devices);
    this.proveEnrollment = devices.proveEnrollment.bind(devices);
    this.renewEnrollment = devices.renewEnrollment.bind(devices);
    this.cancelEnrollment = devices.cancelEnrollment.bind(devices);
    this.cancelEnrollmentWithBinding =
      devices.cancelEnrollmentWithBinding.bind(devices);
    this.releaseEnrollmentReservation = devices.releaseEnrollmentReservation.bind(devices);
    this.updateEnrollmentStep = devices.updateEnrollmentStep.bind(devices);
    this.finalizeEnrollment = devices.finalizeEnrollment.bind(devices);
    this.authorizeSelfDecommission = devices.authorizeSelfDecommission.bind(devices);
    this.createDecommission = devices.createDecommission.bind(devices);
    this.cancelDecommission = devices.cancelDecommission.bind(devices);
    this.reportDecommission = devices.reportDecommission.bind(devices);
    this.forceRemoveDevice = devices.forceRemoveDevice.bind(devices);
    this.listEnrollmentTransactions =
      deviceViews.listEnrollmentTransactions.bind(deviceViews);
    this.getDeviceLifecycle =
      deviceViews.getDeviceLifecycle.bind(deviceViews);
    this.getRepositoryDesiredState = configuration.getRepositoryDesiredState.bind(configuration);
    this.validateRepositoryConfiguration = configuration.validateRepositoryConfiguration.bind(configuration);
    this.publishRepositoryConfiguration = configuration.publishRepositoryConfiguration.bind(configuration);
    this.listRepositoryDesiredStateRevisions = configuration.listRepositoryDesiredStateRevisions.bind(configuration);
    this.getRepositoryDesiredStateRevision = configuration.getRepositoryDesiredStateRevision.bind(configuration);
    this.rollbackRepositoryDesiredState = configuration.rollbackRepositoryDesiredState.bind(configuration);
    this.saveRepositoryPolicy = configuration.saveRepositoryPolicy.bind(configuration);
    this.removeRepositoryPolicy = configuration.removeRepositoryPolicy.bind(configuration);
    this.saveProviderRegistration = configuration.saveProviderRegistration.bind(configuration);
    this.removeProviderRegistration = configuration.removeProviderRegistration.bind(configuration);
    this.saveMonitorSource = configuration.saveMonitorSource.bind(configuration);
    this.removeMonitorSource = configuration.removeMonitorSource.bind(configuration);
    this.saveStationPolicy = configuration.saveStationPolicy.bind(configuration);
    this.saveDeviceReleaseOverride =
      deviceReleases.saveDeviceReleaseOverride.bind(deviceReleases);
    this.reconcilePublishedDeviceReleases =
      deviceReleases.reconcilePublishedDeviceReleases.bind(deviceReleases);
    this.stageAgentRelease = configuration.stageAgentRelease.bind(configuration);
    this.promoteAgentRelease = configuration.promoteAgentRelease.bind(configuration);
    this.ensureActiveAgentReleasePolicy = configuration.ensureActiveAgentReleasePolicy.bind(configuration);
    this.saveRetentionPolicy = tenantPolicies.saveRetentionPolicy.bind(tenantPolicies);
    this.saveTriagePolicy = tenantPolicies.saveTriagePolicy.bind(tenantPolicies);
    this.sweepConvergedLegacyHolds =
      tenantPolicies.sweepConvergedLegacyHolds.bind(tenantPolicies);
    this.setRepositoryCheckoutPath = configuration.setRepositoryCheckoutPath.bind(configuration);
    this.listIncidents = workQueries.listIncidents.bind(workQueries);
    this.listIncidentLinkedDuplicates =
      workQueries.listIncidentLinkedDuplicates.bind(workQueries);
    this.listIncidentEmailSiblings =
      workQueries.listIncidentEmailSiblings.bind(workQueries);
    this.getIncident = work.getIncident.bind(work);
    this.getIncidentDetail = work.getIncidentDetail.bind(work);
    this.acknowledgeIncident =
      incidentLifecycle.acknowledgeIncident.bind(incidentLifecycle);
    this.closeIncident =
      incidentLifecycle.closeIncident.bind(incidentLifecycle);
    this.reopenIncident =
      incidentLifecycle.reopenIncident.bind(incidentLifecycle);
    this.setIncidentRepositoryOverride =
      incidentLifecycle.setIncidentRepositoryOverride.bind(incidentLifecycle);
    this.bulkUpdateIncidents =
      incidentLifecycle.bulkUpdateIncidents.bind(incidentLifecycle);
    this.previewEventSignatureSuppression =
      incidentLifecycle.previewEventSignatureSuppression.bind(incidentLifecycle);
    this.suppressEventSignature =
      incidentLifecycle.suppressEventSignature.bind(incidentLifecycle);
    this.revokeEventSignatureSuppression =
      incidentLifecycle.revokeEventSignatureSuppression.bind(incidentLifecycle);
    this.linkIncidentDuplicate =
      incidentCorrections.linkIncidentDuplicate.bind(incidentCorrections);
    this.separateIncident =
      incidentCorrections.separateIncident.bind(incidentCorrections);
    this.dismissDuplicateSuggestion =
      incidentCorrections.dismissDuplicateSuggestion.bind(incidentCorrections);
    this.listJobs = workQueries.listJobs.bind(workQueries);
    this.developerDispatchSnapshot =
      developerDispatch.developerDispatchSnapshot.bind(developerDispatch);
    this.getRunDetail = work.getRunDetail.bind(work);
    this.listRunActivity = work.listRunActivity.bind(work);
    this.recordError = work.recordError.bind(work);
    this.recordErrorBatch = work.recordErrorBatch.bind(work);
    this.claimNextTriageTask = triage.claimNextTriageTask.bind(triage);
    this.recoverExpiredTriageTaskLeases =
      triage.recoverExpiredTriageTaskLeases.bind(triage);
    this.getTriageTask = triage.getTriageTask.bind(triage);
    this.updateTriageTask = triage.updateTriageTask.bind(triage);
    this.getInvestigationLaunchOptions =
      investigationLaunch.getInvestigationLaunchOptions.bind(
        investigationLaunch,
      );
    const jev = new JevRecommendationStore(context, context.projectRoot);
    this.rerunJevAssessment = jev.rerun.bind(jev);
    this.recordJevFeedback = jev.feedback.bind(jev);
    this.processNextJevAssessment = jev.processNext.bind(jev);
    this.backfillRecentMergedJevAssessments = jev.backfillRecentMerged.bind(jev);
    const t3Usage = new T3UsageBackfillStore(context);
    this.backfillT3Usage = t3Usage.backfill.bind(t3Usage);
    const t3FollowUps = new T3FollowUpBackfillStore(context);
    this.backfillT3FollowUps = t3FollowUps.backfill.bind(t3FollowUps);
    this.createJob = investigationLaunch.createJob.bind(investigationLaunch);
    this.createEmailLaunch =
      investigationLaunch.createEmailLaunch.bind(investigationLaunch);
    this.claimNextJob = work.claimNextJob.bind(work);
    this.renewJobLeases = work.renewJobLeases.bind(work);
    this.acceptJobCancellation = work.acceptJobCancellation.bind(work);
    this.getJob = work.getJob.bind(work);
    this.recordedProviderAuditReferences = work.recordedProviderAuditReferences.bind(work);
    this.setJobPriority = runLifecycle.setJobPriority.bind(runLifecycle);
    this.cancelJob = runLifecycle.cancelJob.bind(runLifecycle);
    this.retryJob = runLifecycle.retryJob.bind(runLifecycle);
    this.resolvePossibleDuplicate =
      runLifecycle.resolvePossibleDuplicate.bind(runLifecycle);
    this.setInvestigationComment =
      runLifecycle.setInvestigationComment.bind(runLifecycle);
    this.setRecurrenceComment =
      runLifecycle.setRecurrenceComment.bind(runLifecycle);
    this.getAgentInvestigationResult =
      runLifecycle.getAgentInvestigationResult.bind(runLifecycle);
    this.listSessionCleanupCandidates =
      sessionCleanup.listSessionCleanupCandidates.bind(sessionCleanup);
    this.setSessionCleanup =
      sessionCleanup.setSessionCleanup.bind(sessionCleanup);
    this.authorizeTicketClosure = sessionCleanup.authorizeTicketClosure.bind(sessionCleanup);
    this.setPullRequestStatus = sessionCleanup.setPullRequestStatus.bind(sessionCleanup);
    this.removeQueuedJobs = runLifecycle.removeQueuedJobs.bind(runLifecycle);
    this.recoverExpiredJobLeases =
      runLifecycle.recoverExpiredJobLeases.bind(runLifecycle);
    this.acceptRunWork = runLifecycle.acceptRunWork.bind(runLifecycle);
    this.setJobArchived = runLifecycle.setJobArchived.bind(runLifecycle);
    this.deleteArchivedJob = runLifecycle.deleteArchivedJob.bind(runLifecycle);
    this.queueEngineFollowUp =
      conversations.queueEngineFollowUp.bind(conversations);
    this.recoverStrandedEngineFollowUps =
      followUpRecovery.recoverStrandedEngineFollowUps.bind(followUpRecovery);
    this.requestT3PauseAfterTurn =
      conversations.requestT3PauseAfterTurn.bind(conversations);
    this.requestT3StopNow =
      conversations.requestT3StopNow.bind(conversations);
    this.resumeT3Automation =
      conversations.resumeT3Automation.bind(conversations);
    this.listT3Sessions = conversations.listT3Sessions.bind(conversations);
    this.requestT3Sync = t3Sync.request.bind(t3Sync);
    this.releaseT3Sync = t3Sync.release.bind(t3Sync);
    this.listActiveT3SyncDemands = t3Sync.listActive.bind(t3Sync);
    this.getActiveT3SyncDemand = t3Sync.getActive.bind(t3Sync);
    this.updateT3Sync = t3Sync.update.bind(t3Sync);
    this.queueVerificationResume =
      conversations.queueVerificationResume.bind(conversations);
    this.queueOperatorSubmission =
      conversations.queueOperatorSubmission.bind(conversations);
    this.markRunOperatorControlled =
      conversations.markRunOperatorControlled.bind(conversations);
    this.requestWorkspaceCleanup =
      conversations.requestWorkspaceCleanup.bind(conversations);
    this.getWorkspaceJob = conversations.getWorkspaceJob.bind(conversations);
    this.updateWorkspace = conversations.updateWorkspace.bind(conversations);
    this.createArtifact = work.createArtifact.bind(work);
    this.listArtifacts = work.listArtifacts.bind(work);
    this.listArtifactPage = work.listArtifactPage.bind(work);
    this.getArtifact = work.getArtifact.bind(work);
    this.getArtifactByOperationKey = work.getArtifactByOperationKey.bind(work);
    this.runRetentionSweep = retention.runRetentionSweep.bind(retention);
    this.runTenantRetentionSweep = retention.runTenantRetentionSweep.bind(retention);
    this.claimArtifactDeletionJobs = retention.claimArtifactDeletionJobs.bind(retention);
    this.completeArtifactDeletion = retention.completeArtifactDeletion.bind(retention);
    this.failArtifactDeletion = retention.failArtifactDeletion.bind(retention);
    this.listArtifactDeletionJobs = retention.listArtifactDeletionJobs.bind(retention);
    this.updateJob = work.updateJob.bind(work);
    this.previewTenantHistoryReset =
      historyReset.previewTenantHistoryReset.bind(historyReset);
    this.resetTenantHistory = historyReset.resetTenantHistory.bind(historyReset);
    this.listEmailConfiguration = emailIntake.listConfiguration.bind(emailIntake);
    this.listHubSourceSummaries = configuration.listHubSourceSummaries.bind(configuration);
    this.listDueEmailAccountRefs = emailIntake.listDueAccountRefs.bind(emailIntake);
    this.listPendingEmailReclassificationRefs = emailIntake.listPendingReclassificationRefs.bind(emailIntake);
    this.saveEmailCredential = emailIntake.saveCredential.bind(emailIntake);
    this.revokeEmailCredential = emailIntake.revokeCredential.bind(emailIntake);
    this.markEmailCredentialVerified = emailIntake.markCredentialVerified.bind(emailIntake);
    this.resetEmailAccountHealth = emailIntake.resetAccountHealth.bind(emailIntake);
    this.saveEmailAccountState = emailIntake.saveAccountState.bind(emailIntake);
    this.claimEmailAccountLease = emailIntake.claimAccountLease.bind(emailIntake);
    this.getWorkerEmailCredential = emailIntake.getWorkerCredential.bind(emailIntake);
    this.saveEmailDeliveryReceipt = emailIntake.saveDeliveryReceipt.bind(emailIntake);
    this.recordEmailDelivery = emailIntake.recordEmailDelivery.bind(emailIntake);
    this.saveEmailAttachment = emailIntake.saveAttachment.bind(emailIntake);
    this.saveEmailConversation = emailIntake.saveConversation.bind(emailIntake);
    this.saveEmailConversationActivity = emailIntake.saveConversationActivity.bind(emailIntake);
    this.saveEmailIntake = emailIntake.saveIntake.bind(emailIntake);
    this.getEmailIntakeByReceipt = emailIntake.getIntakeByReceipt.bind(emailIntake);
    this.createEmailIncident = emailIntake.createEmailIncident.bind(emailIntake);
    this.getIncidentEmailSource = emailIntake.getIncidentEmailSource.bind(emailIntake);
    this.listEmailIntakes = emailIntake.listIntakes.bind(emailIntake);
    this.listEmailIntakeReview = emailIntake.listReviewIntakes.bind(emailIntake);
    this.getEmailIntakeDetail = emailIntake.getIntakeDetail.bind(emailIntake);
    this.getIncidentEmailEvidenceAttachments = emailIntake.getIncidentEvidenceAttachments.bind(emailIntake);
    this.saveEmailFilterAssessment = emailIntake.saveFilterAssessment.bind(emailIntake);
    this.setEmailAttachmentRelevance = emailIntake.setAttachmentRelevance.bind(emailIntake);
    this.saveEmailReprocessJob = emailIntake.saveReprocessJob.bind(emailIntake);
    this.getEmailReprocessJob = emailIntake.getReprocessJob.bind(emailIntake);
    this.listEmailReprocessJobs = emailIntake.listReprocessJobs.bind(emailIntake);
    this.overrideEmailIntake = emailIntake.overrideIntake.bind(emailIntake);
    this.attachEmailConversationUpdate = emailIntake.attachConversationUpdate.bind(emailIntake);
    this.linkEmailIncidentOccurrence = emailIntake.linkEmailIncidentOccurrence.bind(emailIntake);
    this.applyEmailSemanticDedupe = emailIntake.applySemanticDedupe.bind(emailIntake);
    this.refreshEmailIncidentsForIntake = emailIntake.refreshIncidentsForIntake.bind(emailIntake);
    this.listAzureDevOpsConfiguration = azureDevOps.listConfiguration.bind(azureDevOps);
    this.listDueAzureDevOpsSourceRefs = azureDevOps.listDueSourceRefs.bind(azureDevOps);
    this.saveAzureDevOpsCredential = azureDevOps.saveCredential.bind(azureDevOps);
    this.revokeAzureDevOpsCredential = azureDevOps.revokeCredential.bind(azureDevOps);
    this.markAzureDevOpsCredentialVerified = azureDevOps.markCredentialVerified.bind(azureDevOps);
    this.getAzureDevOpsCredential = azureDevOps.getCredential.bind(azureDevOps);
    this.claimAzureDevOpsSourceLease = azureDevOps.claimSourceLease.bind(azureDevOps);
    this.saveAzureDevOpsSourceState = azureDevOps.saveSourceState.bind(azureDevOps);
    this.recordAzureDevOpsWorkItem = azureDevOps.recordWorkItem.bind(azureDevOps);
    this.updateLinkedAzureDevOpsWorkItem = azureDevOps.updateLinkedWorkItem.bind(azureDevOps);
    this.listAzureDevOpsLinksForSource = azureDevOps.listLinksForSource.bind(azureDevOps);
    this.saveAzureDevOpsLink = azureDevOps.saveLink.bind(azureDevOps);
    this.saveOutboundAzureDevOpsLink = azureDevOps.saveOutboundLink.bind(azureDevOps);
  }
}
