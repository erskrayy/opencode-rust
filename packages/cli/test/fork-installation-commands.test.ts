import { expect, test } from "bun:test"
import { Effect, Option } from "effect"
import upgrade from "../src/commands/handlers/upgrade"
import uninstall from "../src/commands/handlers/uninstall"

test("fork installation commands fail before resolving any updater or server service", async () => {
  await expect(Effect.runPromise(upgrade({ target: Option.none(), method: Option.none() }))).rejects.toThrow(
    "disabled in this source fork",
  )
  await expect(Effect.runPromise(uninstall({ dryRun: false, force: false }))).rejects.toThrow(
    "disabled in this source fork",
  )
})
