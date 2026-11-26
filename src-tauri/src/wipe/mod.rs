//! Safely erasing original/temporary devices once enough final copies exist.
mod format;
mod manual;
mod plan;
mod run;

pub use manual::mark_manually_wiped;
pub use plan::{assess, plan_wipe, plan_workspace_wipe, wipe_workspace, WipePlan};
pub use run::{wipe, WipeMethod, WipeOptions};

#[cfg(test)]
mod tests;
