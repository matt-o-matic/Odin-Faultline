import {
  CheckCircle2,
  CircleDot,
  Info,
  Pencil,
  Plus,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AzureDevOpsAccount,
  AzureDevOpsFilter,
  AzureDevOpsSource,
} from "@faultline/contracts";
import {
  fetchAzureDevOpsIngestion,
  fetchAzureDevOpsMetadata,
  publishAzureDevOpsIngestion,
  revokeAzureDevOpsCredential,
  saveAzureDevOpsCredential,
  testAzureDevOpsConnection,
  type AzureDevOpsIngestionResponse,
  type AzureDevOpsMetadataResponse,
} from "../../api-azure-devops.js";
import { Drawer } from "../../components/Drawer.js";
import { Tooltip } from "../../components/overlays.js";
import { StateBadge } from "../../components/ui.js";

type Tab = "accounts" | "sources" | "filters" | "intake";
type Editor =
  | { kind: "account"; value: AzureDevOpsAccount; pat: string }
  | { kind: "source"; value: AzureDevOpsSource }
  | { kind: "filter"; value: AzureDevOpsFilter; sourceIds: string[] };

const tabs: readonly { id: Tab; label: string }[] = [
  { id: "accounts", label: "Accounts" },
  { id: "sources", label: "Project monitors" },
  { id: "filters", label: "Routing filters" },
  { id: "intake", label: "Intake review" },
];

const emptyMetadata: AzureDevOpsMetadataResponse = { users: [], projects: [] };

export function initialAzureDevOpsSettingsTab(search: string): Tab {
  const section = new URLSearchParams(search).get("section");
  return tabs.some((tab) => tab.id === section) ? section as Tab : "accounts";
}

