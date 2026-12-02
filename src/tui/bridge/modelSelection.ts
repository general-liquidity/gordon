import type { SessionRuntime } from "../../runtime/session/SessionRuntime.ts";
import { loadConfig, saveConfig } from "../../infra/storage/config/config.ts";

/** Record the actual local operator selection, not a fictional provider session transition. */
export async function applyTuiModelSelection(
  selection: { provider: string; model?: string },
  runtime?: SessionRuntime | null,
  accountRef?: string,
): Promise<string> {
  const config = await loadConfig();
  const previous = config.modelConfig;
  await saveConfig({ ...config, modelConfig: { ...previous, ...selection, model: selection.model } });
  process.env.GORDON_PROVIDER = selection.provider;
  if (selection.model) process.env.GORDON_MODEL = selection.model;
  else delete process.env.GORDON_MODEL;

  // A model change does not authorize an old plan for a new invocation.
  const changed = previous?.provider !== selection.provider || previous?.model !== selection.model;
  if (changed) runtime?.expireTransientApprovals("The model selection changed. Request fresh approval.");
  const receipt = changed ? runtime?.recordProviderSelectionChange(previous, selection, accountRef) : null;
  let reset = true;
  try { (await import("../../infra/agents/agents.ts")).resetAgents(); } catch { reset = false; }
  const details = [
    "Selection saved. The next ordinary request is a new invocation on the same Gordon thread and may use that thread's local history.",
    "Provider-native resume is unavailable. Use a separate offline context-only continuation for evidence references without copying prompts or approvals.",
    changed && receipt ? `Selection receipt ${receipt.selectionId} · scope ${receipt.scope}`
      : changed ? "Selection receipt unavailable for this scope." : "Selection was unchanged.",
    !reset ? "The cached agent could not be reset. Effective serving is not confirmed." : null,
  ].filter(Boolean);
  return details.join("\n");
}
