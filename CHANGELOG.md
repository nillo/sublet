# Changelog

All notable changes to Sublet are recorded here. Live-provider results are
point-in-time evidence, not an availability guarantee.

## [0.3.0] - 2026-07-31

### Security

- Reject browser-origin completion requests in tokenless loopback mode and
  validate the local `Host` boundary to block localhost CSRF and DNS rebinding.
- Require `Content-Type: application/json` for completion POSTs.
- Keep `/healthz` to public liveness only. Detailed backend, queue and cooldown
  state moved to `/v1/health`, which follows the normal authentication boundary.
- Return only the static catalogue from unauthenticated `/v1/models` requests;
  installed credentials are visible only locally or with a valid token.

### Routing and credentials

- Return HTTP 400 `model_not_found` for an explicitly unknown model instead of
  silently replacing it. Compatibility substitution is now opt-in through
  `SUBLET_MODEL_SUBSTITUTION=1` or `--substitute-unknown`.
- Preserve the configured default for requests that omit `model`.
- Serialize the complete rotating-token refresh cycle across processes:
  lock, re-read, refresh, persist and unlock.

### Operations

- Split the HTTP server into request handlers and shared HTTP/completion
  plumbing.
- Add opt-in, per-proxy CLI-like header emulation through `--mask` /
  `SUBLET_MASK=1` (`src/backends/mask.ts`). Required protocol headers remain
  enabled without it; disabled mode does not probe local CLIs; OpenRouter keeps
  honest attribution. Documented in README and website configuration docs.
- Add optional owner-only rotating JSONL logs through `SUBLET_LOG_FILE`,
  `SUBLET_LOG_MAX_BYTES` and `SUBLET_LOG_KEEP`.
- Add safe 24-hour log aggregates to `sublet doctor`.
- Add dated capability evidence, fixture hashes, freshness checks and live
  quick/full provider matrices.

### Release engineering

- Expand the keyless regression suite to 231 tests.
- Add pinned GitHub Actions, dependency updates, security scanning, SBOM,
  checksums and release provenance.
- Build and install the exact package tarball in an empty consumer before
  publish.

### Live verification

On 2026-07-31 a fresh v0.3 proxy exposed all five configured backends:
Claude Max, z.ai, Grok, Codex and OpenRouter.

- 18 model/provider routes exercised; none skipped for missing credentials.
- 58 capability checks passed. Two schema cells were correctly skipped because
  GLM-4.6 declares schema-guided output unsupported.
- All nine OpenRouter routes, both direct z.ai routes, direct Grok and all three
  direct Codex routes passed their declared chat, streaming, tool and structured
  output checks.
- The three direct Claude Max routes were blocked only by the account's
  persisted `insufficient_quota` cooldown. This was accepted as an external
  availability condition, not a proxy regression; the same Claude models passed
  all checks through OpenRouter.
- A request without `model` selected the configured Haiku default. Its upstream
  call returned the same Claude quota condition.
- An explicitly unknown model returned HTTP 400 with `model_not_found`.
- The durable log contained only the expected quota responses during the final
  matrix. An earlier Grok 401 was resolved by `grok login --device-auth`, after
  which chat, streaming, tools and structured output all passed.

## [0.2.0] - 2026-07-27

- Initial multi-provider gateway with OpenAI, OpenRouter and Anthropic ingress.
- Subscription routes for Claude Max, z.ai, Grok and Codex, with optional
  OpenRouter fallback.
- Streaming, tool calls, structured output, reasoning budgets, credential
  refresh, cooldown persistence and cost reporting.
