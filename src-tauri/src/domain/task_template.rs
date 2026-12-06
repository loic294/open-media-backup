use super::entity::impl_entity;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskTemplateKind {
    Source,
    Destination,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TaskTemplate {
    pub id: String,
    pub name: String,
    pub kind: TaskTemplateKind,
    pub task_ids: Vec<String>,
}
impl_entity!(TaskTemplate, TaskTemplate);

#[derive(Debug, Clone, Deserialize)]
pub struct ApplyTaskTemplate {
    pub template_id: String,
    pub space_id: String,
    pub device_ids: HashMap<String, String>,
    pub task_names: HashMap<String, String>,
}
