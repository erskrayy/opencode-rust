# Parallel Council rounds

The requested behavior is independent simultaneous proposals, a barrier, simultaneous critique using only completed prior rounds, and final synthesis. Fast members publish their streamed replies and then wait. No allocator-model request is needed.

Use immutable snapshots for original native session context and previous discussion rounds. Preserve completed replies that arrive out of order so stop/restart/resume repeats only unfinished members. Serialize durable checkpoints. Abort and join every active request before returning or starting a subsequent round.

Each logical turn uses the existing native AI streaming adapter and native message events, without entering the tool-continuation runner. This removes the incorrect first-step MAXIMUM STEPS injection. Preserve request hooks, forbid all tools and retries, and record provider usage exactly once in the root session. Metadata marks only Council parallel rows so sibling message starts cannot prematurely complete one another. Native execution coordinator owns busy state, cancellation and settlement; restoration happens after all streams settle.

Validate with gated mixed Responses/Chat mocks, native stream projection, sparse checkpoint/resume and exact request/event counts. Never contact real paid model endpoints during verification.
