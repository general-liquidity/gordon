# Model usage, budgets, and request profiles

Gordon records content-free receipts for normal streamed and generated turns
and standalone requests made through its direct LLM client. Within a turn the receipt observes requests made through the
Gordon, executor, researcher, dynamic-subagent, and direct LLM processors.
It gives each observed request, blocked admission, and unsettled attempt a
separate record. It does not instrument arbitrary third-party tool internals.
SDK retries beneath the observed hook and provider-internal work are not
reported as individually observed calls. When a run budget is configured,
Gordon requests zero hidden Mastra retries at that boundary. Explicit direct
client retries still go through admission and use the same run budget.

```text
gordon usage list [--thread ID] [--limit N]
gordon usage inspect --run ID
gordon profile show [--run ID]
gordon profile cache --run ID --previous ID
```

These commands read local recorded metadata. They do not call a model or
connector. `profile show` without an ID reports the selected profile, not
proof of execution. A recorded run shows the effective available tool
descriptors and ordered digests at the Mastra boundary, with the adapter's
serialized catalog and settings when that metadata is available. The digests
do not expose the raw prompts, tool inputs, responses, or credentials. Route and
reported serving-model labels are distinct. Missing identity data is not filled
in from the currently selected model.

The cache comparison checks first Gordon requests for two runs in the same
thread and resource. It compares the ordered system prefix, catalog,
settings, provider and model, and cached connector-registry observation.
Connector discovery state is not a network reachability measurement. A changed
component is a diagnostic clue, not proof it caused a provider cache miss.
Provider-reported cache read/write units remain separate from any estimate.

## Reading the numbers

Reported input, output, total, cache and reasoning fields retain `null` when
unavailable. Overlapping usage buckets are not added twice. Unknown direct
pricing or a gateway route is `unpriced`. Missing usable token counts are
`unmetered`. Dollars are the estimated priced subtotal under the bundled
table, not a complete bill, broker cost, or confirmation of savings. When a
provider omits cache detail, a priced estimate charges reported input at the
bundled base rate except for any cache units that were reported. Subtotals
omit unpriced and unmetered attempts and those counts appear separately.

## Limits for one run

The optional `GORDON_RUN_MAX_REQUESTS`, `GORDON_RUN_MAX_TOKENS`,
`GORDON_RUN_MAX_SECONDS`, and `GORDON_RUN_MAX_USD` environment variables
apply to a model run, not to orders or capital. Omit a variable for no extra
limit on that dimension. Values must be positive finite numbers, with whole
numbers for request and token limits. The existing session halt still takes
precedence. Configured time limits signal cancellation. Already-running
external work is not automatically undone or retried.

Concurrent model calls reserve against the same budget before dispatch. Token
and USD admission uses a conservative estimate based on text and tool schema
size, the configured output cap, and the bundled price table. A budgeted
call with missing bounds or required unknown pricing is refused. Unsettled
attempts retain their reservation. Provider tokenization, accounting details,
and pricing may differ, so this is not a guaranteed provider billing cap.

## Capture provenance

New operator eval captures pin the source/lockfile and runnable-source digest.
Successful trials bind observed model request and serving digests into the
existing signed attempt evidence. The comparator refuses mixed provenance
generations or mismatched observed primary serving identities for matched
trials. An incomplete attempt stops the capture and keeps a separate diagnostic
artifact with the stopped slot and earlier receipts. It is inspectable but not
scoreable. No output content is added to a usage receipt.
