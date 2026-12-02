import { listExperiments } from "../../../backtest/persistence/experimentJournal.ts";
import { loadBacktestResult } from "../../../backtest/persistence/storage.ts";
import type { GordonConfig } from "../../../types/index.ts";
import { backtestCandleDigest, backtestBuildDigest, backtestResultDigest, digestBacktestEvidence } from "../../data/backtestReplay.ts";
import { getDatasetSnapshot, getValidationRun } from "./store.ts";
import type { SystematicValidationEvidence, SystematicValidationSummary } from "./types.ts";

export function systematicPolicyDigest(config?: GordonConfig): string {
  return digestBacktestEvidence({
    version: 1,
    minTrades: config?.systematic?.minTradesForPromotion ?? 30,
    minScore: config?.systematic?.minValidationScore ?? 60,
  });
}

export function validationJournalDigest(
  record: SystematicValidationSummary,
  evidence: Omit<SystematicValidationEvidence, "journalId">,
): string {
  return digestBacktestEvidence({
    evidence,
    validationId: record.validationId,
    strategyId: record.strategyId,
    gates: record.gates,
    status: record.status,
    score: record.score,
    liveEligible: record.liveEligible,
  });
}

export async function verifySystematicValidation(
  strategyId: string,
  validationId: string,
  config?: GordonConfig,
  journalPath?: string,
): Promise<
  | { ok: true; validation: SystematicValidationSummary; evidence: SystematicValidationEvidence }
  | { ok: false; error: string }
> {
  const validation = getValidationRun(validationId);
  const evidence = validation?.evidence;
  if (!validation || validation.strategyId !== strategyId || !validation.liveEligible ||
      validation.status !== "passed" || !evidence || evidence.version !== 1) {
    return { ok: false, error: "No eligible versioned validation matches the selected strategy and validation ID." };
  }
  if (evidence.buildDigest !== await backtestBuildDigest() ||
      evidence.policyDigest !== systematicPolicyDigest(config)) {
    return { ok: false, error: "The validation belongs to a different build or qualification policy." };
  }
  const dataset = getDatasetSnapshot(evidence.datasetSnapshotId);
  if (!dataset || backtestCandleDigest(dataset.candles) !== evidence.candleDigest) {
    return { ok: false, error: "The original validation dataset is missing or differs from its receipt." };
  }
  const result = loadBacktestResult(evidence.backtestResultId);
  if (!result || result.config.strategyId !== strategyId ||
      backtestResultDigest(result) !== evidence.resultDigest) {
    return { ok: false, error: "The original validation result is missing or differs from its receipt." };
  }
  const { journalId, ...body } = evidence;
  const receipt = listExperiments({ strategyId }, journalPath).find((entry) => entry.id === journalId);
  if (!receipt || receipt.backtestResultId !== evidence.backtestResultId ||
      receipt.evidenceDigest !== validationJournalDigest(validation, body)) {
    return { ok: false, error: "The validation is missing a matching written research journal receipt." };
  }
  return { ok: true, validation, evidence };
}
