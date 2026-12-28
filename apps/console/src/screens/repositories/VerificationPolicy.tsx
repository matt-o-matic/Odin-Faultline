import { Info, Plus } from "lucide-react";
import { useId } from "react";
import { Tooltip } from "../../components/overlays.js";
import {
  appendCommand,
  commandValidationError,
} from "./repository-associations.js";

export interface VerificationPolicyProps {
  focusedPaths: string;
  focusedCommands: string;
  fullCommands: string;
  setupDocs: string;
  onFocusedPaths(value: string): void;
  onFocusedCommands(value: string): void;
  onFullCommands(value: string): void;
  onSetupDocs(value: string): void;
}

export function VerificationPolicy(props: VerificationPolicyProps) {
  const focusedError = commandValidationError(props.focusedCommands);
  const fullError = commandValidationError(props.fullCommands);

  return (
    <section className="detail-section repository-form-section">
      <h3>Verification policy</h3>
      <TextAreaField
        label="Focused path patterns"
        help="Focused commands run when at least one changed file matches one of these administrator-configured glob patterns."
        value={props.focusedPaths}
        onChange={props.onFocusedPaths}
        placeholder={"src/payments/**\ntests/payments/**"}
      />
      <CommandField
        label="Focused commands"
        help="Enter one command per line, such as npm test -- payments. Faultline parses each line into an argument array and never invokes a shell. Quoted arguments and existing JSON argument arrays remain supported."
        value={props.focusedCommands}
        onChange={props.onFocusedCommands}
        placeholder="npm test -- payments"
        error={focusedError}
      />
      <CommandField
        label="Full-suite commands"
        help="Optional commands to run when no focused command matches. If none are configured, Faultline records the model's verification and continues."
        value={props.fullCommands}
        onChange={props.onFullCommands}
        placeholder="npm test"
        error={fullError}
        suggestions={[
          ["npm", "test"],
          ["npm", "run", "check"],
          ["npm", "run", "ci"],
          ["pnpm", "test"],
          ["yarn", "test"],
        ]}
      />
      <TextAreaField
        label="Repository instruction files"
        help="Faultline includes these trusted repository documents when preparing the coding session."
        value={props.setupDocs}
        onChange={props.onSetupDocs}
      />
    </section>
  );
}

function TextAreaField({
  label,
  help,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  help: string;
  value: string;
  onChange(value: string): void;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <div className="dialog-field">
      <FieldLabel id={id} label={label} help={help} />
      <textarea
        id={id}
        rows={3}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
    </div>
  );
}

function CommandField({
  label,
  help,
  value,
  onChange,
  placeholder,
  error,
  suggestions = [],
}: {
  label: string;
  help: string;
  value: string;
  onChange(value: string): void;
  placeholder: string;
  error?: string;
  suggestions?: string[][];
}) {
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div className="dialog-field">
      <FieldLabel id={id} label={label} help={help} />
      <textarea
        id={id}
        rows={3}
        value={value}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
      {error && <span id={errorId} className="field-error">{error}</span>}
      {suggestions.length > 0 && (
        <div className="command-suggestion-group">
          <span>Common package scripts</span>
          <div className="command-suggestions" aria-label={`${label} suggestions`}>
            {suggestions.map((command) => {
              const display = command.join(" ");
              return (
                <button
                  key={display}
                  type="button"
                  onClick={() => onChange(appendCommand(value, command))}
                >
                  <Plus size={13} aria-hidden="true" />
                  {display}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function FieldLabel({
  id,
  label,
  help,
}: {
  id: string;
  label: string;
  help: string;
}) {
  return (
    <span className="field-label">
      <label htmlFor={id}>{label}</label>
      <Tooltip content={help} placement="top">
        <button
          className="field-help"
          type="button"
          aria-label={`About ${label}`}
        >
          <Info size={14} aria-hidden="true" />
        </button>
      </Tooltip>
    </span>
  );
}
