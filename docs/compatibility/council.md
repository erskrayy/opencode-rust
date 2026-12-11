# Offline council integration

Run from the fork checkout on Linux, with Bun and bubblewrap installed:

```bash
python3 script/fork/council-compatibility.py
```

The harness starts the source backend in a separate network namespace. Only loopback is available; production `/home` and `/etc` are hidden, and the subprocess environment is constructed without production credentials. The checkout and its installed dependencies are mounted read-only. No paid model API is contacted.

Two local fixtures have separate provider IDs, model IDs and URL prefixes. A uses Responses; B uses Chat Completions, matching the different protocol families used by the selected Xingchi and OpenRouter adapters. The harness creates real sessions, opens the native SSE event feed, and invokes the registered `council` command through the existing session HTTP API. With two participants, one critique round and the first participant as synthesizer, the expected rounds are (A ∥ B) → (A ∥ B) → A. Arrival order inside each parallel round is intentionally unspecified.

Assertions cover:

- Both proposal requests start while both fixture responses are paused; the first round has independent inputs.
- Completing just one proposal checkpoints that member but does not start the critique round.
- Each critique sees both proposals and neither sibling critique; synthesis sees all four completed answers.
- Discussion requests contain no `MAXIMUM STEPS REACHED` assistant injection.
- Each provider request produces exactly one native Step usage record; usage is not duplicated through child sessions.
- All five discussion responses are persisted as assistant messages in the same session and produce live text events.
- Discussion requests expose no tools, even when the session initially has an allow-all permission rule.
- The project fixture is unchanged and discussion stops without automatically starting implementation.
- The final plan is present in the plugin's SQLite storage; restarting the backend preserves the same session and saved plan.
- A separate explicit `execute` command starts another native turn with tools available again.
- Help/status before a run, while a response is paused after its first SSE delta, and before resume do not add model calls.
- Concurrent start commands create one run; concurrent execute commands dispatch one execution turn and reject the other request.
- Stopping A midstream preserves a completed B proposal, even though B is not a schedule prefix. After restart, resume runs only A’s missing proposal, then the parallel critique round and synthesis.
- Original agent, model variant and session permissions are restored after completion, cancellation, restart and resumed completion.
- Two completed councils in one chat make exactly ten mock provider requests. Both second-discussion proposals inherit the first discussion’s final plan while excluding each other’s current answers.

The printed JSON contains model sequence and boolean assertions, without full system prompts or production data. A nonzero exit indicates failure. Fake SSE frames are split across writes, and each response uses multiple text deltas.

Verified on 2026-12-11: **PASS** for (A ∥ B) → (A ∥ B) → A across distinct Responses/Chat endpoints. Both proposals started before either completed; finishing one alone did not start critique. Both native assistant streams stayed open concurrently, each critique received the complete prior round only, and each provider request produced one native usage record. Stop/restart/resume preserved B’s completed proposal and did not repeat it. No discussion request contained tools or `MAXIMUM STEPS REACHED`.

This verifies the real backend/session/command integration with mocked providers. It does not verify a paid provider, provider-specific authorization, keyboard interaction in the Rust TUI, provider pricing, or a hard limit on physical HTTP attempts. Council logical-turn limits are distinct from transport-level behavior.

Configuration and turn-budget validation are covered separately by council unit tests. An explicit execute fixture acknowledges the plan without editing files; the separate vertical compatibility harness covers actual tool-driven file modification and session restart.

The first integration run also exposed an upstream normalization issue: `apiKey: false` was coerced to `undefined` before model discovery. `AISDKNative` now preserves the documented disabled-auth value; its regression test covers both compatible protocol packages and JSON overlay validity.

Native mode verification on 2026-12-11 used the built release binary in a PTY inside the same isolated network namespace. The actual picker selected two models and a leader without model requests; ordinary composer text produced A → B → A → B → A. Restarting the TUI restored Council mode, and choosing Build persisted the return to normal chat. This was an additional manual PTY check; the command harness above now exercises the strict per-run config/task envelope used by the composer.