export function AzureDevOpsSettings({
  value,
  onSaved,
  onError,
  onBusy,
}: {
  value?: AzureDevOpsIngestionResponse;
  onSaved(value: AzureDevOpsIngestionResponse): void;
  onError(message?: string): void;
  onBusy(value: boolean): void;
}) {
  const [activeTab, setActiveTab] = useState<Tab>(() =>
    initialAzureDevOpsSettingsTab(
      typeof window === "undefined" ? "" : window.location.search,
    ));
  const [accounts, setAccounts] = useState<AzureDevOpsAccount[]>([]);
  const [sources, setSources] = useState<AzureDevOpsSource[]>([]);
  const [filters, setFilters] = useState<AzureDevOpsFilter[]>([]);
  const [credentials, setCredentials] = useState<AzureDevOpsIngestionResponse["credentials"]>([]);
  const [projects, setProjects] = useState<Record<string, Array<{ id: string; name: string }>>>({});
  const [metadata, setMetadata] = useState<AzureDevOpsMetadataResponse>(emptyMetadata);
  const [loadingMetadata, setLoadingMetadata] = useState(false);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const repositories = value?.repositories ?? [];
  const metadataRequestId = useRef(0);

  useEffect(() => {
    if (!value) return;
    setAccounts(value.accounts);
    setSources(value.sources);
    setFilters(value.filters);
    setCredentials(value.credentials);
  }, [value]);

  const clearMetadata = () => {
    metadataRequestId.current += 1;
    setMetadata(emptyMetadata);
    setLoadingMetadata(false);
  };

  const loadMetadata = async (
    groups: Array<{ account: AzureDevOpsAccount; projects: string[] }>,
    includeUsers: boolean,
  ) => {
    const requestId = ++metadataRequestId.current;
    const connected = groups.filter((group) => group.account.credentialId && group.projects.length);
    if (!connected.length) {
      setMetadata(emptyMetadata);
      setLoadingMetadata(false);
      return;
    }
    setLoadingMetadata(true);
    try {
      const responses = await Promise.all(connected.map((group) => fetchAzureDevOpsMetadata({
        organization: group.account.organization,
        credentialId: group.account.credentialId!,
        projects: group.projects,
        includeUsers,
      })));
      if (metadataRequestId.current === requestId) setMetadata(mergeMetadata(responses));
    } catch (caught) {
      if (metadataRequestId.current !== requestId) return;
      setMetadata(emptyMetadata);
      onError(caught instanceof Error ? caught.message : "Azure DevOps metadata could not be loaded.");
    } finally {
      if (metadataRequestId.current === requestId) setLoadingMetadata(false);
    }
  };

  const loadFilterMetadata = (sourceIds: readonly string[]) => {
    const selected = sources.filter((source) => sourceIds.includes(source.id));
    const groups = accounts.flatMap((account) => {
      const accountProjects = [...new Set(selected
        .filter((source) => source.accountId === account.id)
        .map((source) => source.project))];
      return accountProjects.length ? [{ account, projects: accountProjects }] : [];
    });
    return loadMetadata(groups, true);
  };

  const loadSourceMetadata = (accountId: string, project: string) => {
    const account = accounts.find((candidate) => candidate.id === accountId);
    return loadMetadata(account && project ? [{ account, projects: [project] }] : [], false);
  };

  const loadProjects = async (accountId: string) => {
    const account = accounts.find((candidate) => candidate.id === accountId);
    if (!account?.credentialId) return;
    setLoadingProjects(true);
    try {
      const result = await testAzureDevOpsConnection({
        organization: account.organization,
        credentialId: account.credentialId,
      });
      setProjects((current) => ({ ...current, [account.id]: result.projects }));
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : "Azure DevOps projects could not be loaded.");
    } finally {
      setLoadingProjects(false);
    }
  };

  const saveSettings = async () => {
    if (!value) return;
    setSaving(true);
    onBusy(true);
    onError(undefined);
    try {
      await publishAzureDevOpsIngestion({
        expectedRevisionId: value.revisionId,
        auditReason: "Update Azure DevOps ingestion",
        azureDevOpsIngestion: { accounts, sources, filters },
      });
      const retainedCredentialIds = new Set(accounts.flatMap((account) =>
        account.credentialId ? [account.credentialId] : []));
      await Promise.all(credentials
        .filter((credential) => !credential.revokedAt && !retainedCredentialIds.has(credential.id))
        .map((credential) => revokeAzureDevOpsCredential(credential.id)));
      const refreshed = await fetchAzureDevOpsIngestion();
      onSaved(refreshed);
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : "Azure DevOps settings could not be saved.");
    } finally {
      setSaving(false);
      onBusy(false);
    }
  };

  const saveEditor = async () => {
    if (!editor) return;
    if (editor.kind === "account") {
      let next = editor.value;
      if (editor.pat.trim()) {
        setTesting(true);
        onError(undefined);
        try {
          const credentialId = next.credentialId ?? credentialIdFor(next.id);
          const credential = await saveAzureDevOpsCredential({
            id: credentialId,
            accountId: next.id,
            pat: editor.pat,
          });
          next = { ...next, credentialId };
          setCredentials((current) => replaceById(current, credential));
          const result = await testAzureDevOpsConnection({
            organization: next.organization,
            credentialId,
          });
          setProjects((current) => ({ ...current, [next.id]: result.projects }));
        } catch (caught) {
          onError(caught instanceof Error ? caught.message : "Azure DevOps connection failed.");
          return;
        } finally {
          setTesting(false);
        }
      }
      setAccounts((current) => replaceById(current, next));
    } else if (editor.kind === "source") {
      setSources((current) => replaceById(current, editor.value));
    } else {
      setFilters((current) => replaceById(current, editor.value));
      const selected = new Set(editor.sourceIds);
      setSources((current) => current.map((source) => ({
        ...source,
        filterIds: selected.has(source.id)
          ? [...new Set([...source.filterIds, editor.value.id])]
          : source.filterIds.filter((id) => id !== editor.value.id),
      })));
    }
    setEditor(undefined);
    clearMetadata();
  };

  const removeAccount = (id: string) => {
    setAccounts((current) => current.filter((account) => account.id !== id));
    setSources((current) => current.filter((source) => source.accountId !== id));
  };
  const removeSource = (id: string) => setSources((current) =>
    current.filter((source) => source.id !== id));
  const removeFilter = (id: string) => {
    setFilters((current) => current.filter((filter) => filter.id !== id));
    setSources((current) => current.map((source) => ({
      ...source,
      filterIds: source.filterIds.filter((filterId) => filterId !== id),
    })));
  };

  return <section className="settings-section azure-settings">
    <div className="settings-copy">
      <span className="settings-icon"><CircleDot size={18} /></span>
      <div><h2>Azure DevOps ingestion</h2></div>
      <Tooltip content="Monitor matching Azure DevOps work items and synchronize linked incident state." placement="top">
        <span className="settings-info" tabIndex={0} aria-label="About Azure DevOps ingestion"><Info size={14} /></span>
      </Tooltip>
    </div>
    <nav className="email-settings-tabs" role="tablist" aria-label="Azure DevOps ingestion sections">
      {tabs.map((tab) => <button
        type="button"
        role="tab"
        key={tab.id}
        className={activeTab === tab.id ? "active" : ""}
        aria-selected={activeTab === tab.id}
        onClick={() => setActiveTab(tab.id)}
      >{tab.label}</button>)}
    </nav>

    <div className="email-settings-panel" hidden={activeTab !== "accounts"}>
      <AzureList
        empty="No Azure DevOps accounts configured."
        items={accounts.map((account) => ({
          id: account.id,
          title: account.label,
          detail: `dev.azure.com/${account.organization}`,
          state: credentialConnected(account, credentials) ? "connected" : "not connected",
          enabled: account.enabled,
          edit: () => setEditor({ kind: "account", value: account, pat: "" }),
          remove: () => removeAccount(account.id),
        }))}
      />
      <button type="button" className="button secondary" onClick={() => setEditor({
        kind: "account",
        value: newAccount(),
        pat: "",
      })}><Plus size={15} /> Add account</button>
    </div>

    <div className="email-settings-panel" hidden={activeTab !== "sources"}>
      <AzureList
        empty="No projects are being monitored."
        items={sources.map((source) => ({
          id: source.id,
          title: source.label,
          detail: `${accounts.find((account) => account.id === source.accountId)?.label ?? "Unknown account"} · ${source.project}`,
          state: value?.states.find((state) => state.sourceId === source.id)?.health.state ?? "unknown",
          enabled: source.enabled,
          edit: () => {
            setEditor({ kind: "source", value: source });
            void loadProjects(source.accountId);
            void loadSourceMetadata(source.accountId, source.project);
          },
          remove: () => removeSource(source.id),
        }))}
      />
      <button type="button" className="button secondary" disabled={!accounts.length} onClick={() => {
        setEditor({ kind: "source", value: newSource(accounts[0]!.id) });
        clearMetadata();
        void loadProjects(accounts[0]!.id);
      }}><Plus size={15} /> Add project monitor</button>
    </div>

    <div className="email-settings-panel" hidden={activeTab !== "filters"}>
      <AzureList
        empty="No routing filters configured."
        items={filters.map((filter) => ({
          id: filter.id,
          title: filter.label,
          detail: `${filter.environment === "production" ? "Production" : "Staging"} · ${filter.tags.length ? filter.tags.join(", ") : "No tag condition"} · ${filter.target.kind === "repository" ? filter.target.repositorySlug : filter.target.service}`,
          state: `${sources.filter((source) => source.filterIds.includes(filter.id)).length} projects`,
          enabled: filter.enabled,
          edit: () => {
            const sourceIds = sources.filter((source) => source.filterIds.includes(filter.id)).map((source) => source.id);
            setEditor({ kind: "filter", value: filter, sourceIds });
            void loadFilterMetadata(sourceIds);
          },
          remove: () => removeFilter(filter.id),
        }))}
      />
      <button type="button" className="button secondary" disabled={!repositories.length} onClick={() => {
        setEditor({ kind: "filter", value: newFilter(repositories[0]!.slug), sourceIds: [] });
        clearMetadata();
      }}><Plus size={15} /> Add routing filter</button>
    </div>

    <div className="email-settings-panel" hidden={activeTab !== "intake"}>
      <div className="azure-intake-list">
        {!value?.intakes.length && <div className="email-review-empty"><CheckCircle2 size={22} /><strong>No matched work items</strong></div>}
        {value?.intakes.map((intake) => <a className="azure-intake-row" key={intake.id} href={`/incidents/${encodeURIComponent(intake.incidentId)}`}>
          <span><strong>{intake.workItem.title}</strong><small>{intake.project} #{intake.workItem.id} · {intake.workItem.state}</small></span>
          <span className="azure-tags">{intake.workItem.tags.slice(0, 3).map((tag) => <em key={tag}>{tag}</em>)}</span>
        </a>)}
      </div>
    </div>

    <div className="email-settings-actions">
      <button type="button" className="button primary" disabled={!value || saving} onClick={() => void saveSettings()}>
        <Save size={15} /> Save Azure DevOps settings
      </button>
    </div>
    {editor?.kind === "account" && <AccountDrawer editor={editor} testing={testing} onChange={setEditor} onClose={() => setEditor(undefined)} onSave={() => void saveEditor()} />}
    {editor?.kind === "source" && <SourceDrawer
      editor={editor}
      accounts={accounts}
      projects={projects[editor.value.accountId] ?? []}
      metadata={metadata}
      loading={loadingProjects || loadingMetadata}
      onAccountChange={(accountId) => { void loadProjects(accountId); clearMetadata(); }}
      onProjectChange={(accountId, project) => void loadSourceMetadata(accountId, project)}
      onChange={setEditor}
      onClose={() => { setEditor(undefined); clearMetadata(); }}
      onSave={() => void saveEditor()}
    />}
    {editor?.kind === "filter" && <FilterDrawer
      editor={editor}
      sources={sources}
      repositories={repositories}
      metadata={metadata}
      loadingMetadata={loadingMetadata}
      onSourceIdsChange={(sourceIds) => void loadFilterMetadata(sourceIds)}
      onChange={setEditor}
      onClose={() => { setEditor(undefined); clearMetadata(); }}
      onSave={() => void saveEditor()}
    />}
  </section>;
}

