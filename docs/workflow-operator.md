# Local research recipes

The workflow commands read operator-supplied evidence. They do not call a
model, venue or market-data service. They do not start a scheduler, run a
strategy, open holdout candles, submit commands, or grant trading authority.

## A typed recipe

Save UTF-8 JSON with the version, recipe ID and one to sixteen distinct steps.
The only operations are `dataset_receipt` and `research_report`.

```json
{
  "format": "gordon.research-workflow/1",
  "id": "research-inventory",
  "schedule": "@daily",
  "steps": [
    {
      "id": "bars",
      "kind": "dataset_receipt",
      "snapshot": "EXACT_SNAPSHOT_ID",
      "candleSha256": "REPLACE_WITH_RECORDED_CANDLE_SHA256",
      "maxAgeSeconds": 86400
    },
    {
      "id": "result",
      "kind": "research_report",
      "file": "saved-research-report.json",
      "sha256": "REPLACE_WITH_EXACT_REPORT_FILE_SHA256"
    }
  ]
}
```

Use the snapshot ID and candle digest from its existing receipt. This step
checks the commitment metadata, not the candle bytes or source's claim about
when the market data became available. Report files can be the
`gordon.research-report/1` or `gordon.research-evidence/1` artifacts previously
exported by `gordon research` for the **research** stage. The recipe checks the
file's exact bytes and its internal research identifiers. It does not replay
the reported strategy. A recorded scientific failure is a blocker.

Relative report files are resolved against the recipe's directory. The
optional `maxAgeSeconds` is compared with the recorded **data observation**,
not the file modification date or a fabricated quote. Missing or invalid
prerequisites and data observed after the inspection cutoff are not ready.
Dataset receipts recorded after the cutoff are also refused. A research
export does not record when its report file became available, which is marked
unknown rather than inferred from the file's modification time.

The optional schedule is a declaration only. Supported intervals are
`@every 5m`, `@hourly`, `@daily` and the existing interval-like `*/5 * * * *`
syntax. Writing it in a recipe does not register the recipe anywhere.

## Check, explain and run

```text
gordon workflow check --recipe recipe.json
gordon workflow explain --recipe recipe.json --as-of 2026-01-02T03:04:05Z
gordon workflow run --recipe recipe.json --brief yes
```

`check` and `explain` inspect registered types, declared schedules and local
prerequisites without executing the recipe. Check the returned `status` for
`ready` or `blocked`. `explain` also describes the plan and the output format.
`run` requires all prerequisites to pass and then collects the allowed
read-only evidence. It reports a digest of the local projection without
writing a new artifact. It does not start live or strategy work, replay a
run, or perform a comparison. A blocked run exits nonzero. JSON is the
default output.

## Inspect a stored schedule

```text
gordon workflow scheduled --task EXACT_TASK_ID --recipe recipe.json --brief yes
```

The scheduler view opens the local gateway SQLite store read-only without
starting the daemon or applying migrations. It shows the next timestamp the
scheduler recorded and the last time its dispatch callback returned. For new
dispatches it reads the task's exact gateway correlation and, when matched to
that submission, the queued command's status. Pending and running are
nonterminal. Completed means the handler returned, not that any claimed
downstream effect was verified. A recorded gateway rejection is shown
separately. Older tasks and missing or unmatched records are unavailable rather
than inferred from another row with the same command type.

An optional recipe is inspected as separate operator-supplied context. It is
not attributed to the given scheduler task. `--as-of` scopes recipe freshness,
not reconstruction of an older scheduler database snapshot.

## Compact evidence without rewriting

```text
gordon workflow brief --file workflow-output.json
gordon workflow brief --file saved-research-report.json --sha256 APPROVED_FILE_SHA256
```

The compact projector keeps the conclusion, instruments, observed size and
units when present, data vintage, blockers, unknowns, and evidence references.
A dataset count is labeled in **bars**, not interpreted as trade size. The
projector preserves structured refusals without echoing untrusted prose and
does not perform an extra model pass. Use `--brief yes` for the same projection
from a workflow command.
