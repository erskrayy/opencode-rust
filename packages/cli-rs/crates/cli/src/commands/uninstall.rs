use opencode_util::error;

use super::Context;
use crate::args::UninstallArgs;

pub fn run(_context: &Context, _args: &UninstallArgs) -> error::Result<()> {
    Err(error::Error::msg("uninstall is disabled in this source fork; remove the fork checkout explicitly."))
}