function AzureList({ items, empty }: {
  items: Array<{ id: string; title: string; detail: string; state: string; enabled: boolean; edit(): void; remove(): void }>;
  empty: string;
}) {
  return <div className="data-list azure-list">
    {!items.length && <p className="empty-state email-list-empty">{empty}</p>}
    {items.map((item) => <div className="data-row azure-row" key={item.id}>
      <div className="email-item-copy"><strong>{item.title}</strong><small>{item.detail}</small></div>
      <div className="azure-row-state"><StateBadge state={item.enabled ? "enabled" : "disabled"} /><small>{item.state}</small></div>
      <div className="email-account-actions">
        <button type="button" className="button secondary" onClick={item.edit}><Pencil size={14} /> Edit</button>
        <button type="button" className="icon-button danger" aria-label={`Remove ${item.title}`} onClick={item.remove}><Trash2 size={14} /></button>
      </div>
    </div>)}
  </div>;
}

function AccountDrawer({ editor, testing, onChange, onClose, onSave }: {
  editor: Extract<Editor, { kind: "account" }>;
  testing: boolean;
  onChange(value: Editor): void;
  onClose(): void;
  onSave(): void;
}) {
  const value = editor.value;
  return <Drawer open title="Azure DevOps account" onClose={onClose}>
    <form className="drawer-form" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
      <div className="field-grid azure-account-form">
        <label>Account label<input required value={value.label} onChange={(event) => onChange({ ...editor, value: { ...value, label: event.target.value } })} /></label>
        <label>Organization<input required pattern={"[A-Za-z0-9][A-Za-z0-9.\\-]*"} value={value.organization} onChange={(event) => onChange({ ...editor, value: { ...value, organization: event.target.value } })} /></label>
        <label className="azure-full">
          <span className="credential-field-label">
            Personal access token
            {value.credentialId && <Tooltip content="A personal access token is already stored. Enter a new token only to replace it.">
              <span className="credential-stored-mark" tabIndex={0} aria-label="A personal access token is stored">*</span>
            </Tooltip>}
          </span>
          <input aria-label="Personal access token" type="password" required={!value.credentialId} autoComplete="new-password" value={editor.pat} onChange={(event) => onChange({ ...editor, pat: event.target.value })} />
        </label>
        <label className="settings-toggle settings-toggle-card"><input type="checkbox" checked={value.enabled} onChange={(event) => onChange({ ...editor, value: { ...value, enabled: event.target.checked } })} /><span><strong>Account enabled</strong></span></label>
      </div>
      <div className="drawer-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button type="submit" className="button primary" disabled={testing}>Save account</button></div>
    </form>
  </Drawer>;
}

