# Capture scheduling verification

## Scope

Workspace policy, bot-attendee eligibility, revisioned schedules, service-authenticated browser dispatch, tenant-correct recording admission, and explicit operator controls. No live meeting or cloud deployment is part of these checks.

## Independent baseline

Eight policy tests ran against deliberate throwing stubs: six rejection guards passed and two happy/key cases failed at `Capture policy not implemented`. The negative passes alone did not establish implemented validation. Tests were frozen before implementation.

Frozen SHA-256: `d85e5dfd9c9f4a660865aa85533aa89225f815bed02be876d7d8c5ec604d72b1`.

## Checks observed

Native check and Clippy passed. Rust tests passed: thirty-seven total, including stable scheduled run identity, replay rejection, consent rejection, and matching-run scheduled stop with discard semantics. Existing capture/audio/upload tests remained green.

App, pipeline, and capture-orchestrator TypeScript checks passed. App tests passed eighty cases, pipeline forty-four, and the final runner suite twenty after lifecycle remediation. A new test initially had invalid TypeScript casts; only the cast path through unknown was corrected, with assertions preserved. The UI and app/pipeline dry-run builds passed, including configured service bindings and the minute dispatch cron.

The primary security review found a blocking never-started cancellation defect: a stop request could create a container and loop on native identity mismatch, permanently occupying the global pilot slot. Parent confirmed the source path and requested a durable cancellation tombstone plus no-start control behavior. Remediation adds a durable cancellation tombstone, never-boots pre-start controls, waits for confirmed container destruction before successful cancellation, and prevents native forwarding after a cancelled readiness wait. Runner typecheck and twenty tests passed, including real Durable Object-class tests using an injected Cloudflare module shim. The required scoped re-review confirmed the blocker resolved and found no new blocking defect. Real Cloudflare destroy behavior remains unverified: if destruction rejects, the stop fails visibly and the pilot slot remains reserved rather than claiming termination. No error response is treated as proof of a stopped browser.

The UI typecheck and production build passed with policy, schedule, cancellation, and operator-assisted admission/recording controls. Operator controls remount on workspace/meeting/schedule/run changes to abort stale requests and reset permission confirmations. Synthetic screenshot endpoints explicitly report unavailable instead of fabricating a Google Meet image. Rendered scheduling controls are not yet accepted.

## Concurrent workspace changes

A separate Calendar settings migration and upcoming-view code appeared during this increment. Those files were preserved; capture scheduling uses migration 0008 rather than colliding with 0007. Test fixture updates must preserve those Calendar assertions. No unrelated changes were discarded.

## Live gates

Service bindings, secrets, a deployed current image, host admission, audio continuity, and real R2/D1/Queue/provider behavior still require authorized acceptance. Scheduling starts the browser only; it does not automatically admit or activate recording.
