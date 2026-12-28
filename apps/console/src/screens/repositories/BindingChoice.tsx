import type { ReactNode } from "react";

export function BindingChoice({
  checked,
  label,
  labelAccessory,
  detail,
  owner,
  icon,
  onChange,
}: {
  checked: boolean;
  label: string;
  /** A control beside the label, such as a link that opens the bound item. */
  labelAccessory?: ReactNode;
  detail: string;
  owner?: string;
  icon: ReactNode;
  onChange(): void;
}) {
  return (
    <label className="binding-choice">
      <input type="checkbox" checked={checked} onChange={onChange} />
      <span className="binding-icon">{icon}</span>
      <span>
        {labelAccessory
          ? <span className="binding-choice-label"><strong>{label}</strong>{labelAccessory}</span>
          : <strong>{label}</strong>}
        <small title={detail}>{detail}</small>
        {owner && (
          <em>Currently mapped to {owner}; saving will transfer it.</em>
        )}
      </span>
    </label>
  );
}
