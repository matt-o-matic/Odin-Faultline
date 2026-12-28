import { GripVertical, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import type { EmailAccountConfig, EmailFilter } from "@faultline/contracts";
import type { EmailIngestionResponse } from "../../api.js";
import { Tooltip } from "../../components/overlays.js";
import { StateBadge } from "../../components/ui.js";
import {
  EmailFilterDrawer,
  MailboxDrawer,
  type ConfiguredRepository,
  type EmailDrawerMode,
  type ImapCredentialDraft,
  isEmailCredentialConnected,
} from "./EmailIngestionDrawers.js";

export { isEmailCredentialConnected };

interface AccountListProps {
  accounts: EmailAccountConfig[];
  credentials: EmailIngestionResponse["credentials"];
  states: EmailIngestionResponse["states"];
  canManage: boolean;
  onReorder(fromIndex: number, toIndex: number): void;
  onSave(account: EmailAccountConfig, credential?: ImapCredentialDraft): void | Promise<boolean | void>;
  onConnectOAuth(account: EmailAccountConfig): void;
  onTestConnection(id: string): void;
  onRevokeConnection(id: string): void;
  testingCredentialId?: string;
  savingAccountId?: string;
  onRemove(id: string): void;
  onAdd(): EmailAccountConfig;
}

function ReorderHandle({
  label,
  index,
  itemCount,
  canManage,
  onReorder,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  pointerDragging,
}: {
  label: string;
  index: number;
  itemCount: number;
  canManage: boolean;
  onReorder(fromIndex: number, toIndex: number): void;
  onPointerDown(event: React.PointerEvent<HTMLButtonElement>): void;
  onPointerMove(event: React.PointerEvent<HTMLButtonElement>): void;
  onPointerUp(): void;
  onPointerCancel(): void;
  pointerDragging: boolean;
}) {
  return (
    <Tooltip content="Drag to reorder. Use Arrow Up or Arrow Down when focused." placement="top">
      <button
        type="button"
        className={`icon-button email-reorder-handle${pointerDragging ? " email-reorder-active" : ""}`}
        aria-label={`Reorder ${label}`}
        disabled={!canManage || itemCount < 2}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          const destination = event.key === "ArrowUp" ? index - 1 : index + 1;
          if (destination >= 0 && destination < itemCount) onReorder(index, destination);
        }}
      >
        <GripVertical size={16} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

interface PointerReorderState {
  fromIndex: number;
  toIndex: number;
}

function pointerTargetIndex(event: React.PointerEvent<HTMLElement>): number | undefined {
  if (typeof document.elementFromPoint !== "function") return undefined;
  const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-email-reorder-index]");
  const index = row?.dataset.emailReorderIndex;
  if (index === undefined) return undefined;
  const parsed = Number(index);
  return Number.isInteger(parsed) ? parsed : undefined;
}

