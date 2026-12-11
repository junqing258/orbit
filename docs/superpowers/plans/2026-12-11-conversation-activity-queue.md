# Conversation activity and message queue

**Goal:** Match the supplied ChatGPT conversation interaction while retaining Orbit's theme.

**Architecture:** Render a virtualized timeline of user messages and assistant turns. Assistant turns group reasoning/tool records behind accessible disclosures and leave the final response visible. A session-scoped Zustand queue owns dispatch independently of the mounted conversation; task completion advances FIFO, interruption/failure pauses it. Use one shared content width for timeline, queue, approval area and composer.

**Constraints:** Preserve current unrelated working tree changes. No dependency changes. No automatic commits. Queue entries keep their selected provider/model/effort. Queue state survives session switches in memory. Do not invent reasoning or durations. Use actual runtime reasoning summaries and event timestamps.

## Task 1: Activity timeline

- [x] Add behavior tests for native reasoning/tool normalization, preserving message order and collapsing intermediate steps while keeping the final reply visible.
- [x] Implement `messagePresentation.ts` and `AssistantTurn.tsx`; normalize snapshot/delta updates without duplication or loss of completed output in `chatStore.ts`.
- [x] Add lifecycle timestamps to native item content in the Codex adapter so completion/time is available after reloading history.
- [x] Verify focused tests fail before implementation and pass afterward.

## Task 2: Session message queue

- [x] Test FIFO serialization, captured settings, editing/removal, approval blocking, background session continuation, interrupted/failed pause, failed send retention, duplicate completion and completion-before-RPC-return.
- [x] Implement `messageQueueStore.ts` and `MessageQueue.tsx`; connect status events at App scope and send/stop controls in ChatPane.
- [x] Queue entries are editable/removable until dispatched. Resume is explicit after interruption/failure. No second request while one is being dispatched.
- [x] Verify focused tests fail before implementation and pass afterward.

## Task 3: Layout and verification

- [x] Use a single 880px maximum width and shared horizontal padding/scrollbar gutter for timeline, approvals, queue and composer.
- [x] Run frontend tests/build and relevant Rust tests, then render representative running/completed/tool/error/queued states in both themes and narrow windows using the existing Playwright bridge.
- [x] Review changes for disclosure keyboard accessibility, scroll measurement after expanding, cross-session isolation, lost queue entries and terminal event races.

## Review focus

Late stream deltas must not duplicate a completed snapshot. Completion during an outstanding send must not start concurrent turns. Stopping or declining approval must not silently drain the queue. Switching sessions must preserve queued prompts without leaking messages. Long commands/tool output must not widen the page. Expanding activity must remeasure virtual rows. Preserve the last public response when no reasoning/tool records exist.

## Verification and review

Implemented and reviewed in the current workspace. Review fixes cover history/native item identity, in-flight hydration, runtime failure propagation, duplicate native terminal events, completion before RPC return, and stop requests during dispatch. Pending queues stay in memory across session switches; application restart does not restore them. Existing theme tokens remain unchanged.
