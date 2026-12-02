import { createInterface } from "node:readline/promises";
import { z } from "zod";
import { getBacktestRun, type BacktestSnapshot } from "../../infra/data/backtestSnapshots.ts";
import { backtestResultDigest, digestBacktestEvidence, type BacktestReplayManifest } from "../../infra/data/backtestReplay.ts";
import { resolveBacktestStrategy } from "../../infra/domain/systematic/backtest-strategy.ts";
import {
  approveFrozenHoldout, confirmFrozenStudy, inspectFrozenStudy, readVerifiedFrozenResult,
  runFrozenResearch, sealFrozenStudy,
} from "../../infra/domain/systematic/frozen-qualification.ts";
import { getDatasetSnapshotReceipt, getValidationRun } from "../../infra/domain/systematic/store.ts";
import type { BacktestResult } from "../../backtest/types.ts";
import { checkedId, isSha256, options, readOperatorJson, refuse, writeOperatorJson } from "./operator-io.ts";

export const researchHelp = [
  "freeze --strategy ID --research-snapshot ID --holdout-snapshot ID --costs FILE",
  "status --study ID",
  "run --study ID",
  "authorize-holdout --study ID --manifest SHA256 --operator NAME",
  "confirm --study ID --manifest SHA256 --approval-id ID",
  "verify --study ID --stage research|holdout",
  "export --study ID --stage research|holdout --out NEW_FILE",
  "replay --run ID",
  "report (--study ID --stage research|holdout | --run ID [--compare-to ID] | --validation ID) [--out NEW_FILE]",
];

const costRate = z.number().finite().min(0).max(1);
const costsSchema = z.strictObject({
  initialCapital: z.number().finite().positive(),
  commissionRate: costRate, slippageRate: costRate, executionLagBars: z.number().int().positive(),
  spreadRate: costRate, marketImpactRate: costRate,
});

function commitment(id: string) {
  const record = getDatasetSnapshotReceipt(checkedId(id));
  if (!record) refuse("dataset_not_found", "The committed dataset snapshot was not found.", 20);
  const { candleDigest, observedAt, marketFamily, symbol, timeframe, sourceId } = record.metadata;
  if (typeof candleDigest !== "string" || !isSha256(candleDigest) || typeof observedAt !== "number" ||
      !Number.isSafeInteger(observedAt) || observedAt > Date.now() || marketFamily !== "crypto" ||
      typeof symbol !== "string" || typeof timeframe !== "string" || typeof sourceId !== "string") {
    refuse("snapshot_not_qualified", "This workflow needs a crypto snapshot with an exact candle digest and observation time.", 30);
  }
  return {
    data: { snapshotId: record.snapshotId, candleDigest, from: record.startTime, to: record.endTime, observedAt },
    symbol, timeframe, feed: sourceId,
  };
}

function studyFor(id: string) {
  const record = inspectFrozenStudy(id);
  if (!record) refuse("study_unavailable", "The study commitment was not found or could not be verified.", 20);
  return record;
}

async function confirmAtTerminal(action: string, digest: string) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    refuse("operator_terminal_required", "This action requires an interactive operator terminal.");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    const closed = new Promise<string>((resolve) => prompt.once("close", () => resolve("")));
    const entered = await Promise.race([closed,
      prompt.question(`${action}. This grants no trading authority.\nType the exact study digest to continue: `)]);
    if (entered.trim() !== digest) refuse("operator_confirmation_mismatch", "Study digest did not match. No action was taken.");
  } finally {
    prompt.close();
  }
}

function stageFor(value: string) {
  if (value !== "research" && value !== "holdout") refuse("invalid_stage", "Use research or holdout for --stage.");
  return value;
}

function requireRun(id: string) {
  const run = getBacktestRun(checkedId(id));
  if (!run) refuse("run_not_found", "The recorded backtest run was not found.", 20);
  return run;
}

function recordedObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function manifestFor(run: BacktestSnapshot): BacktestReplayManifest | null {
  const candidate = recordedObject(run.params.replay);
  if (candidate?.version !== 1 || typeof candidate.snapshotId !== "string" ||
      !recordedObject(candidate.config) || !recordedObject(candidate.metadata) ||
      !recordedObject(candidate.strategy) || !recordedObject(candidate.engineParams) ||
      ![candidate.buildDigest, candidate.candleDigest, candidate.resultDigest]
        .every((digest) => typeof digest === "string" && isSha256(digest))) return null;
  return candidate as unknown as BacktestReplayManifest;
}

