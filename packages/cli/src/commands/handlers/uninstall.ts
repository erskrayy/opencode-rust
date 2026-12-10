import { Effect } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"

export default Runtime.handler(Commands.commands.uninstall, () =>
  Effect.fail(new Error("uninstall is disabled in this source fork; manage the fork checkout explicitly.")),
)