export function EmailAccountList({
  accounts,
  credentials,
  states,
  canManage,
  onReorder,
  onSave,
  onConnectOAuth,
  onTestConnection,
  onRevokeConnection,
  testingCredentialId,
  savingAccountId,
  onRemove,
  onAdd,
}: AccountListProps) {
  const [editing, setEditing] = useState<EmailAccountConfig>();
  const [editingMode, setEditingMode] = useState<EmailDrawerMode>();
  const [imapDraft, setImapDraft] = useState<ImapCredentialDraft>();
  const [draggedIndex, setDraggedIndex] = useState<number>();
  const [pointerDrag, setPointerDrag] = useState<PointerReorderState>();
  const [dropTargetIndex, setDropTargetIndex] = useState<number>();
  const close = () => {
    setEditing(undefined);
    setEditingMode(undefined);
    setImapDraft(undefined);
  };
  const open = (account: EmailAccountConfig, mode: EmailDrawerMode) => {
    const credential = account.credentialId
      ? credentials.find((candidate) => candidate.id === account.credentialId)
      : undefined;
    setEditing(account);
    setEditingMode(mode);
    setImapDraft({ identity: credential?.identity ?? "", secret: "" });
  };
  const save = async () => {
    if (!editing) return;
    const credential = editing.adapterId === "imap" ? imapDraft : undefined;
    if (editing.adapterId === "imap") {
      const stored = editing.credentialId
        ? credentials.find((candidate) => candidate.id === editing.credentialId)
        : undefined;
      if (!credential?.identity.trim() || (!stored && !credential.secret)) return;
      if (stored && credential.identity.trim() !== stored.identity && !credential.secret) return;
    }
    const result = await onSave(editing, credential);
    if (result !== false) close();
  };
  const pointerDown = (event: React.PointerEvent<HTMLButtonElement>, index: number) => {
    if (!canManage || accounts.length < 2) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setPointerDrag({ fromIndex: index, toIndex: index });
    setDraggedIndex(index);
    setDropTargetIndex(index);
  };
  const pointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!pointerDrag) return;
    event.preventDefault();
    const target = pointerTargetIndex(event);
    if (target === undefined || target < 0 || target >= accounts.length) return;
    setPointerDrag((current) => current ? { ...current, toIndex: target } : current);
    setDropTargetIndex(target);
  };
  const pointerUp = () => {
    if (!pointerDrag) return;
    if (pointerDrag.fromIndex !== pointerDrag.toIndex) onReorder(pointerDrag.fromIndex, pointerDrag.toIndex);
    setPointerDrag(undefined);
    setDraggedIndex(undefined);
    setDropTargetIndex(undefined);
  };
  const pointerCancel = () => {
    setPointerDrag(undefined);
    setDraggedIndex(undefined);
    setDropTargetIndex(undefined);
  };
  return (
    <>
      <h3>Mailbox accounts</h3>
      <div className="data-list">
        {accounts.length === 0 ? (
          <p className="empty-state email-list-empty">No mailboxes configured. Add a mailbox to start read-only polling.</p>
        ) : accounts.map((account, index) => {
          const health = states.find((state) => state.accountId === account.id)?.health;
          const accountCredential = account.credentialId
            ? credentials.find((credential) => credential.id === account.credentialId)
            : undefined;
          const connectedCredential = isEmailCredentialConnected(accountCredential) ? accountCredential : undefined;
          return (
            <div
              className={`data-row email-account-row${draggedIndex === index ? " email-row-dragging" : ""}${dropTargetIndex === index && draggedIndex !== index ? " email-row-drop-target" : ""}`}
              key={account.id}
              data-email-reorder-index={index}
            >
              <div className="email-item-summary">
                <ReorderHandle
                  label={account.label}
                  index={index}
                  itemCount={accounts.length}
                  canManage={canManage}
                  onReorder={onReorder}
                  onPointerDown={(event) => pointerDown(event, index)}
                  onPointerMove={pointerMove}
                  onPointerUp={pointerUp}
                  onPointerCancel={pointerCancel}
                  pointerDragging={pointerDrag?.fromIndex === index}
                />
                <div className="email-item-copy">
                  <strong>{account.label}</strong>
                  <small>{account.adapterId === "imap"
                    ? `${account.host}:${account.port}/${account.folder}`
                    : account.adapterId === "gmail"
                      ? `${connectedCredential?.identity ?? "Not connected"} · ${account.labelId}`
                      : `${account.mailbox} · ${account.folderId}`}</small>
                </div>
                <div className="email-item-status"><StateBadge state={account.enabled ? "enabled" : "disabled"} /><small>Health: {health?.state ?? "unknown"}</small></div>
              </div>
              <div className="email-account-actions">
                <button type="button" className="button secondary" disabled={!canManage} onClick={() => open(account, "edit")}><Pencil size={15} aria-hidden="true" /> Edit</button>
                <button type="button" className="icon-button danger" aria-label="Remove account" disabled={!canManage} onClick={() => onRemove(account.id)}><Trash2 size={14} /></button>
              </div>
            </div>
          );
        })}
      </div>
      {canManage && <button type="button" className="button secondary" onClick={() => open(onAdd(), "add")}><Plus size={15} /> Add mailbox</button>}
      {editing && editingMode && <MailboxDrawer
        account={editing}
        mode={editingMode}
        credentials={credentials}
        canManage={canManage}
        imapDraft={imapDraft}
        onImapDraftChange={setImapDraft}
        onClose={close}
        onSave={save}
        onChange={setEditing}
        onConnectOAuth={onConnectOAuth}
        onTestConnection={onTestConnection}
        onRevokeConnection={onRevokeConnection}
        testingCredentialId={testingCredentialId}
        saving={savingAccountId === editing.id}
      />}
    </>
  );
}

interface FilterListProps {
  filters: EmailFilter[];
  accounts: EmailAccountConfig[];
  repositories?: ConfiguredRepository[];
  canManage: boolean;
  onReorder(fromIndex: number, toIndex: number): void;
  onSave(filter: EmailFilter, assignedAccountIds: readonly string[]): void | Promise<boolean | void>;
  onRemove(id: string): void;
  onAdd(): EmailFilter;
}

