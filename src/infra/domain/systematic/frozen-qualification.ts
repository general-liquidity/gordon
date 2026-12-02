/**
 * Deliberately narrow offline study: one predeclared candidate, one research
 * evaluation and one independent holdout opening. It grants no trading authority.
 */
import { DEFAULT_VERDICT_THRESHOLDS, computeVerdict } from "../../../backtest/analysis/verdict.ts";
import { runBacktest } from "../../../backtest/engine.ts";
import {
  recordExperiment,
  listExperiments,
  summarizeMetrics,
  type BacktestExperiment,
} from "../../../backtest/persistence/experimentJournal.ts";
import { getDatabase, withTransaction } from "../../storage/database.ts";
import {
  backtestBuildDigest,
  backtestCandleDigest,
  digestBacktestEvidence,
  type BacktestReplayManifest,
} from "../../data/backtestReplay.ts";
import {
  canEvaluate, emptyEvalState,
  type HoldoutAccessConfig,
} from "../../trading/ops/holdoutAccessGate.ts";
import { instantiateBacktestStrategy, type BacktestStrategyIdentity } from "./backtest-strategy.ts";
import { assessHistoricalCoverage } from "./historical-coverage.ts";
import { getDatasetSnapshot } from "./store.ts";

type SnapshotCommitment = {
  snapshotId: string;
  candleDigest: string;
  from: number;
  to: number;
  observedAt: number;
};
export interface FrozenStudyInput {
  strategy: BacktestStrategyIdentity;
  symbol: string;
  timeframe: string;
  feed: string;
  research: SnapshotCommitment;
  holdout: SnapshotCommitment;
  costs: BacktestReplayManifest["engineParams"];
}
type FrozenStudy = FrozenStudyInput & { version: 1; build: string; policy: string };
const opaqueDigest = /^[a-f0-9]{64}$/;
const policy = Object.freeze({ version: 1, selectionTrials: 1, thresholds: { ...DEFAULT_VERDICT_THRESHOLDS } });
const access: HoldoutAccessConfig = {
  policies: [{ split: "research", access: "trainable", budget: 1 }, { split: "holdout", access: "locked" }],
};
const studyState = {
  sealed: "sealed", researching: "researching", researchPassed: "research_passed",
  researchFailed: "research_failed", approved: "approved", opened: "opened",
  qualified: "qualified_for_review", ineligible: "ineligible", refused: "refused",
} as const;
type State = (typeof studyState)[keyof typeof studyState];
type StudyRow = {
  id: string; digest: string; manifest: string; state: State; operator: string | null;
  approval: string | null;
};
export type StudyResult = {
  studyId: string;
  stage: "research" | "holdout";
  scientificStatus: "passed" | "failed";
  status: "research_passed" | "research_failed" | "qualified_for_review" | "ineligible";
  verdict: BacktestExperiment["verdict"];
  metrics: BacktestExperiment["metricsSummary"];
  resultDigest: string;
  evidenceDigest: string;
  journalId: string;
  capitalAuthorized: false;
};
type Refusal = { ok: false; code: string };

function db() {
  const database = getDatabase();
  database.run(`
    CREATE TABLE IF NOT EXISTS systematic_frozen_studies (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, manifest TEXT NOT NULL, state TEXT NOT NULL,
      operator TEXT, approval TEXT UNIQUE, holdout_digest TEXT NOT NULL UNIQUE,
      symbol TEXT NOT NULL, timeframe TEXT NOT NULL, holdout_start INTEGER NOT NULL, holdout_end INTEGER NOT NULL,
      research_start INTEGER NOT NULL, research_end INTEGER NOT NULL
    )
  `);
  database.run(`
    CREATE TABLE IF NOT EXISTS systematic_frozen_study_results (
      study_id TEXT NOT NULL, stage TEXT NOT NULL, result TEXT NOT NULL, engine TEXT NOT NULL,
      PRIMARY KEY (study_id, stage)
    )
  `);
  database.run(`
    CREATE TABLE IF NOT EXISTS systematic_frozen_study_events (
      seq INTEGER PRIMARY KEY, study_id TEXT NOT NULL, action TEXT NOT NULL,
      outcome TEXT NOT NULL, recorded_at INTEGER NOT NULL
    )
  `);
  return database;
}

