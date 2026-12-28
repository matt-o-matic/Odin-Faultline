import { T3ThreadModelOptionsSchema, type T3ThreadModelOptions, type CommandRecord, type InvestigationJob } from "@faultline/contracts";
import { useEffect, useState } from "react";
import { request } from "../../api.js";
import { Dialog } from "../../components/Dialog.js";
import { withApiActivity, waitForApiPoll } from "../../api-activity.js";

async function threadModelCommand(runId: string, selection: { modelId?: string; reasoningEffort?: string }, signal: AbortSignal) {
  return withApiActivity(async (signal) => {
    const { commandId } = await request<{ commandId: string }>(`/api/jobs/${encodeURIComponent(runId)}/model`, {
      method: "POST", body: JSON.stringify(selection), signal,
    });
    while (!signal.aborted) {
      const command = await request<CommandRecord>(`/api/commands/${encodeURIComponent(commandId)}`, { signal });
      if (command.state === "succeeded") return command.result;
      if (["failed", "rejected", "expired", "dead-letter", "cancelled"].includes(command.state)) {
        throw new Error(command.message ?? "T3 could not complete the request.");
      }
      await waitForApiPoll(signal);
    }
    signal.throwIfAborted();
  }, { signal });
}

export function ThreadModelControl({ run }: { run: InvestigationJob }) {
  const session = run.t3Sessions?.find((item) => item.threadId === run.t3ThreadId);
  const [open, setOpen] = useState(false);
  const [modelId, setModelId] = useState("");
  const [effort, setEffort] = useState("");
  const [options, setOptions] = useState<T3ThreadModelOptions>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setOptions(undefined); setError(undefined);
    void threadModelCommand(run.id, {}, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      const value = T3ThreadModelOptionsSchema.parse(result);
      setOptions(value); setModelId(value.current?.model ?? session?.modelId ?? "");
      const currentEffort = value.current?.options?.find((item) =>
        ["reasoningEffort", "reasoning_effort", "reasoning-effort", "effort"].includes(item.id))?.value;
      setEffort(typeof currentEffort === "string" ? currentEffort : "");
    }).catch((caught: Error) => {
      if (controller.signal.aborted) return;
      if (caught.name === "AbortError") setOpen(false);
      else setError(caught.message);
    });
    return () => controller.abort();
  }, [open, run.id]);
  const model = options?.models.find((item) => item.modelId === modelId);
  const apply = async () => {
    setBusy(true); setError(undefined);
    try {
      await threadModelCommand(run.id, { modelId, ...(effort ? { reasoningEffort: effort } : {}) }, AbortSignal.timeout(90_000));
      setOpen(false);
    } catch (caught) {
      if (!(caught instanceof Error && caught.name === "AbortError")) setError(caught instanceof Error ? caught.message : "The model could not be updated.");
    } finally { setBusy(false); }
  };
  return <>
    <button className="button secondary" onClick={() => setOpen(true)} aria-label="Change thread model">
      {session?.modelId ?? "Change model"}
    </button>
    {open && <Dialog open={open} title="Change model" description="Applies to the next turn in this thread." onClose={() => { if (!busy) setOpen(false); }}>
      <label className="dialog-field">Model
        <select value={modelId} disabled={busy || !options} onChange={(event) => {
          setModelId(event.target.value); setEffort("");
        }}>
          {!model && <option value={modelId}>{modelId || "Select model"}</option>}
          {options?.models.map((item) => <option key={item.modelId} value={item.modelId}>{item.displayName ?? item.modelId}</option>)}
        </select>
      </label>
      {Boolean(model?.reasoningEfforts.length) && <label className="dialog-field">Reasoning
        <select value={effort} disabled={busy} onChange={(event) => setEffort(event.target.value)}>
          <option value="">Default{model?.defaultReasoningEffort ? ` (${model.defaultReasoningEffort})` : ""}</option>
          {model?.reasoningEfforts.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button className="button primary" disabled={busy || !model} onClick={() => void apply()}>Apply</button></div>
    </Dialog>}
  </>;
}
