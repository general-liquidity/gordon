import { listModelRuns, readModelRun, type ModelAttemptReceipt, type ModelRunReceipt } from "../../infra/agents/orchestrator/modelRun.ts";
import { describeGordonToolProfile } from "../../infra/agents/profiles/toolProfile.ts";
import { checkedId, options, refuse } from "./operator-io.ts";

export const usageHelp = ["gordon usage list [--thread ID] [--limit N]", "gordon usage inspect --run ID"] as const;
export const profileHelp = ["gordon profile show [--run ID]", "gordon profile cache --run ID --previous ID"] as const;

function exactRun(value: string) {
  const run = readModelRun(checkedId(value));
  if (!run) refuse("model_run_not_found", "The recorded model run was not found. Use gordon usage list.", 20);
  return run;
}

export async function runOperatorUsage(action: string, args: readonly string[]): Promise<unknown> {
  if (action === "inspect") return exactRun(options(args, ["run"]).need("run"));
  if (action === "list") {
    const input = options(args, [], ["thread", "limit"]);
    const thread = input.get("thread");
    const limit = Number(input.get("limit") ?? 10);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) refuse("invalid_limit", "Choose a limit from 1 to 50.");
    return { runs: listModelRuns(thread ? checkedId(thread) : undefined, limit).map(({ attempts, ...run }) => ({
      ...run, recordedAttempts: attempts.length,
    })) };
  }
  refuse("unknown_action", "Expected usage list or inspect. See gordon usage --help.");
}

function modelObservation(run: ModelRunReceipt) {
  return run.attempts.find(({ agent, outcome }) => agent === "gordon" && outcome === "provider_returned");
}

function compareObservations(current: ModelAttemptReceipt, previous: ModelAttemptReceipt) {
  const sameBasis = Boolean(current.wire?.providerBodyObserved && previous.wire?.providerBodyObserved);
  const facets = {
    toolCatalog: [sameBasis ? previous.wire?.wireCatalogDigest : previous.profile.catalogDigest,
      sameBasis ? current.wire?.wireCatalogDigest : current.profile.catalogDigest],
    prefix: [previous.profile.prefixDigest, current.profile.prefixDigest],
    settings: [sameBasis ? previous.wire?.wireSettingsDigest : previous.profile.settingsDigest,
      sameBasis ? current.wire?.wireSettingsDigest : current.profile.settingsDigest],
    route: [previous.profile.route, current.profile.route],
    api: [previous.profile.apiProvider, current.profile.apiProvider],
    providerModel: [previous.wire?.responseModel ?? previous.profile.model, current.wire?.responseModel ?? current.profile.model],
  };
  return {
    observations: Object.fromEntries(Object.entries(facets).map(([field, [before, after]]) =>
      [field, before == null || after == null ? "unavailable" : before === after ? "unchanged" : "changed"])),
    catalogAndSettingsBasis: sameBasis ? "adapter_request_metadata" : "agent_request_boundary",
    reported: { previousCacheRead: previous.usage?.cacheRead ?? null, currentCacheRead: current.usage?.cacheRead ?? null,
      previousCacheWrite: previous.usage?.cacheWrite ?? null, currentCacheWrite: current.usage?.cacheWrite ?? null },
    causalityEstablished: false,
  };
}

export async function runOperatorProfile(action: string, args: readonly string[]): Promise<unknown> {
  if (action === "show") {
    const id = options(args, [], ["run"]).get("run");
    const selected = describeGordonToolProfile();
    if (!id) return { ...selected, observedProfile: "not_requested", hint: "Use --run ID for recorded model request evidence." };
    const run = exactRun(id);
    return { selected, recordedSelection: run.profile, runId: run.id, runOutcome: run.outcome,
      connectorRegistryObservation: run.connectorEvidence,
      observedRequests: run.attempts.map(({ number, agent, step, outcome, profile, wire }) => ({
        number, agent, step, outcome, profile, wire: wire ?? null,
      })), omittedAttempts: run.omittedAttempts };
  }
  if (action === "cache") {
    const input = options(args, ["run", "previous"]);
    const run = exactRun(input.need("run"));
    const earlier = exactRun(input.need("previous"));
    if (run.id === earlier.id || run.scope !== earlier.scope || !run.threadId) {
      refuse("incomparable_model_runs", "Choose distinct runs recorded in the same thread and resource.");
    }
    const current = modelObservation(run), previous = modelObservation(earlier);
    if (!current || !previous) refuse("model_request_unavailable", "Both runs need an observed Gordon provider response.", 30);
    const nowConnectors = run.connectorEvidence?.digest, priorConnectors = earlier.connectorEvidence?.digest;
    return { runId: run.id, previousId: earlier.id, comparison: compareObservations(current, previous),
      connectorRegistry: !nowConnectors || !priorConnectors ? "unavailable"
        : nowConnectors === priorConnectors ? "unchanged" : "changed" };
  }
  refuse("unknown_action", "Expected profile show or cache. See gordon profile --help.");
}