export function EmailFilterList({
  filters,
  accounts,
  repositories = [],
  canManage,
  onReorder,
  onSave,
  onRemove,
  onAdd,
}: FilterListProps) {
  const [editing, setEditing] = useState<EmailFilter>();
  const [editingMode, setEditingMode] = useState<EmailDrawerMode>();
  const [legacyTarget, setLegacyTarget] = useState<EmailFilter["target"]>();
  const [assignedAccountIds, setAssignedAccountIds] = useState<string[]>([]);
  const [draggedIndex, setDraggedIndex] = useState<number>();
  const [pointerDrag, setPointerDrag] = useState<PointerReorderState>();
  const [dropTargetIndex, setDropTargetIndex] = useState<number>();
  const close = () => {
    setEditing(undefined);
    setEditingMode(undefined);
    setLegacyTarget(undefined);
    setAssignedAccountIds([]);
  };
  const save = async (filter: EmailFilter, accountIds: readonly string[]) => {
    const result = await onSave(filter, accountIds);
    if (result !== false) close();
  };
  const pointerDown = (event: React.PointerEvent<HTMLButtonElement>, index: number) => {
    if (!canManage || filters.length < 2) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setPointerDrag({ fromIndex: index, toIndex: index });
    setDraggedIndex(index);
    setDropTargetIndex(index);
  };
  const pointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!pointerDrag) return;
    event.preventDefault();
    const target = pointerTargetIndex(event);
    if (target === undefined || target < 0 || target >= filters.length) return;
    setPointerDrag((current) => current ? { ...current, toIndex: target } : current);
    setDropTargetIndex(target);
  };
  const pointerUp = () => {
    if (!pointerDrag) return;
    if (pointerDrag.fromIndex !== pointerDrag.toIndex) onReorder(pointerDrag.fromIndex, pointerDrag.toIndex);
    setPointerDrag(undefined);
    setDraggedIndex(undefined);
    setDropTargetIndex(undefined);
  };
  const pointerCancel = () => {
    setPointerDrag(undefined);
    setDraggedIndex(undefined);
    setDropTargetIndex(undefined);
  };
  return (
    <>
      <h3>Routing filters</h3>
      <div className="data-list">
        {filters.length === 0 ? (
          <p className="empty-state email-list-empty">No routing filters configured. Add a filter to route matching messages.</p>
        ) : filters.map((filter, index) => (
          <div className={`data-row email-filter-row${draggedIndex === index ? " email-row-dragging" : ""}${dropTargetIndex === index && draggedIndex !== index ? " email-row-drop-target" : ""}`} key={filter.id} data-email-reorder-index={index}>
            <div className="email-item-summary">
              <ReorderHandle
                label={filter.label}
                index={index}
                itemCount={filters.length}
                canManage={canManage}
                onReorder={onReorder}
                onPointerDown={(event) => pointerDown(event, index)}
                onPointerMove={pointerMove}
                onPointerUp={pointerUp}
                onPointerCancel={pointerCancel}
                pointerDragging={pointerDrag?.fromIndex === index}
              />
              <div className="email-item-copy"><strong>{filter.label}</strong><small>{filter.target.kind === "repository" ? `Repository · ${filter.target.repositorySlug}` : `Service · ${filter.target.service}`}</small><small>{mailboxAssignmentLabel(accounts, filter.id)}</small></div>
              <div className="email-item-status"><StateBadge state={filter.enabled ? "enabled" : "disabled"} /><small>{filter.recipientPattern ? "Legacy recipient regex · migrate" : (filter.senderPatterns?.length ?? 0) + (filter.recipientPatterns?.length ?? 0) > 0 ? "Email pattern list set" : "Subject/body rule"}</small></div>
            </div>
            <div className="email-filter-actions">
              <button type="button" className="button secondary" disabled={!canManage} onClick={() => { setEditingMode("edit"); setLegacyTarget(filter.target); setAssignedAccountIds(accounts.filter((account) => account.filterIds.includes(filter.id)).map((account) => account.id)); setEditing(filter); }}><Pencil size={15} aria-hidden="true" /> Edit</button>
              <button type="button" className="icon-button danger" aria-label="Remove filter" disabled={!canManage} onClick={() => onRemove(filter.id)}><Trash2 size={14} /></button>
            </div>
          </div>
        ))}
      </div>
      {canManage && <button type="button" className="button secondary" onClick={() => { setEditingMode("add"); setLegacyTarget(undefined); setAssignedAccountIds(accounts.length === 1 ? [accounts[0]!.id] : []); setEditing(onAdd()); }}><Plus size={15} /> Add filter</button>}
      {editing && editingMode && <EmailFilterDrawer
        filter={editing}
        mode={editingMode}
        repositories={repositories}
        accounts={accounts}
        assignedAccountIds={assignedAccountIds}
        legacyTarget={legacyTarget}
        canManage={canManage}
        onClose={close}
        onSave={save}
        onChange={setEditing}
        onAssignedAccountIdsChange={setAssignedAccountIds}
      />}
    </>
  );
}

function mailboxAssignmentLabel(accounts: readonly EmailAccountConfig[], filterId: string): string {
  const labels = accounts.filter((account) => account.filterIds.includes(filterId)).map((account) => account.label);
  return labels.length ? `Mailboxes · ${labels.join(", ")}` : "No mailbox assigned";
}
