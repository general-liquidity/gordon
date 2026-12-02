# Reproducible backtests and frozen offline studies

The canonical `backtest` tool accepts built-in and saved generated strategy IDs.
A new run with retained evidence records the exact strategy, Gordon build,
candles and engine costs. `replayRunId` uses those inputs, not the current
strategy slot or a fresh provider response. It returns the original run ID and
verifies the deterministic output digest without refreshing a strategy profile.
Older receipts without the required evidence remain readable but cannot replay
exactly. A mismatched build, candle snapshot or output is refused.

Use `refreshComparedToRunId` when the question is what a new provider snapshot
would produce for the prior market and window. This mode checks neither a
frozen dataset nor a single controlled difference. It creates a new run,
bypasses Gordon's two historical caches and lists the inputs known to have
changed. `comparedToRunId` is a compatibility alias for this fresh mode.

## Coverage and historical availability

Strict systematic validation checks scheduled timestamps rather than a rough
bar count. The continuous crypto policy uses a UTC grid. Stock research needs
an operator-pinned schedule. Gordon bundles no stock calendar, and it does not
let agent-supplied sessions establish strict evidence. Data can remain useful
for exploration even when schedule evidence is unavailable.

The as-of candle tool returns the last locally observed **closed** revision at
the requested observation time. First observations and later changes are kept
separately. A local observation is not proof of when a vendor first published a
value, its vintage before Gordon recorded it, or corporate-action history.

## One no-venue qualification lane

The local API in `src/infra/domain/systematic/frozen-qualification.ts` runs
one predeclared candidate against two committed, non-overlapping crypto
datasets. It is intentionally not an agent tool or trading command.

1. A trusted local caller uses `sealFrozenStudy` to commit the exact strategy,
   build, cost parameters, market and both candle digests before evaluations.
   The manifest binds the historical window and local observation cutoff for
   each snapshot. Offsetting a window cannot reuse a reserved holdout on the
   same symbol and timeframe. None of this proves an operator with direct file
   or database access has not seen the data elsewhere.
2. `runFrozenResearch` consumes the single research trial and runs Gordon's
   existing engine and verdict thresholds. No successful exploratory result
   can itself open holdout data.
3. The trusted local operator calls `approveFrozenHoldout` with the exact
   manifest digest. `confirmFrozenStudy` opens the holdout once, consumes that
   authorization before reading the data, and verifies the commitment.
4. The unmodified candidate runs on the holdout. `readVerifiedFrozenResult`
   checks the retained phase packet, original candle digest and successfully
   written experiment journal receipt. Failed writes and missing evidence never
   produce a review pass. The event ledger retains rejected attempts.

The result is `qualified_for_review` or `ineligible` after a measured holdout.
Either outcome carries `capitalAuthorized: false`. The policy is a narrow
pilot, not evidence of live edge or a substitute for accounting for independent
selection trials across a larger search.

Run the full offline fixture with
`bun test src/infra/domain/systematic/frozen-qualification.test.ts`. It seals
both rising and losing holdout tapes, checks skipped and reused authority,
and verifies the two results against durable local evidence without calling a
provider or broker.

## Deployment is distinct

`deploy_strategy` deploys a Markdown playbook. A historical receipt for a
similarly named built-in strategy or generated DSL is not evidence that the
exact deployed playbook was qualified. The existing `backtest_playbook` route
is a different simulator and does not issue the required versioned validation
and written journal evidence. Strict systematic deployment refuses instead of
substituting any of these results. Semi-systematic mode retains its explicit
audited override. A frozen study never issues deployment approval.