function SourceDrawer({ editor, accounts, projects, metadata, loading, onAccountChange, onProjectChange, onChange, onClose, onSave }: {
  editor: Extract<Editor, { kind: "source" }>;
  accounts: AzureDevOpsAccount[];
  projects: Array<{ id: string; name: string }>;
  metadata: AzureDevOpsMetadataResponse;
  loading: boolean;
  onAccountChange(accountId: string): void;
  onProjectChange(accountId: string, project: string): void;
  onChange(value: Editor): void;
  onClose(): void;
  onSave(): void;
}) {
  const value = editor.value;
  const projectOptions = [...new Set([value.project, ...projects.map((project) => project.name)].filter(Boolean))];
  const workItemTypes = metadata.projects.find((project) => project.project === value.project)?.workItemTypes ?? [];
  return <Drawer open title="Project monitor" onClose={onClose}>
    <form className="drawer-form" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
      <div className="field-grid azure-source-form">
        <label className="azure-full">Monitor label<input required value={value.label} onChange={(event) => onChange({ ...editor, value: { ...value, label: event.target.value } })} /></label>
        <label>Account<select value={value.accountId} onChange={(event) => {
          const accountId = event.target.value;
          onChange({ ...editor, value: { ...value, accountId, project: "", outboundWorkItemType: "" } });
          onAccountChange(accountId);
        }}>{accounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}</select></label>
        <label>Project<select required disabled={loading && !projectOptions.length} value={value.project} onChange={(event) => {
          const project = event.target.value;
          onChange({ ...editor, value: { ...value, project, outboundWorkItemType: "" } });
          onProjectChange(value.accountId, project);
        }}><option value="">{loading ? "Loading projects…" : "Select project"}</option>{projectOptions.map((project) => <option key={project} value={project}>{project}</option>)}</select></label>
        <label>New work item type<select required disabled={loading && !workItemTypes.length} value={value.outboundWorkItemType} onChange={(event) => onChange({ ...editor, value: { ...value, outboundWorkItemType: event.target.value } })}><option value="">{loading ? "Loading types…" : "Select work item type"}</option>{value.outboundWorkItemType && !workItemTypes.some((type) => type.name === value.outboundWorkItemType) && <option value={value.outboundWorkItemType}>{value.outboundWorkItemType}</option>}{workItemTypes.map((type) => <option key={type.name} value={type.name}>{type.name}</option>)}</select></label>
        <label>Poll interval (seconds)<input type="number" min="5" max="86400" value={value.pollIntervalSeconds} onChange={(event) => onChange({ ...editor, value: { ...value, pollIntervalSeconds: Number(event.target.value) } })} /></label>
        <label className="settings-toggle settings-toggle-card"><input type="checkbox" checked={value.enabled} onChange={(event) => onChange({ ...editor, value: { ...value, enabled: event.target.checked } })} /><span><strong>Monitor enabled</strong></span></label>
      </div>
      <div className="drawer-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button type="submit" className="button primary">Save monitor</button></div>
    </form>
  </Drawer>;
}

