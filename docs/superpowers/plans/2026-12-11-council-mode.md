# Native Council mode

Use the agent picker as the mode switch: ordinary agents keep normal chat behavior; Council opens a 2–4 model selector and leader selector. Escape cancels without changing the prior composition. Each member proposes and critiques; the selected leader synthesizes. No allocator model request.

Keep composer mode separate from the hidden backend discussion agent. Persist per-session composition in isolated TUI storage through its writer thread; migrate the new-chat draft when a session is created. Show Council and participant count in the composer metadata. Route ordinary nonempty text through the existing council command with a strict JSON config/task envelope. Preserve slash commands and shell input. Backend validates the team before model calls and never changes global defaults.

Validate protocol parsing and the mixed-provider offline command integration, compile the native binary, and inspect the actual picker in a terminal. Publish to the existing fork.
