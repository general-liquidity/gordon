# Inspect retained tool evidence

Gordon may replace some large research results with an evidence ID and a
redacted preview. The ID is not a path. Both output projections share one
local SQLite store. It binds the tool and real call ID, the trusted thread
and resource scope, the exchange connection when an account is present,
an observation timestamp, the digest of the redacted copy, and a schema
digest. When no declared schema is supplied, the schema digest describes
the observed redacted shape only.

Readers never fetch the provider or venue again. The stored timestamp is
the local capture time, not the vendor's original publication time. A
digest checks what Gordon retained, including redaction and normalization.
It does not certify exact raw bytes or authenticate a database edited by
someone with local write access.

## Terminal commands

Copy the scope digest and evidence ID from the same Gordon evidence pointer.
The scope digest is an identifier, not a credential. The local operator
already has access to the underlying Gordon installation. The model-side
tool derives its scope from the current trusted request instead of accepting
one supplied as a tool argument.

```text
gordon evidence list --scope SCOPE_SHA256 --limit 12 --human
gordon evidence show --scope SCOPE_SHA256 --id EVIDENCE_ID --json
gordon evidence show --scope SCOPE_SHA256 --id EVIDENCE_ID --select '{"kind":"fields","paths":["/symbol","/metrics/sharpeRatio"]}'
gordon evidence show --scope SCOPE_SHA256 --id EVIDENCE_ID --select '{"kind":"rows","path":"/data","start":10,"limit":5}'
gordon evidence show --scope SCOPE_SHA256 --id EVIDENCE_ID --select '{"kind":"time","path":"/data","since":1767225600000,"until":1767229200000,"limit":5}'
gordon evidence batch --scope SCOPE_SHA256 --file selections.json --json
```

JSON is the default. A batch file declares up to six independent requests
in order. It may not name tools, scripts, provider methods, or venues.
The response retains each refusal and the digest of the input file.

```json
{
  "requests": [
    {
      "evidenceId": "ev1_REPLACE_WITH_A_RECORDED_DIGEST",
      "select": {"kind":"text","start":0,"chars":1000}
    }
  ]
}
```

Text uses zero-based UTF-16 offsets and chunked reads. Field paths are JSON
pointers, and row paths identify indexed arrays, with an empty string for a
root array. Time selectors use indexed millisecond timestamps from known
row fields, not free-text dates or interpolated times. They cannot establish
vendor point-in-time validity. Limits are 8,000 text characters, 12 fields,
or 32 rows per selector, with additional response-byte limits. Long or
unsupported fields and arrays expose omission, not guessed values. Use
`nextStart` with the same selector to continue a page.

## Recovery boundaries

- An eligible read-only result can be replaced only after a scoped evidence
  write succeeds. Opaque results, live prices and books, plan or approval
  receipts, failures, and output carrying protective or risk warning fields
  stay in their original representation. Unavailable scope or a failed
  write also leaves the original intact.
- A historical prompt projection uses a contemporaneous capture that
  matches the exact call, scope and redacted content digest. An older result
  with no such capture stays unchanged. Projection does not rewrite the
  archived transcript.
- A different scope does not reveal whether the ID exists. Connected
  accounts without a usable local binding, including broker and mixed
  contexts, do not get model-visible evidence access from this store. The
  model cannot use an operator scope digest or fall back to older file paths.
- Artifacts are available to these readers for seven days after capture.
  Expiry is a read boundary, not a promise of physical deletion. With
  `--max-age-ms`, a still-readable artifact older than the requested age is
  labelled `stale`. Missing, expired, unavailable, and damaged evidence do
  not authorize a retry or any capital action.

The research profile exposes a bounded artifact batch. Its inputs are
selections over artifacts the reader can already access. It never evaluates
strategies, runs code, refreshes data, or delegates venue actions.
