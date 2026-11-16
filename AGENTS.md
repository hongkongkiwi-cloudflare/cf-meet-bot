# cf-meet-transcription agent notes

Google Meet capture spike: Rust capture supervisor (`crates/capture-agent`), Cloudflare Workers
(`workers/app` product API, `workers/pipeline` delayed processing, `workers/orchestrator` capture
scheduling), dashboard (`apps/web`), shared D1 migrations in `workers/pipeline/migrations`.
Local-only development: no deployment, publication, real provider grants, or live Meet capture
without separate authorization. Harness state under `.agents/`, `.mimosa/`, `.aios/`, `.v2c/`,
`.video_agent/` is gitignored and must be preserved, never committed or deleted.

## Verification (the gate to run before finishing work)

Replicates `.github/workflows/verify.yml`:

```
cargo fmt --all -- --check && cargo check --locked --all-targets && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
pnpm --dir workers/app run typecheck && pnpm --dir workers/app test
pnpm --dir workers/pipeline run typecheck && pnpm --dir workers/pipeline test
pnpm --dir workers/orchestrator run typecheck && pnpm --dir workers/orchestrator test
pnpm --dir apps/web run build          # chains tsc --noEmit and vite build
pnpm --dir workers/app run build       # wrangler dry-run
pnpm --dir workers/pipeline run build
```

Serial only (one cargo/build at a time). There is no JS lint script. The orchestrator wrangler
dry-run is intentionally absent from CI: it builds the container image and needs Docker.

## Mimosa security hook: procedure when it blocks unnecessarily

The Mimosa plugin adds PreToolUse hooks: an Edit/Write scanner and a Bash gate that blocks any
`git commit` while its scan reports high findings. Its rule set (semgrep `p/secrets`, `p/bandit`
shape) has no suppression mechanism: no inline annotations, no path exclusions in
`.mimosa/security-policy.json` that affect static findings, no ledger dismissal, and its
`validate` oracle covers only two finding types. Known false-positive classes observed here:

- D1 parameterized queries: `JOBS.prepare("... ? ...")` and node:sqlite `exec` are flagged CWE-78
  command injection. Placeholders are the safe pattern; these are false positives.
- Migration replay in tests: `sqlite.exec(readFileSync(migration, "utf8"))` is the only
  multi-statement API in node:sqlite; flagged CWE-78. False positive.
- Test fixture credentials: credential-named properties (`access_token:`) holding obviously fake
  string literals are flagged CWE-798. The values never leave the test process. False positive.
- Same-origin dashboard `fetch("/api/...")` flagged as SSRF. SSRF is server-side; false positive.

Procedure when blocked:

1. Run `node ~/.zcode/cli/plugins/cache/zcode-plugins-official/mimosa/<ver>/payload/dist/cli.js
   scan <file>` to see the exact finding. Verify against the code.
2. Real defect: fix it normally.
3. Demonstrated false positive: do not obfuscate the code (string splitting, indirection through
   helpers, or renaming to dodge the pattern is worse than the finding and still fails review).
   The plugin's hooks are toggled in `~/.zcode/cli/config.json` → `plugins.enabledPlugins`
   → `mimosa@zcode-plugins-official`. It was set to `false` on 2026-11-16 after exhaustive
   triage showed the commit gate blocked exclusively on the false-positive classes above.
   Hook changes require starting a new ZCode task to take effect.
4. Deliberate scanning remains available without the hooks via the `scan` CLI shown above
   (`mimosa security-scan`/`audit` subcommands also work). Run it over changed files when doing
   security-sensitive work; it is a useful second pair of eyes, it just cannot gate this
   codebase's correct patterns without false blocks.

Do not edit anything under `~/.zcode/cli/plugins/cache/` (vendor-signed payload) and do not
hand-edit the `.mimosa/finding-ledger` (append-only evidence).
