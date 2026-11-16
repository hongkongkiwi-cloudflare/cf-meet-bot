# Local verification commands

Install dependencies with frozen lockfiles and lifecycle scripts disabled. Run heavy checks serially, including across sessions sharing the machine.

```sh
pnpm --dir workers/app install --frozen-lockfile --ignore-scripts
pnpm --dir workers/pipeline install --frozen-lockfile --ignore-scripts
pnpm --dir workers/orchestrator install --frozen-lockfile --ignore-scripts
pnpm --dir apps/web install --frozen-lockfile --ignore-scripts
cargo fmt --all -- --check
cargo check --locked --all-targets
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
pnpm --dir workers/app run typecheck
pnpm --dir workers/app test
pnpm --dir workers/pipeline run typecheck
pnpm --dir workers/pipeline test
pnpm --dir workers/orchestrator run typecheck
pnpm --dir workers/orchestrator test
node --test apps/web/tests/meeting-links.test.ts
pnpm --dir apps/web run build
pnpm --dir workers/app run build
pnpm --dir workers/pipeline run build
```

The Worker build scripts use Wrangler dry-run. They do not deploy or create resources. The capture runner image requires a separate supported Linux image build and actual runtime acceptance; ordinary Worker bundling does not verify Chromium/audio.

The new `.github/workflows/verify.yml` runs these checks on Linux without provider credentials. It has not run on a forge until the repository is explicitly published. `actionlint` validates its syntax locally; that is not CI execution.

Real OAuth grants, Google RSVP, meeting recording, inference, and Docs/Slack/Linear writes remain separate authorized acceptance tests. Never hard-code a success response or modify a failing assertion merely to get green.
