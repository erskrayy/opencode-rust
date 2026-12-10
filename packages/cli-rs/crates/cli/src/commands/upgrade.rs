//! `upgrade` prints how to update this build and exits with status 1.

use opencode_util::error;

use super::Context;
use crate::args::UpgradeArgs;
use crate::help::VERSION;

pub fn run(_context: &Context, _args: &UpgradeArgs) -> error::Result<()> {
    eprint!("{}", message(VERSION));
    Err(crate::output::Exit(1).into())
}

/// Upstream installers must never be invoked for this fork.
fn message(_version: &str) -> &'static str {
    "upgrade is disabled in this source fork; rebuild the fork checkout explicitly.\n"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrade_never_recommends_an_upstream_installer() {
        for version in ["local", "0.1.0"] {
            assert!(message(version).contains("disabled in this source fork"));
            assert!(!message(version).contains("opencode upgrade"));
        }
    }
}