function FilterDrawer({ editor, sources, repositories, metadata, loadingMetadata, onSourceIdsChange, onChange, onClose, onSave }: {
  editor: Extract<Editor, { kind: "filter" }>;
  sources: AzureDevOpsSource[];
  repositories: AzureDevOpsIngestionResponse["repositories"];
  metadata: AzureDevOpsMetadataResponse;
  loadingMetadata: boolean;
  onSourceIdsChange(sourceIds: string[]): void;
  onChange(value: Editor): void;
  onClose(): void;
  onSave(): void;
}) {
  const value = editor.value;
  const services = useMemo(() => [...new Set(repositories.flatMap((repository) => repository.associations.services))], [repositories]);
  const update = (next: Partial<AzureDevOpsFilter>) => onChange({ ...editor, value: { ...value, ...next } });
  const workItemTypes = [...new Set(metadata.projects.flatMap((project) => project.workItemTypes.map((type) => type.name)))].sort();
  const selectedTypes = new Set(value.workItemTypes);
  const states = [...new Set(metadata.projects.flatMap((project) => project.workItemTypes
    .filter((type) => !selectedTypes.size || selectedTypes.has(type.name))
    .flatMap((type) => type.states)))].sort();
  return <Drawer open title="Routing filter" onClose={onClose}>
    <form className="drawer-form" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
      <div className="field-grid azure-filter-form">
        <label className="azure-full">Filter label<input required value={value.label} onChange={(event) => update({ label: event.target.value })} /></label>
        <fieldset className="email-filter-mailboxes azure-full"><legend>Project monitors</legend>{sources.map((source) => <label className="settings-toggle" key={source.id}><input type="checkbox" checked={editor.sourceIds.includes(source.id)} onChange={(event) => {
          const sourceIds = event.target.checked ? [...editor.sourceIds, source.id] : editor.sourceIds.filter((id) => id !== source.id);
          onChange({ ...editor, sourceIds });
          onSourceIdsChange(sourceIds);
        }} /><span>{source.label}</span></label>)}</fieldset>
        <label>Tags<textarea rows={3} value={value.tags.join("\n")} onChange={(event) => update({ tags: lines(event.target.value) })} /></label>
        <MetadataMultiSelect id="azure-assignees" label="Assigned users" values={value.assignees} options={metadata.users.map((user) => ({ value: user.identity, label: `${user.displayName} · ${user.identity}` }))} loading={loadingMetadata} ready={editor.sourceIds.length > 0} onChange={(assignees) => update({ assignees })} />
        <MetadataMultiSelect id="azure-work-item-types" label="Work item types" values={value.workItemTypes} options={workItemTypes.map((type) => ({ value: type, label: type }))} loading={loadingMetadata} ready={editor.sourceIds.length > 0} onChange={(next) => update({ workItemTypes: next })} />
        <MetadataMultiSelect id="azure-statuses" label="Statuses" values={value.states} options={states.map((state) => ({ value: state, label: state }))} loading={loadingMetadata} ready={editor.sourceIds.length > 0} onChange={(next) => update({ states: next })} />
        <label className="azure-full">Title regex<input value={value.titlePattern ?? ""} onChange={(event) => update({ titlePattern: event.target.value || undefined })} /></label>
        <label className="azure-full">Body regex<textarea rows={4} value={value.bodyPattern ?? ""} onChange={(event) => update({ bodyPattern: event.target.value || undefined })} /></label>
        <label>Environment<select value={value.environment} onChange={(event) => update({ environment: event.target.value as AzureDevOpsFilter["environment"] })}><option value="production">Production</option><option value="staging">Staging</option></select></label>
        <label className="settings-toggle settings-toggle-card"><input type="checkbox" checked={value.enabled} onChange={(event) => update({ enabled: event.target.checked })} /><span><strong>Filter enabled</strong></span></label>
        <label>Target kind<select value={value.target.kind} onChange={(event) => update({ target: event.target.value === "service" ? { kind: "service", service: services[0] ?? "" } : { kind: "repository", repositorySlug: repositories[0]?.slug ?? "" } })}><option value="repository">Repository</option><option value="service">Service association</option></select></label>
        <label>{value.target.kind === "repository" ? "Repository" : "Service association"}<select required value={value.target.kind === "repository" ? value.target.repositorySlug : value.target.service} onChange={(event) => update({ target: value.target.kind === "repository" ? { kind: "repository", repositorySlug: event.target.value } : { kind: "service", service: event.target.value } })}>{(value.target.kind === "repository" ? repositories.map((repository) => repository.slug) : services).map((entry) => <option key={entry} value={entry}>{entry}</option>)}</select></label>
      </div>
      <div className="drawer-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button type="submit" className="button primary">Save filter</button></div>
    </form>
  </Drawer>;
}