function runReport(run: BacktestSnapshot, manifest: BacktestReplayManifest | null) {
  return {
    runId: run.runId, recordedAt: run.recordedAt,
    evidenceStatus: manifest ? "recorded_not_rechecked" : "legacy_evidence_unavailable",
    exactReplay: manifest ? "recorded_manifest" : "unavailable",
    strategy: manifest ? { id: manifest.strategy.id, kind: manifest.strategy.kind,
      digest: digestBacktestEvidence(manifest.strategy) } : { id: run.strategyId, digest: null },
    data: { symbol: run.symbol, timeframe: run.timeframe, from: run.fromTs, to: run.toTs,
      snapshot: manifest?.snapshotId ?? null, feed: manifest?.metadata.sourceId ?? null,
      market: manifest?.metadata.marketFamily ?? null, candleDigest: manifest?.candleDigest ?? null },
    costModel: manifest?.engineParams ?? null,
    buildDigest: manifest?.buildDigest ?? null, resultDigest: manifest?.resultDigest ?? null,
    metrics: recordedObject(run.result)?.metrics ?? null,
    inputsHash: run.inputsHash,
    capitalAuthorized: false,
  };
}

function runComparison(run: BacktestSnapshot, other: BacktestSnapshot) {
  const current = manifestFor(run);
  const prior = manifestFor(other);
  const pairs = current && prior ? [
    ["candles", prior.candleDigest, current.candleDigest],
    ["strategy", prior.strategy, current.strategy],
    ["build", prior.buildDigest, current.buildDigest],
    ["costs_or_capital", prior.engineParams, current.engineParams],
    ["feed_or_market", [prior.metadata.sourceId, prior.metadata.marketFamily],
      [current.metadata.sourceId, current.metadata.marketFamily]],
    ["run_configuration", prior.config, current.config],
  ] as const : null;
  return {
    mode: "recorded_run_comparison", dataRefetched: false, provesExactReplay: false,
    current: runReport(run, current), baseline: runReport(other, prior),
    changedInputs: pairs?.filter(([, a, b]) => digestBacktestEvidence(a) !== digestBacktestEvidence(b))
      .map(([name]) => name) ?? null,
  };
}

function studyReport(id: string, stage: "research" | "holdout") {
  const study = studyFor(id);
  const evidence = readVerifiedFrozenResult(id, stage);
  const recordedResult = study.events.some(({ action, outcome }) => action === stage &&
    ["research_passed", "research_failed", "qualified_for_review", "ineligible"].includes(outcome));
  return evidence
    ? { study, stage, evidenceStatus: "verified" as const, evidence }
    : { study, stage, evidenceStatus: "unavailable" as const, evidence: null,
      reason: recordedResult ? "recorded_evidence_not_verified" : "phase_result_not_recorded" };
}

