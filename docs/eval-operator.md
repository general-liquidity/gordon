# Inspecting Gordon eval evidence

These operator commands work from local files and do not call a model, judge or
venue. They do not capture an episode or score a comparison.

## Prepare a comparison contract

Create one preflight file per trusted checkout or runtime profile. Set each
checkout's intended configuration first, then run the corresponding capture
script from that checkout.

```text
bun run scripts/dev/eval/eval-capture.ts --preflight --variant baseline --repeats 2
bun run scripts/dev/eval/eval-capture.ts --preflight --variant candidate --repeats 2
```

Save each command's JSON to its own file outside the source checkout. Generate a
new contract from those files.

```text
gordon eval contract --baseline baseline.json --candidate candidate.json --output comparison.json
```

The command recomputes both preflights' pins and requires matching case, data,
provider and repeat pins. The arm harness pins may differ. It writes the
format-1 contract without replacing any existing file and returns the raw file
SHA-256. Review the inputs and approve that SHA-256 independently before either
capture. Generating the file is not approval. For a capture and judged gate
which use the approved contract, set `GORDON_EVAL_COMPARISON` and
`GORDON_EVAL_COMPARISON_SHA256` to the reviewed file and digest.

## Inspect an existing capture

```text
gordon eval inspect --capture baseline-capture.json
gordon eval explain --capture baseline-capture.json --contract comparison.json --sha256 APPROVED_SHA256
```

Both commands check local case coverage, exact attempt identities, trace and
answer bindings, and deterministic process rules. `explain` lists the failed
case and repeat for each blocking process rule. Schema, pin and receipt refusals
report a stable error code and safe diagnostic without printing captured answer
or tool payloads. Omitting the approved contract still allows structural
inspection and marks a contract-bound capture as awaiting verification.

A structural pass does not prove a comparison is admissible or a model performed
better. Runtime admission still verifies both cohorts and runs the actual judge
only when explicitly invoked. The paper-data pin does not freeze responses from
external data providers.

## Check the active tool footprint

```text
gordon profile show
```

This reports how the current process resolves `GORDON_TOOL_TIER`. `research` is
the narrow research-and-evidence profile. `hot` keeps the wider workflow without
the main agent's cold tier, and `all` is the wide default. Without a run ID,
this is a static snapshot. Use `gordon profile show --run ID` to inspect
the effective recorded catalog and request digest. See
[Model usage and profiles](./model-usage-operator.md) for run lookup and cache
comparison. This does not change the authorization of direct operator commands.
