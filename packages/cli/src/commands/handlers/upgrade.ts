import { Effect } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"

export default Runtime.handler(Commands.commands.upgrade, () =>
  Effect.fail(new Error("upgrade is disabled in this source fork; manage the fork checkout explicitly.")),
)
