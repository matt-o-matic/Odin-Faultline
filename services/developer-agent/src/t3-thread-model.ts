import type { T3SessionReference } from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import type { T3Transport } from "./t3-client.js";

const REASONING_OPTION_IDS = ["reasoningEffort", "reasoning_effort", "reasoning-effort", "effort"];

async function threadProvider(transport: T3Transport, threadId: string) {
  const { projection: { thread } } = await transport.getThread(threadId);
  const config = await transport.getServerConfig();
  const provider = config.providers.find((item) => item.instanceId === thread.modelSelection?.instanceId);
  if (!provider) throw new Error("The thread's provider is unavailable in T3.");
  return { thread, provider };
}

/** The models an operator may switch a retained thread to, within its provider. */
export async function t3ThreadModelOptions(transport: T3Transport, threadId: string) {
  const { thread, provider } = await threadProvider(transport, threadId);
  return {
    providerId: provider.instanceId, current: thread.modelSelection,
    models: provider.models.filter((model) => !provider.requiresNewThreadForModelChange
      || model.slug === thread.modelSelection?.model).map((model) => {
      const effort = model.optionDescriptors.find((option) => REASONING_OPTION_IDS.includes(option.id));
      return { modelId: model.slug, displayName: model.name,
        reasoningEfforts: effort?.options.map((option) => option.id) ?? [],
        defaultReasoningEffort: effort?.options.find((option) => option.isDefault)?.id };
    }),
  };
}

/** Switches a retained thread's model and returns the session's new route identity. */
export async function setT3ThreadModel(
  transport: T3Transport,
  session: T3SessionReference,
  selection: { modelId: string; reasoningEffort?: string },
): Promise<T3SessionReference> {
  const { thread, provider } = await threadProvider(transport, session.threadId);
  const model = provider.models.find((candidate) => candidate.slug === selection.modelId);
  if (!model || (provider.requiresNewThreadForModelChange && model.slug !== thread.modelSelection?.model)) {
    throw new Error("T3 does not offer this model for the thread's provider.");
  }
  const effortOption = model.optionDescriptors.find((option) => REASONING_OPTION_IDS.includes(option.id));
  const effort = selection.reasoningEffort ?? effortOption?.options.find((option) => option.isDefault)?.id;
  await transport.dispatch({
    type: "thread.model-selection.set", commandId: `faultline_t3_${randomUUID()}`,
    threadId: session.threadId,
    modelSelection: {
      instanceId: provider.instanceId, model: selection.modelId,
      options: effortOption && effort ? [{ id: effortOption.id, value: effort }] : [],
    },
  });
  return { ...session, accountId: provider.instanceId, modelId: selection.modelId,
    reasoningEffort: effort, modelOptions: effortOption && effort ? [{ id: effortOption.id, value: effort }] : [],
    routeSelectionId: `route_${randomUUID()}` };
}