function event(studyId: string, action: string, outcome: string): void {
  db().run("INSERT INTO systematic_frozen_study_events (study_id, action, outcome, recorded_at) VALUES (?, ?, ?, ?)",
    [studyId, action, outcome, Date.now()]);
}

function refuse(id: string, action: string, code: string): Refusal {
  event(id, action, code);
  return { ok: false, code };
}

function read(id: string): { row: StudyRow; study: FrozenStudy } | null {
  const row = db().query<StudyRow, [string]>("SELECT * FROM systematic_frozen_studies WHERE id = ?").get(id);
  if (!row) return null;
  const study = JSON.parse(row.manifest) as FrozenStudy;
  if (study.version !== 1 || digestBacktestEvidence(study) !== row.digest) return null;
  return { row, study };
}

function validCommitment(commitment: SnapshotCommitment): boolean {
  return Boolean(commitment.snapshotId && opaqueDigest.test(commitment.candleDigest) &&
    [commitment.from, commitment.to, commitment.observedAt].every(Number.isSafeInteger) &&
    commitment.from > 0 && commitment.from < commitment.to && commitment.to <= commitment.observedAt);
}

/** Freezes expected dataset hashes without reading either dataset. */
export async function sealFrozenStudy(input: FrozenStudyInput): Promise<
  { ok: true; studyId: string; digest: string } | Refusal