export async function runOperatorResearch(action: string, args: readonly string[]): Promise<unknown> {
  switch (action) {
    case "freeze": {
      const input = options(args, ["strategy", "research-snapshot", "holdout-snapshot", "costs"]);
      const costs = costsSchema.parse(readOperatorJson(input.need("costs"), 64 * 1024).value);
      const research = commitment(input.need("research-snapshot"));
      const holdout = commitment(input.need("holdout-snapshot"));
      if (research.feed !== holdout.feed || research.symbol !== holdout.symbol || research.timeframe !== holdout.timeframe) {
        refuse("incomparable_snapshots", "Research and holdout must match on symbol, timeframe, and original feed.");
      }
      const strategy = await resolveBacktestStrategy(checkedId(input.need("strategy")));
      if (!strategy.ok) refuse(strategy.code, strategy.error, 30);
      if (!strategy.timeframes.includes(research.timeframe)) {
        refuse("unsupported_timeframe", "The strategy does not support the snapshot timeframe.");
      }
      const sealed = await sealFrozenStudy({ strategy: strategy.identity, symbol: research.symbol,
        timeframe: research.timeframe, feed: research.feed, research: research.data, holdout: holdout.data, costs });
      if (!sealed.ok) refuse(sealed.code, "Study was not frozen. Check the commitments and prior holdout use.", 30);
      return studyFor(sealed.studyId);
    }
    case "status": {
      const id = checkedId(options(args, ["study"]).need("study"));
      return studyFor(id);
    }
    case "run": {
      const id = checkedId(options(args, ["study"]).need("study"));
      studyFor(id);
      const evaluated = await runFrozenResearch(id);
      if (!evaluated.ok) refuse(evaluated.code, "The research phase did not produce admissible evidence.", 30);
      return evaluated.result;
    }
    case "authorize-holdout":
    case "confirm": {
      const authorize = action === "authorize-holdout";
      const input = options(args, ["study", "manifest", authorize ? "operator" : "approval-id"]);
      const id = checkedId(input.need("study"));
      const digest = input.need("manifest");
      const operator = authorize ? input.need("operator").trim() : null;
      if (operator !== null && (operator.length < 1 || operator.length > 128 || /[\p{Cc}\p{Cf}]/u.test(operator))) {
        refuse("invalid_operator", "Supply a printable local operator name.");
      }
      const approvalId = authorize ? null : checkedId(input.need("approval-id"));
      const study = studyFor(id);
      if (!isSha256(digest) || digest !== study.manifestDigest) {
        refuse("manifest_mismatch", "Use this study's exact manifest digest from research status.");
      }
      if (study.state !== (authorize ? "research_passed" : "approved")) {
        refuse("study_state_mismatch", "This study is not at the required stage. See research status.", 30);
      }
      await confirmAtTerminal(authorize ? "Authorize one offline holdout evaluation" : "Open the sealed holdout once", digest);
      if (operator !== null) {
        const approval = approveFrozenHoldout(id, digest, operator);
        if (!approval.ok) refuse(approval.code, "The holdout authorization was refused.", 30);
        return { studyId: id, manifestDigest: digest, approvalId: approval.approvalId, capitalAuthorized: false };
      }
      if (approvalId === null) refuse("missing_approval", "The recorded holdout approval id is required.");
      const evaluated = await confirmFrozenStudy(id, { digest, approvalId });
      if (!evaluated.ok) refuse(evaluated.code, "The holdout evaluation did not produce admissible evidence.", 30);
      return evaluated.result;
    }
    case "verify":
    case "export": {
      const input = options(args, ["study", "stage", ...(action === "export" ? ["out"] : [])]);
      const report = studyReport(checkedId(input.need("study")), stageFor(input.need("stage")));
      if (!report.evidence) refuse("study_evidence_unavailable", "The selected phase has no verifiable evidence. See research status.", 30);
      if (action === "export") {
        writeOperatorJson(input.need("out"), { format: "gordon.research-evidence/1", ...report });
      }
      return report;
    }
    case "replay": {
      const run = requireRun(options(args, ["run"]).need("run"));
      const manifest = manifestFor(run);
      const saved = recordedObject(run.result);
      if (!manifest || !saved) refuse("exact_replay_unavailable", "This historical run has no exact replay packet.", 30);
      if (backtestResultDigest(saved as unknown as BacktestResult) !== manifest.resultDigest) {
        refuse("replay_result_mismatch", "The recorded backtest result does not match its saved digest.", 30);
      }
      const { replayFrozenBacktest } = await import("../../infra/agents/tools/strategy/backtest/backtest.ts");
      const replay = await replayFrozenBacktest(manifest);
      if ("error" in replay) refuse(replay.errorCode, replay.error, 30);
      return { mode: "exact_replay", ...runReport(run, manifest), evidenceStatus: "verified", metrics: replay.result.metrics };
    }
    case "report": {
      const input = options(args, [], ["study", "stage", "run", "compare-to", "validation", "out"]);
      const study = input.get("study");
      const runId = input.get("run");
      const validationId = input.get("validation");
      const compareTo = input.get("compare-to");
      const out = input.get("out");
      if ([study, runId, validationId].filter(Boolean).length !== 1 ||
          (!study && input.get("stage")) || (!runId && compareTo)) {
        refuse("invalid_report_target", "Choose one study, backtest run or validation. Stage requires a study, and comparison requires a run.");
      }
      let report: unknown;
      if (study) {
        report = studyReport(checkedId(study), stageFor(input.need("stage")));
      } else if (runId) {
        const run = requireRun(runId);
        report = compareTo ? runComparison(run, requireRun(compareTo)) : runReport(run, manifestFor(run));
      } else {
        const validation = getValidationRun(checkedId(input.need("validation")));
        if (!validation) refuse("validation_not_found", "The validation record was not found.", 20);
        const { liveEligible, gates, ...recorded } = validation;
        report = {
          ...recorded,
          recordedLiveEligible: liveEligible,
          eligibility: !validation.evidence ? "legacy_evidence_unavailable"
            : liveEligible ? "recorded_eligible_not_rechecked" : "recorded_ineligible",
          capitalAuthorized: false,
          evidenceStatus: validation.evidence ? "recorded_not_rechecked" : "legacy_evidence_unavailable",
          gates: gates.map(({ passed, outcome, ...gate }) => ({
            ...gate, recordedPassed: passed, outcome: outcome ?? "unavailable",
          })),
        };
      }
      if (out) writeOperatorJson(out, { format: "gordon.research-report/1", report });
      return report;
    }
    default:
      refuse("unknown_action", "Unknown research action. See gordon research --help.");
  }
}
