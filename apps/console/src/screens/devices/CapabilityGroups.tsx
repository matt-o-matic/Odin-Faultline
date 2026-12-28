import type { AgentCapability } from "@faultline/contracts";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";

/**
 * A station advertises two dozen capabilities across a handful of
 * namespaces. Grouping them by the leading segment keeps the enabled set
 * legible without hiding any individual choice: every group reports its
 * own enabled count and can be switched wholesale.
 */
export function capabilityNamespace(capabilityId: string): string {
  return capabilityId.split(".")[0] ?? capabilityId;
}

export function groupCapabilities(
  capabilities: readonly AgentCapability[],
): Array<{ namespace: string; capabilities: AgentCapability[] }> {
  const groups = new Map<string, AgentCapability[]>();
  for (const capability of capabilities) {
    const namespace = capabilityNamespace(capability.id);
    groups.set(namespace, [...(groups.get(namespace) ?? []), capability]);
  }
  return [...groups.entries()]
    .map(([namespace, members]) => ({ namespace, capabilities: members }))
    .sort((left, right) => left.namespace.localeCompare(right.namespace));
}

/**
 * An empty enabled list means "every advertised capability", which is the
 * state a station starts in. Turning one off has to materialize the full
 * list first, otherwise the empty list would keep meaning "all".
 */
export function capabilityEnabled(
  capabilityId: string,
  enabled: readonly string[],
): boolean {
  return enabled.length === 0 || enabled.includes(capabilityId);
}

export function CapabilityGroups({
  capabilities,
  enabled,
  onChange,
}: {
  capabilities: readonly AgentCapability[];
  enabled: readonly string[];
  onChange(next: string[]): void;
}) {
  const groups = groupCapabilities(capabilities);
  const [expanded, setExpanded] = useState<readonly string[]>([]);
  const allIds = capabilities.map((capability) => capability.id);
  const isEnabled = (id: string) => capabilityEnabled(id, enabled);
  const setEnabled = (ids: readonly string[], value: boolean) => {
    const current = new Set(enabled.length === 0 ? allIds : enabled);
    for (const id of ids) {
      if (value) current.add(id);
      else current.delete(id);
    }
    onChange(allIds.filter((id) => current.has(id)));
  };

  return (
    <div className="capability-groups">
      {groups.map((group) => {
        const ids = group.capabilities.map((capability) => capability.id);
        const enabledCount = ids.filter(isEnabled).length;
        const open = expanded.includes(group.namespace);
        const panelId = `capability-group-${group.namespace}`;
        return (
          <div className="capability-group" key={group.namespace}>
            <div className="capability-group-header">
              <button
                type="button"
                className="capability-group-toggle"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setExpanded(open
                  ? expanded.filter((name) => name !== group.namespace)
                  : [...expanded, group.namespace])}
              >
                {open
                  ? <ChevronDown size={15} aria-hidden="true" />
                  : <ChevronRight size={15} aria-hidden="true" />}
                <strong>{group.namespace}</strong>
                <small>
                  {enabledCount} of {ids.length} enabled
                </small>
              </button>
              <div className="capability-group-actions">
                <button
                  type="button"
                  className="button subtle"
                  disabled={enabledCount === ids.length}
                  onClick={() => setEnabled(ids, true)}
                >
                  All
                </button>
                <button
                  type="button"
                  className="button subtle"
                  disabled={enabledCount === 0}
                  onClick={() => setEnabled(ids, false)}
                >
                  None
                </button>
              </div>
            </div>
            <div className="binding-list" id={panelId} hidden={!open}>
              {group.capabilities.map((capability) => (
                <label className="binding-choice" key={capability.id}>
                  <input
                    type="checkbox"
                    checked={isEnabled(capability.id)}
                    onChange={() => setEnabled(
                      [capability.id],
                      !isEnabled(capability.id),
                    )}
                  />
                  <span>
                    <strong>{capability.id}</strong>
                    <small>Advertised v{capability.version}</small>
                  </span>
                </label>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
