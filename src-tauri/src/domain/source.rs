use super::entity::impl_entity;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ProjectScope {
    #[default]
    All,
    Selected {
        project_ids: Vec<String>,
    },
    None,
}

impl ProjectScope {
    pub fn allows(&self, project_id: &str) -> bool {
        match self {
            Self::All => true,
            Self::Selected { project_ids } => project_ids.iter().any(|id| id == project_id),
            Self::None => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Source {
    pub id: String,
    pub space_id: String,
    pub device_id: String,
    /// Display-only label for this source task.
    pub task_name: String,
    /// Name used by `{source_name}` and per-source backup subfolders.
    pub backup_name: String,
    /// Folder relative to the device root; may contain `{variables}`.
    pub path_template: String,
    pub offer_wipe: bool,
    /// Device-root-relative folders recreated after quick format.
    pub format_folders: Vec<String>,
    pub position: i64,
    pub project_scope: ProjectScope,
}
impl_entity!(Source, Source);

impl Source {
    pub fn validate_format_folders(&self) -> Result<(), String> {
        for folder in &self.format_folders {
            validate_format_folder(folder)?;
        }
        Ok(())
    }

    pub fn resolved_task_name<'a>(&'a self, device: &'a super::Device) -> &'a str {
        let name = self.task_name.trim();
        if name.is_empty() {
            &device.name
        } else {
            name
        }
    }

    pub fn resolved_backup_name<'a>(&'a self, device: &'a super::Device) -> &'a str {
        let name = self.backup_name.trim();
        if name.is_empty() {
            &device.name
        } else {
            name
        }
    }

    pub fn validate_projects(
        &self,
        space: &super::Space,
        projects: &[super::Project],
    ) -> Result<(), String> {
        if let ProjectScope::Selected { project_ids } = &self.project_scope {
            if project_ids.iter().any(|id| {
                !projects
                    .iter()
                    .any(|project| &project.id == id && project.belongs_to(space))
            }) {
                return Err(
                    "Source references a project outside its space or a missing project".into(),
                );
            }
        }
        Ok(())
    }
}

pub(crate) fn validate_format_folder(folder: &str) -> Result<(), String> {
    let invalid = || {
        format!("Invalid format folder {folder:?}: use a relative folder path with / separators and portable folder names")
    };
    omb_hash::protocol::validate_relative(folder).map_err(|_| invalid())?;
    if folder.is_empty()
        || folder
            .chars()
            .any(|c| c.is_control() || "<>\"|?*".contains(c))
        || folder.split('/').any(|part| {
            let stem = part.split('.').next().unwrap_or("").to_ascii_uppercase();
            part.is_empty()
                || part == "."
                || part.ends_with(['.', ' '])
                || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                || ["COM", "LPT"].iter().any(|prefix| {
                    stem.strip_prefix(prefix).is_some_and(|suffix| {
                        matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9")
                    })
                })
        })
    {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_folders_default_empty_and_validate_portable_relative_paths() {
        let source: Source = serde_json::from_str(r#"{"id":"legacy"}"#).unwrap();
        assert!(source.format_folders.is_empty());
        for valid in [
            "DCIM/100MEDIA",
            "Video Files/Clips",
            "dcim/Photos",
            "DCIM/Photos",
        ] {
            validate_format_folder(valid).unwrap();
        }
        for invalid in [
            "",
            "/DCIM",
            "../escape",
            "DCIM/../escape",
            "./DCIM",
            "DCIM//Photos",
            "DCIM\\Photos",
            "C:/DCIM",
            "C:\\DCIM",
            "\\\\server\\share",
            "//server/share",
            "\\\\?\\C:\\DCIM",
            "DCIM/",
            "Clips.",
            "Clips ",
            "CON",
            "aux.txt",
            "COM1",
            "LPT9.txt",
            "bad*name",
            "bad\0name",
        ] {
            assert!(validate_format_folder(invalid).is_err(), "{invalid:?}");
        }
    }
}
