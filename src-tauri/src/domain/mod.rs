//! Pure domain types shared by the store, engines and Tauri commands.
mod device;
mod entity;
mod file;
mod flow;
mod project;
mod rule;
mod source;
mod space;
mod task_template;

pub use device::{Computer, Device, DeviceKind, DeviceMapping, DeviceRole};
pub use entity::{Entity, EntityKind};
pub use file::{FileCopy, FileRecord, SafeCopyOverride};
pub use flow::{Destination, DestinationKind, Flow, RemoteHash};
pub use project::{
    validate_project_ranges, Project, ProjectCaptureRange, ProjectClip, ProjectClipSelection,
    ProjectGranularity,
};
pub use rule::{ConditionRuleKind, FileRule, PathRule, RuleAction, RuleExpr, RuleSyntax};
pub(crate) use source::validate_format_folder;
pub use source::{ProjectScope, Source};
pub use space::{HashAlgo, Space, VariableDef, VerifyMode};
pub use task_template::{ApplyTaskTemplate, TaskTemplate, TaskTemplateKind};

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
