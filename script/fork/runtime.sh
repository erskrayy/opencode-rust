# Shared by the source launcher and backend. Keep the chosen runtime across child processes.
if [ -n "${OPENCODE_FORK_BUN:-}" ]; then
  if [ ! -x "$OPENCODE_FORK_BUN" ]; then
    printf '%s\n' 'OPENCODE_FORK_BUN does not name an executable Bun runtime.' >&2
    exit 1
  fi
elif command -v bun >/dev/null 2>&1; then
  OPENCODE_FORK_BUN=$(command -v bun)
elif [ -n "${BUN_INSTALL:-}" ] && [ -x "$BUN_INSTALL/bin/bun" ]; then
  OPENCODE_FORK_BUN="$BUN_INSTALL/bin/bun"
elif [ -n "${HOME:-}" ] && [ -x "$HOME/.bun/bin/bun" ]; then
  OPENCODE_FORK_BUN="$HOME/.bun/bin/bun"
else
  printf '%s\n' 'Bun runtime was not found. Set OPENCODE_FORK_BUN to the absolute path of Bun.' >&2
  exit 1
fi
export OPENCODE_FORK_BUN
