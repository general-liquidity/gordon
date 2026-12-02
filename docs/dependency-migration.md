# Dependency and packaging migration

The source dependency locks now resolve the two critical findings in the
December 2, 2026 advisory snapshot to `cross-spawn@7.1.0` and
`proxy-addr@2.0.8`. The same change updates affected direct packages and
transitive pins. Both lockfiles resolve the security-sensitive packages below
to the listed versions.

| Area | Resolved dependency or disposition |
|---|---|
| Process launch and proxy trust | `cross-spawn@7.1.0`, `proxy-addr@2.0.8` |
| Mastra | `@mastra/core@1.86.0`, `@mastra/mcp@2.11.0` |
| MCP | `@modelcontextprotocol/sdk@1.32.0`, scoped client and server `2.4.0`, scoped Node transport `2.1.2`. The older scoped `server-legacy` package is no longer in these locks. |
| Exchanges and HTTP clients | `ccxt@4.5.95`, `ws@8.23.0`, `undici@7.30.2`. The upstream AI SDK v6 utility alias still resolves `undici@6.29.1` on its own supported major. |
| HTTP server and parsing | `@hono/node-server@2.1.6`, `hono@4.13.16`, `body-parser@2.4.0`, `fast-uri@3.1.9`, `ip-address@10.7.4`, `qs@6.16.1` |
| Schemas and media | `zod@4.6.6`, `probe-image-size@7.5.0` |
| Obsolete edges | `js-yaml` and `shell-quote` are absent from the aligned graph. The existing overrides now point at `3.15.2` and `1.11.0` instead of retaining the older versions if those edges return. |

Core `1.87.0` and MCP `2.12.0` were published on the audit date and did
not meet Gordon's 48-hour Bun release-age rule. The November 25 versions
meet the rule and close the affected MCP branches without adding an exception.
The resolved Core pin satisfies the declared peer ranges of the new MCP
package and of the existing Mastra Memory and LibSQL adapter pins. No change
was made to those adapter versions or either package's engine declaration.

## What was checked

- npm regenerated `package-lock.json` with scripts disabled and a two-day
  release-age floor. Bun `1.3.7` migrated this graph to `bun.lock` and
  accepted the resulting file in frozen, lock-only mode with scripts disabled.
  Migration removes older compatible nested copies of Zod and Undici that
  Bun's incremental lock refresh retained. Platform-specific and optional
  dependency records can differ between lockfile formats.
- As of December 2, `npm audit --json` reported zero findings on the final
  npm lock and `bun audit --json` returned an empty advisory object on the
  final Bun lock. Those are registry advisory snapshots, not proof of
  runtime safety.
- The published Mastra Core archive still exports the subpaths Gordon uses.
  The published MCP adapter declares `MCPClient`, `MastraMCPServerDefinition`,
  `listTools`, `listToolsets`, `disconnect` and the custom HTTP `fetch` hook.
  The direct MCP SDK archive still contains the server and stdio subpaths.
  These static checks do not prove compatibility. In particular, Mastra MCP
  2.x negotiates newer and legacy protocol revisions, so forwarded transports,
  tool discovery, schema conversion, and process cleanup need an offline
  compatibility check before release.

The supported npm release path publishes the small wrapper under `npm/` and
its version-matched per-platform binary packages. The root locks govern the
source build that produces those binaries. Installing a previously published
wrapper does not update the dependency code already embedded in its binary.
The wrapper manifest, published version, and platform release graph are
unchanged by this source patch.

No dependency lifecycle scripts, compatibility tests, builds, app runtime,
CI jobs, or releases were run for this migration. Before publishing, verify a
frozen build and the wrapper rehearsal, and exercise the MCP and exchange
adapters against local fixtures. Do not treat successful dependency
resolution as an installed-binary or transport test.

[Bun lockfile migration](https://bun.com/docs/pm/lockfile) ·
[npm release-age configuration](https://docs.npmjs.com/cli/v11/using-npm/config/#min-release-age)
