use crate::domain::{FileCopy, FileRecord, SafeCopyOverride};
use crate::store::{Store, StoreResult};
use std::collections::HashMap;

/// In-memory index of known file copies, built once per planning pass.
#[derive(Default)]
pub struct Catalog {
    records: HashMap<String, FileRecord>,
    by_location: HashMap<(String, String), FileCopy>,
    paths_by_file: HashMap<String, HashMap<String, Vec<String>>>,
    safe_copy_overrides: Vec<SafeCopyOverride>,
}

impl Catalog {
    pub fn load(store: &Store) -> StoreResult<Self> {
        Ok(Self::from_parts(
            store.list::<FileRecord>()?,
            store.list::<FileCopy>()?,
            store.list::<SafeCopyOverride>()?,
        ))
    }

    pub fn from_parts(
        records: Vec<FileRecord>,
        copies: Vec<FileCopy>,
        safe_copy_overrides: Vec<SafeCopyOverride>,
    ) -> Self {
        let mut catalog = Self {
            records: records.into_iter().map(|r| (r.id.clone(), r)).collect(),
            safe_copy_overrides,
            ..Default::default()
        };
        for copy in copies.into_iter().filter(|c| !c.removed) {
            catalog
                .by_location
                .insert((copy.device_id.clone(), copy.path.clone()), copy);
        }
        for copy in catalog.by_location.values() {
            catalog
                .paths_by_file
                .entry(copy.file_id.clone())
                .or_default()
                .entry(copy.device_id.clone())
                .or_default()
                .push(copy.path.clone());
        }
        catalog
    }

    pub fn record(&self, file_id: &str) -> Option<&FileRecord> {
        self.records.get(file_id)
    }

    /// The known file at a device location, if its recorded size still matches.
    pub fn file_at(&self, device_id: &str, path: &str, size: Option<u64>) -> Option<&FileRecord> {
        let copy = self
            .by_location
            .get(&(device_id.to_string(), path.to_string()))?;
        let record = self.records.get(&copy.file_id)?;
        size.is_none_or(|s| s == record.size).then_some(record)
    }

    /// The live copy claim at an exact device location.
    pub fn copy_at(&self, device_id: &str, path: &str) -> Option<&FileCopy> {
        self.by_location
            .get(&(device_id.to_string(), path.to_string()))
    }

    pub fn has_copy_on(&self, file_id: &str, device_id: &str) -> bool {
        self.paths_by_file
            .get(file_id)
            .is_some_and(|d| d.contains_key(device_id))
    }

    pub fn has_safe_copy_override(&self, file_id: &str, device_id: &str, space_id: &str) -> bool {
        self.safe_copy_overrides.iter().any(|override_| {
            override_.file_id == file_id
                && override_.destination_device_id == device_id
                && override_.space_id == space_id
        })
    }

    pub fn safe_copy_overrides_at<'a>(
        &'a self,
        device_id: &'a str,
        path: &'a str,
    ) -> impl Iterator<Item = &'a SafeCopyOverride> + 'a {
        self.safe_copy_overrides.iter().filter(move |override_| {
            (override_.destination_device_id == device_id && override_.destination_path == path)
                || (override_.source_device_id == device_id && override_.source_path == path)
        })
    }

    pub fn safe_copy_overrides_for_destination<'a>(
        &'a self,
        device_id: &'a str,
        path: &'a str,
    ) -> impl Iterator<Item = &'a SafeCopyOverride> + 'a {
        self.safe_copy_overrides.iter().filter(move |override_| {
            override_.destination_device_id == device_id && override_.destination_path == path
        })
    }

    /// Includes collision-renamed copies (`name (n).ext`) created by copy_verified.
    pub fn has_copy_for_target(&self, file_id: &str, device_id: &str, target: &str) -> bool {
        let Some(copies) = self
            .paths_by_file
            .get(file_id)
            .and_then(|devices| devices.get(device_id))
        else {
            return false;
        };
        let path = std::path::Path::new(target);
        let stem = path.file_stem().and_then(|p| p.to_str()).unwrap_or("");
        let extension = path
            .extension()
            .and_then(|p| p.to_str())
            .map(|ext| format!(".{ext}"))
            .unwrap_or_default();
        let prefix = format!("{stem} (");
        let suffix = format!("){extension}");
        copies.iter().any(|copy_path| {
            if copy_path == target {
                return true;
            }
            let candidate = std::path::Path::new(copy_path);
            if candidate.parent() != path.parent() {
                return false;
            }

            candidate
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_prefix(&prefix))
                .and_then(|name| name.strip_suffix(&suffix))
                .is_some_and(|number| number.parse::<u64>().is_ok_and(|n| n > 0))
        })
    }

    /// Known copies on a device whose path is below `folder` (`""` = whole device).
    pub fn copies_under<'a>(
        &'a self,
        device_id: &'a str,
        folder: &'a str,
    ) -> impl Iterator<Item = &'a FileCopy> + 'a {
        let prefix = if folder.is_empty() {
            String::new()
        } else {
            format!("{}/", folder.trim_end_matches('/'))
        };
        self.by_location
            .values()
            .filter(move |c| c.device_id == device_id && c.path.starts_with(&prefix))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copy(file_id: &str, device: &str, path: &str, removed: bool) -> FileCopy {
        FileCopy {
            id: FileCopy::id_for(file_id, device, path),
            file_id: file_id.into(),
            device_id: device.into(),
            path: path.into(),
            removed,
            ..Default::default()
        }
    }

    #[test]
    fn target_lookup_preserves_exact_and_collision_renamed_copy_rules() {
        for (candidate, expected) in [
            ("Trip A/Photo.JPG", true),
            ("Trip A/Photo (1).JPG", true),
            ("Trip A/Photo (123).JPG", true),
            ("Trip A/Photo (0).JPG", false),
            ("Trip A/Photo (no).JPG", false),
            ("Trip A/Photo (1).jpg", false),
            ("Trip A/photo.JPG", false),
            ("Trip B/Photo.JPG", false),
            ("Trip A/subfolder/Photo (1).JPG", false),
        ] {
            let catalog = Catalog::from_parts(
                Vec::new(),
                vec![copy("file", "ssd", candidate, false)],
                Vec::new(),
            );
            assert_eq!(
                catalog.has_copy_for_target("file", "ssd", "Trip A/Photo.JPG"),
                expected,
                "{candidate}"
            );
            assert!(!catalog.has_copy_for_target("other-file", "ssd", "Trip A/Photo.JPG"));
            assert!(!catalog.has_copy_for_target("file", "other-device", "Trip A/Photo.JPG"));
        }
    }

    #[test]
    fn target_index_excludes_removed_and_replaced_location_claims() {
        let catalog = Catalog::from_parts(
            Vec::new(),
            vec![
                copy("old", "ssd", "Photo.JPG", false),
                copy("new", "ssd", "Photo.JPG", false),
                copy("removed", "ssd", "Photo (1).JPG", true),
            ],
            Vec::new(),
        );
        assert!(catalog.has_copy_for_target("new", "ssd", "Photo.JPG"));
        for id in ["old", "removed"] {
            assert!(!catalog.has_copy_for_target(id, "ssd", "Photo.JPG"));
            assert!(!catalog.has_copy_on(id, "ssd"));
        }
    }
}