> {
  const id = crypto.randomUUID();
  const candidate = instantiateBacktestStrategy(input.strategy);
  const { initialCapital, commissionRate, slippageRate, executionLagBars, spreadRate, marketImpactRate } = input.costs;
  if (!candidate.ok || !input.symbol.trim() || !input.timeframe.trim() || !input.feed.trim() ||
      input.feed === "cache" || !validCommitment(input.research) || !validCommitment(input.holdout) ||
      input.research.to >= input.holdout.from || input.research.observedAt >= input.holdout.from ||
      input.research.snapshotId === input.holdout.snapshotId ||
      !Number.isFinite(initialCapital) || initialCapital <= 0 ||
      !Number.isSafeInteger(executionLagBars) || (executionLagBars ?? 0) < 1 ||
      [commissionRate, slippageRate, spreadRate, marketImpactRate]
        .some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)) {
    return refuse(id, "seal", "invalid_study_commitment");
  }
  const study: FrozenStudy = {
    ...input, symbol: input.symbol.trim().toUpperCase(), strategy: candidate.identity,
    version: 1, build: await backtestBuildDigest(), policy: digestBacktestEvidence(policy),
  };
  const digest = digestBacktestEvidence(study);
  return withTransaction(() => {
    const database = db();
    const reused = database.query<{ id: string }, Array<string | number>>(`
      SELECT id FROM systematic_frozen_studies
      WHERE holdout_digest = ? OR
        (symbol = ? AND timeframe = ? AND (
          (holdout_start <= ? AND holdout_end >= ?) OR
          (holdout_start <= ? AND holdout_end >= ?) OR
          (research_start <= ? AND research_end >= ?)
        )) LIMIT 1
    `).get(study.holdout.candleDigest, study.symbol, study.timeframe,
      study.holdout.to, study.holdout.from, study.research.to, study.research.from, study.holdout.to, study.holdout.from);
    if (reused) return refuse(id, "seal", "holdout_already_committed");
    database.run(`
      INSERT INTO systematic_frozen_studies
        (id, digest, manifest, state, holdout_digest, symbol, timeframe, holdout_start, holdout_end,
         research_start, research_end)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, digest, JSON.stringify(study), studyState.sealed, study.holdout.candleDigest,
      study.symbol, study.timeframe, study.holdout.from, study.holdout.to, study.research.from, study.research.to]);
    event(id, "seal", studyState.sealed);
    return { ok: true as const, studyId: id, digest };
  });
}

/** Trusted local operator entry point. Never an agent tool or a deployment approval. */
export function approveFrozenHoldout(studyId: string, digest: string, operator: string):
  { ok: true; approvalId: string } | Refusal {
  return withTransaction(() => {
    const stored = read(studyId);
    if (!stored || stored.row.digest !== digest || !operator.trim()) {
      return refuse(studyId, "approve_holdout", "approval_does_not_match_study");
    }
    if (stored.row.state !== studyState.researchPassed) {
      return refuse(studyId, "approve_holdout", "research_not_qualified");
    }
    const approvalId = crypto.randomUUID();
    db().run("UPDATE systematic_frozen_studies SET state = ?, approval = ?, operator = ? WHERE id = ?",
      [studyState.approved, approvalId, operator.trim(), studyId]);
    event(studyId, "approve_holdout", studyState.approved);
    return { ok: true as const, approvalId };
  });
}

function loadCommittedBars(study: FrozenStudy, phase: "research" | "holdout") {
  const commitment = study[phase];
  const snapshot = getDatasetSnapshot(commitment.snapshotId);
  if (!snapshot || snapshot.startTime !== commitment.from || snapshot.endTime !== commitment.to ||
      snapshot.metadata.sourceId !== study.feed || snapshot.metadata.marketFamily !== "crypto" ||
      snapshot.metadata.symbol !== study.symbol || snapshot.metadata.timeframe !== study.timeframe ||
      snapshot.metadata.observedAt !== commitment.observedAt ||
      snapshot.candleCount !== snapshot.candles.length || backtestCandleDigest(snapshot.candles) !== commitment.candleDigest) {
    throw new Error("dataset_commitment_mismatch");
  }
  const coverage = assessHistoricalCoverage(snapshot.candles, {
    symbol: study.symbol, timeframe: study.timeframe, startTime: commitment.from, endTime: commitment.to,
    sourceId: study.feed, sourceKind: "cache", marketFamily: "crypto", candleCount: snapshot.candleCount,
    fetchTimeMs: 0, fromCache: true,
  }, commitment.observedAt);
  if (coverage.state !== "complete") throw new Error("dataset_coverage_incomplete");
  return snapshot.candles;
}

async function evaluateFrozenStudy(
  studyId: string,
  stage: "research" | "holdout",
  approval?: { digest: string; approvalId: string },
  journalPath?: string,
): Promise<{ ok: true; result: StudyResult } | Refusal> {
  const build = await backtestBuildDigest();
  const claim = withTransaction(() => {
    const stored = read(studyId);
    if (!stored || stored.study.build !== build || stored.study.policy !== digestBacktestEvidence(policy)) {
      return refuse(studyId, stage, "study_build_or_policy_mismatch");
    }
    const { row, study } = stored;
    if (stage === "research" &&
        (row.state !== studyState.sealed || !canEvaluate(access, stage, emptyEvalState()).allowed)) {
      return refuse(studyId, stage, "research_budget_exhausted");
    }
    if (stage === "holdout" && (row.state !== studyState.approved ||
        !approval || row.approval !== approval.approvalId || row.digest !== approval.digest || !row.operator)) {
      return refuse(studyId, stage, "holdout_locked_or_consumed");
    }
    const next = stage === "research" ? studyState.researching : studyState.opened;
    db().run("UPDATE systematic_frozen_studies SET state = ? WHERE id = ?", [next, studyId]);
    event(studyId, stage, next);
    return { ok: true as const, study, digest: row.digest };
  });
  if (!claim.ok) return claim;

  const fail = (code: string) => withTransaction(() => {
    db().run("UPDATE systematic_frozen_studies SET state = ? WHERE id = ?", [studyState.refused, studyId]);
    return refuse(studyId, stage, code);
  });
  try {
    const candles = loadCommittedBars(claim.study, stage);
    const candidate = instantiateBacktestStrategy(claim.study.strategy);
    if (!candidate.ok) return fail("candidate_unavailable");
    const executed = runBacktest(candidate.strategy, candles, claim.study.costs);
    const commitment = claim.study[stage];
    const days = (commitment.to - commitment.from) / 86_400_000;
    const verdict = computeVerdict(executed.metrics, policy.thresholds, days);
    const passed = verdict.verdict === "ELIGIBLE" && executed.metrics.totalReturn > 0;
    const status = stage === "research"
      ? passed ? studyState.researchPassed : studyState.researchFailed
      : passed ? studyState.qualified : studyState.ineligible;
    const engine = {
      metrics: executed.metrics, trades: executed.trades, equity: executed.equityCurve,
    };
    const resultDigest = digestBacktestEvidence(engine);
    const evidence = {
      studyId, stage, status, scientificStatus: passed ? "passed" as const : "failed" as const,
      verdict: verdict.verdict,
      metrics: summarizeMetrics(executed.metrics),
      resultDigest, capitalAuthorized: false as const,
    };
    const evidenceDigest = digestBacktestEvidence({ ...evidence, study: claim.digest,
      approval: approval?.approvalId });
    const journal = recordExperiment({
      strategyId: claim.study.strategy.id, symbol: claim.study.symbol, timeframe: claim.study.timeframe,
      days, hypothesis: "Frozen offline study " + studyId + " " + stage,
      verdict: verdict.verdict, verdictLine: verdict.verdictLine, violations: verdict.violations,
      metricsSummary: evidence.metrics, evidenceDigest,
    }, journalPath);
    const result: StudyResult = { ...evidence, evidenceDigest, journalId: journal.id };
    return withTransaction(() => {
      const database = db();
      database.run("INSERT INTO systematic_frozen_study_results (study_id, stage, result, engine) VALUES (?, ?, ?, ?)",
        [studyId, stage, JSON.stringify(result), JSON.stringify(engine)]);
      database.run("UPDATE systematic_frozen_studies SET state = ? WHERE id = ?", [status, studyId]);
      event(studyId, stage, status);
      return { ok: true as const, result };
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    return fail(["dataset_commitment_mismatch", "dataset_coverage_incomplete"].includes(code)
      ? code : "evaluation_or_journal_unavailable");
  }
}

export function runFrozenResearch(studyId: string, journalPath?: string) {
  return evaluateFrozenStudy(studyId, "research", undefined, journalPath);
}

export function confirmFrozenStudy(studyId: string, approval: { digest: string; approvalId: string }, journalPath?: string) {
  return evaluateFrozenStudy(studyId, "holdout", approval, journalPath);
}

export function readFrozenStudyEvents(studyId: string): Array<{ action: string; outcome: string }> {
  return db().query<{ action: string; outcome: string }, [string]>(`
    SELECT action, outcome FROM systematic_frozen_study_events WHERE study_id = ? ORDER BY seq
  `).all(studyId);
}

/** Describes the commitment without opening either snapshot or granting authority. */
export function inspectFrozenStudy(studyId: string) {
  const record = read(studyId);
  if (!record) return null;
  return {
    studyId,
    state: record.row.state,
    manifestDigest: record.row.digest,
    build: record.study.build,
    policy: record.study.policy,
    strategy: {
      id: record.study.strategy.id,
      kind: record.study.strategy.kind,
      digest: digestBacktestEvidence(record.study.strategy),
    },
    symbol: record.study.symbol,
    timeframe: record.study.timeframe,
    feed: record.study.feed,
    research: record.study.research,
    holdout: record.study.holdout,
    costs: record.study.costs,
    operator: record.row.operator,
    capitalAuthorized: false as const,
    events: readFrozenStudyEvents(studyId),
  };
}

/** Recheck the immutable phase packet and its journal link without running the strategy again. */
export function readVerifiedFrozenResult(
  studyId: string, stage: "research" | "holdout", journalPath?: string,
): { result: StudyResult; manifestDigest: string; dataDigest: string } | null {
  const record = read(studyId);
  const stored = db().query<{ result: string; engine: string }, [string, string]>(`
    SELECT result, engine FROM systematic_frozen_study_results WHERE study_id = ? AND stage = ?
  `).get(studyId, stage);
  if (!record || !stored) return null;
  try {
    const result = JSON.parse(stored.result) as StudyResult;
    const { journalId, evidenceDigest, ...body } = result;
    if (result.studyId !== studyId || result.stage !== stage || result.capitalAuthorized !== false ||
        digestBacktestEvidence(JSON.parse(stored.engine)) !== result.resultDigest ||
        digestBacktestEvidence({ ...body, study: record.row.digest,
          approval: stage === "holdout" ? record.row.approval : undefined }) !== evidenceDigest) return null;
    loadCommittedBars(record.study, stage);
    const journal = listExperiments({ strategyId: record.study.strategy.id }, journalPath);
    if (!journal.some((entry) => entry.id === journalId && entry.evidenceDigest === evidenceDigest)) return null;
    return { result, manifestDigest: record.row.digest, dataDigest: record.study[stage].candleDigest };
  } catch {
    return null;
  }
}