function MetadataMultiSelect({ id, label, values, options, loading, ready, onChange }: {
  id: string;
  label: string;
  values: string[];
  options: Array<{ value: string; label: string }>;
  loading: boolean;
  ready: boolean;
  onChange(values: string[]): void;
}) {
  const available = options.filter((option) => !values.includes(option.value));
  return <div className="azure-metadata-field">
    <label htmlFor={id}>{label}</label>
    <select id={id} value="" disabled={loading || !ready || !available.length} onChange={(event) => {
      if (event.target.value) onChange([...values, event.target.value]);
    }}>
      <option value="">{loading ? "Loading…" : !ready ? "Select a project monitor first" : available.length ? `Add ${label.toLocaleLowerCase()}` : "No more options"}</option>
      {available.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
    {!!values.length && <div className="azure-selected-values">{values.map((value) => <button
      type="button"
      className="azure-selected-value"
      key={value}
      aria-label={`Remove ${value}`}
      onClick={() => onChange(values.filter((candidate) => candidate !== value))}
    ><span>{options.find((option) => option.value === value)?.label ?? value}</span><X size={14} /></button>)}</div>}
  </div>;
}

function mergeMetadata(responses: readonly AzureDevOpsMetadataResponse[]): AzureDevOpsMetadataResponse {
  const users = new Map<string, { displayName: string; identity: string }>();
  for (const user of responses.flatMap((response) => response.users)) users.set(user.identity.toLocaleLowerCase(), user);
  return {
    users: [...users.values()].sort((left, right) => left.displayName.localeCompare(right.displayName)),
    projects: responses.flatMap((response) => response.projects),
  };
}

function newAccount(): AzureDevOpsAccount {
  const id = `azure_devops_account_${crypto.randomUUID()}`;
  return { id, label: "", organization: "", providerRegistrationId: `prg_azure_devops_${crypto.randomUUID()}`, enabled: true };
}

function newSource(accountId: string): AzureDevOpsSource {
  return {
    id: `azure_devops_source_${crypto.randomUUID()}`,
    label: "",
    accountId,
    project: "",
    filterIds: [],
    outboundWorkItemType: "Issue",
    stateMapping: { open: "New", active: "Active", blocked: "Active", closed: "Closed" },
    pollIntervalSeconds: 60,
    enabled: true,
  };
}

function newFilter(repositorySlug: string): AzureDevOpsFilter {
  return {
    id: `azure_devops_filter_${crypto.randomUUID()}`,
    label: "",
    enabled: true,
    environment: "production",
    workItemTypes: [],
    states: [],
    assignees: [],
    tags: ["faultline"],
    target: { kind: "repository", repositorySlug },
  };
}

function credentialIdFor(accountId: string): string {
  return `azure_devops_credential_${accountId.replace(/^azure_devops_account_/u, "").slice(0, 120)}`;
}

function credentialConnected(account: AzureDevOpsAccount, credentials: AzureDevOpsIngestionResponse["credentials"]): boolean {
  return Boolean(account.credentialId && credentials.some((credential) =>
    credential.id === account.credentialId && !credential.revokedAt));
}

function replaceById<T extends { id: string }>(values: readonly T[], value: T): T[] {
  return values.some((item) => item.id === value.id)
    ? values.map((item) => item.id === value.id ? value : item)
    : [...values, value];
}

function lines(value: string): string[] {
  return [...new Set(value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean))];
}
