use super::format::quick_format;
use super::plan::{assess, Assessed};
use crate::domain::FileCopy;
use crate::hashing::hash_file;
use crate::paths::{join_relative, remove_backup_folder};
use crate::plan::RootResolver;
use crate::store::Store;
use crate::transfer::{JobHandle, JobState};
use serde::Deserialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WipeMethod {
    /// Deletes eligible source files, or all non-excluded source files with a backup-check bypass.
    DeleteFiles,
    /// Erases the whole volume (exFAT) and re-writes the device marker.
    QuickFormat,
}

#[derive(Debug, Clone, Copy)]
pub struct WipeOptions {
    pub verify_before_wipe: bool,
    pub bypass_backup_checks: bool,
}

impl From<bool> for WipeOptions {
    fn from(verify_before_wipe: bool) -> Self {
        Self {
            verify_before_wipe,
            bypass_backup_checks: false,
        }
    }
}

/// Wipes a protected source, applying the explicit backup and hash-check choices.
pub fn wipe(
    store: &Store,
    resolver: &dyn RootResolver,
    project_id: &str,
    source_id: &str,
    method: WipeMethod,
    options: impl Into<WipeOptions>,
    handle: &JobHandle,
) -> Result<(), String> {
    let WipeOptions {
        verify_before_wipe,
        bypass_backup_checks,
    } = options.into();
    let Assessed {
        device,
        catalog,
        assessment,
        source,
    } = assess(store, resolver, project_id, source_id)?;
    if let Some(reason) = &assessment.wipe_blocking_reason {
        return Err(reason.clone());
    }
    if !source.offer_wipe || (!bypass_backup_checks && !assessment.status.wipe_eligible) {
        return Err(assessment
            .status
            .blocking_reason
            .unwrap_or_else(|| "Wiping is disabled for this source".into()));
    }
    let root = assessment.root.clone().ok_or("device is not connected")?;
    let known: Vec<(String, Option<String>)> = assessment
        .known
        .iter()
        .filter(|(rel, _)| {
            assessment.device_files.iter().any(|file| {
                file.path == assessment.device_path(rel)
                    && file.state != crate::plan::SafeCopyState::Excluded
            })
        })
        .filter(|(_, id)| bypass_backup_checks || id.is_some())
        .map(|(rel, id)| (assessment.device_path(rel), id.clone()))
        .collect();
    if verify_before_wipe && known.iter().any(|(_, id)| id.is_none()) {
        return Err(
            "Some files have no verified identity. Disable file verification explicitly to wipe them."
                .into(),
        );
    }
    handle.update(|j| {
        j.label = format!("Wipe {}", device.name);
        j.files_total = known.len();
        j.bytes_total = if verify_before_wipe {
            assessment.files.iter().map(|f| f.size).sum()
        } else {
            0
        };
        j.state = if verify_before_wipe {
            JobState::Verifying
        } else {
            JobState::Running
        };
        if !verify_before_wipe {
            j.warnings
                .push("File contents were not re-verified before wiping.".into());
        }
        if bypass_backup_checks {
            j.warnings.push(
                "Backup-eligibility checks were bypassed; files may not be backed up.".into(),
            );
        }
    });

    for (path, id) in known.iter().filter(|_| verify_before_wipe) {
        handle.checkpoint().map_err(|_| "cancelled".to_string())?;
        handle.update(|j| j.current_file = Some(path.clone()));
        let record = catalog
            .record(
                id.as_deref()
                    .ok_or_else(|| format!("{path}: missing file identity"))?,
            )
            .ok_or_else(|| format!("{path}: missing catalog record"))?;
        let actual = hash_file(&join_relative(&root, path), record.hash_algo, |n| {
            handle.add_bytes(n);
            handle.checkpoint().is_ok()
        })
        .map_err(|e| format!("{path}: {e}"))?;
        if actual != record.hash {
            return Err(format!(
                "{path} changed since it was backed up; nothing was wiped"
            ));
        }
        handle.update(|j| j.files_done += 1);
    }
    handle.checkpoint().map_err(|_| "cancelled".to_string())?;
    handle.update(|j| {
        j.state = JobState::Running;
        j.current_file = None;
    });

    let removed: Vec<FileCopy> = match method {
        WipeMethod::DeleteFiles => {
            for (path, _) in &known {
                std::fs::remove_file(join_relative(&root, path))
                    .map_err(|e| format!("{path}: {e}"))?;
                if !verify_before_wipe {
                    handle.update(|j| j.files_done += 1);
                }
            }
            let _ = remove_backup_folder(&root);
            let deleted_paths: std::collections::HashSet<_> =
                known.iter().map(|(path, _)| path.as_str()).collect();
            catalog
                .copies_under(&device.id, "")
                .filter(|copy| deleted_paths.contains(copy.path.as_str()))
                .map(|copy| mark_removed(&copy.file_id, &device.id, &copy.path))
                .collect()
        }
        WipeMethod::QuickFormat => {
            let formatted = quick_format(&root, &device)?;
            let removed: Vec<_> = catalog
                .copies_under(&device.id, "")
                .map(|c| mark_removed(&c.file_id, &device.id, &c.path))
                .collect();
            // The erase succeeded; retire old copies even if remount/relink fails.
            store.put_all(&removed).map_err(|e| e.to_string())?;
            let mounted_root = formatted.mounted_root()?;
            crate::devices::relink_device(
                store,
                &device.id,
                mounted_root
                    .to_str()
                    .ok_or("volume path is not valid UTF-8")?,
            )
            .map_err(|e| format!("volume was formatted, but could not be relinked: {e}"))?;
            if !verify_before_wipe {
                handle.update(|j| j.files_done = j.files_total);
            }
            return Ok(());
        }
    };
    store.put_all(&removed).map_err(|e| e.to_string())
}

fn mark_removed(file_id: &str, device_id: &str, path: &str) -> FileCopy {
    FileCopy {
        id: FileCopy::id_for(file_id, device_id, path),
        file_id: file_id.into(),
        device_id: device_id.into(),
        path: path.into(),
        verified_at: chrono::Utc::now().timestamp_millis(),
        removed: true,
    }
}
