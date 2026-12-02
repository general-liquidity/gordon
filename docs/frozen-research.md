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

## Local operator commands

The operator commands run outside the interactive chat and do not register
agent tools. They use the current `GORDON_HOME` and return one structured
JSON result by default. Add `--human` for a terminal view. Usage and input
errors exit with code 2, missing records with 20, and unavailable or refused
evidence with 30. Success means the command completed, not that a strategy
passed. Inspect the reported outcome before using it as research evidence.

### Import a local dataset

`gordon dataset import --file FILE [--sha256 HEX]` expects `gordon.ohlcv/1`
JSON. Supply `market` (`crypto` or `stocks`), `symbol`, `timeframe`, `feed`
(the original source, not `cache`), `revision`, `from`, `to`, `observedAt`,
and `candles`. Timestamps use Unix milliseconds, with `from` and `to` inclusive
bar-open bounds. Candles contain `timestamp`, `open`, `high`, `low`, `close`,
and `volume`. Use strictly ordered unique bars and include the actual
observation cutoff at which the last included bar was closed. There is no
automatic gap fill, vendor download, or feed inference.

The importer records the exact source file hash and the canonical candle hash
separately. Supplying an expected hash refuses mismatched input before writing.
An identical import reuses its snapshot. A different source revision, cutoff,
or set of bytes gets a separate receipt. `gordon dataset inspect --snapshot ID`
reports revisions, coverage, recorded source and digest status without printing
candles. A claimed historical observation is operator-declared, not externally
attested. Import does not backdate the live as-of observation store. Stock
coverage uses `systematic.stockSessionCalendar` from the operator's global
`config.json` if the pin matches the original feed and symbol. Missing or
unmatched calendar evidence is reported as unavailable.

### Operate and read a study

| Command | Effect |
| --- | --- |
| `gordon research freeze --strategy ID --research-snapshot ID --holdout-snapshot ID --costs FILE` | Seal one crypto study from snapshot metadata without loading the candle payloads. |
| `gordon research status --study ID` | Read the digest, fixed strategy and costs, snapshot commitments, state and ledger. |
| `gordon research run --study ID` | Explicitly run the sealed research phase offline. |
| `gordon research authorize-holdout --study ID --manifest SHA256 --operator NAME` | Approve the exact study for one offline holdout evaluation. |
| `gordon research confirm --study ID --manifest SHA256 --approval-id ID` | Consume that authorization and open the holdout once. |
| `gordon research verify --study ID --stage research\|holdout` | Verify completed phase evidence without recomputing the strategy. |
| `gordon research export --study ID --stage research\|holdout --out NEW_FILE` | Write verified evidence, but not raw candles, to a new JSON file. |
| `gordon research report --study ID --stage research\|holdout` | Read evidence and outcomes, including unavailable evidence when a phase lacks a verified result. |
| `gordon research report --run ID [--compare-to ID]` | Read one or two stored backtest receipts. No fresh data or recomputation. |
| `gordon research report --validation ID` | Read stored gate outcomes and provenance. This does not revalidate eligibility. |
| `gordon research replay --run ID` | Recompute with the exact original inputs and confirm the digest. Never fetch replacements. |

The costs JSON requires `initialCapital`, `commissionRate`, `slippageRate`,
`executionLagBars`, `spreadRate`, and `marketImpactRate`. Rates are fractions,
not basis points. The lag is an integer of at least one bar. Research and
holdout must match on feed, symbol and timeframe, and the research window
and its observation cutoff must precede the holdout. The CLI does not offer
an automated holdout path. Authorize and confirm both prompt in the local
terminal for the exact manifest digest. Keep the approval ID local.

Reports accept `--out NEW_FILE` for a JSON record. A recorded comparison
can describe inputs that differed. It is not exact replay or a controlled
fresh-provider comparison. An ineligible result is a measured outcome, not
an alias for a missing or unverifiable result. Report files are summaries and
receipts, not portable replay bundles or capital permissions.

### Upgrading from earlier versions

Keep old run and approval records for history. A run without the matching
build, dataset or journal evidence cannot establish strict eligibility. A
saved approval alone cannot authorize an action in a new session or for a
changed revision, account or quote. Request current verification and a new
approval when appropriate. Do not edit historical receipts to replace the
missing evidence. The new operator surfaces are opt-in and do not change the
default chat entry point.

In chat, `/approval-review <request-id>` explains the current exact plan
request, including its revision, masked account, quote age and expiry. If that
verification has expired or changed, reverify and request a new approval.
`/recovery [turn-id]` reads a retained checkpoint for the active thread when
the account identity is known locally. An old checkpoint with no account
binding or terminal record is not proof of completion or a fill. The view
does not retry the action or restore approval.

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
