use super::entity::impl_entity;
use chrono::{Datelike, TimeZone, Timelike, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectGranularity {
    #[default]
    Minute,
    Day,
    Year,
}

impl ProjectGranularity {
    pub fn bucket(self, time: i64) -> Option<i64> {
        let date = Utc.timestamp_millis_opt(time).single()?;
        let start = match self {
            Self::Minute => date.with_second(0)?.with_nanosecond(0)?,
            Self::Day => date.date_naive().and_hms_opt(0, 0, 0)?.and_utc(),
            Self::Year => Utc.with_ymd_and_hms(date.year(), 1, 1, 0, 0, 0).single()?,
        };
        Some(start.timestamp_millis())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ProjectCaptureRange {
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub granularity: ProjectGranularity,
    pub range_is_exact: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectClip {
    pub device_id: String,
    /// Portable device-relative catalog path.
    pub path: String,
    pub size: u64,
    #[serde(default)]
    pub modified_ms: Option<i64>,
    #[serde(default)]
    pub file_id: Option<String>,
    #[serde(default)]
    pub capture_time: Option<i64>,
}

impl ProjectClip {
    pub fn matches(
        &self,
        device_id: &str,
        path: &str,
        size: u64,
        modified_ms: Option<i64>,
        file_id: Option<&str>,
    ) -> bool {
        if let Some((selected, file)) = self.file_id.as_deref().zip(file_id) {
            return selected == file;
        }
        self.device_id == device_id
            && self.path == path
            && self.size == size
            && self
                .modified_ms
                .is_none_or(|time| Some(time) == modified_ms)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectClipSelection {
    pub files: Vec<ProjectClip>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Project {
    pub id: String,
    pub space_id: String,
    pub name: String,
    pub values: BTreeMap<String, String>,
    pub archived: bool,
    /// Shared across global-mode spaces; space_id retains the origin.
    pub global: bool,
    /// Inclusive UTC bounds in Unix milliseconds. Unknown-zone captures remain
    /// unassigned until a timezone policy is configured. Both absent on legacy projects.
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub granularity: ProjectGranularity,
    /// True for explicit UTC instants computed from local calendar input.
    /// False preserves the UTC bucket semantics of older synced projects.
    pub range_is_exact: bool,
    /// Authoritative when present; None preserves legacy single-range matching.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_ranges: Option<Vec<ProjectCaptureRange>>,
    pub clip_selections: Vec<ProjectClipSelection>,
    pub color: String,
}
impl_entity!(Project, Project);

impl Default for Project {
    fn default() -> Self {
        Self {
            id: String::new(),
            space_id: String::new(),
            name: String::new(),
            values: BTreeMap::new(),
            archived: false,
            global: false,
            start_time: None,
            end_time: None,
            granularity: ProjectGranularity::Minute,
            range_is_exact: false,
            capture_ranges: None,
            clip_selections: Vec::new(),
            color: "#3b82f6".into(),
        }
    }
}

impl ProjectCaptureRange {
    pub fn capture_range(&self) -> Result<Option<(i64, i64)>, String> {
        match (self.start_time, self.end_time) {
            (None, None) => Ok(None),
            (Some(start), Some(end)) => {
                let bound = |time| {
                    if self.range_is_exact {
                        Utc.timestamp_millis_opt(time).single().map(|_| time)
                    } else {
                        self.granularity.bucket(time)
                    }
                };
                let start = bound(start).ok_or("Invalid project start time")?;
                let end = bound(end).ok_or("Invalid project end time")?;
                if start > end {
                    return Err("Project start time must not be after end time".into());
                }
                Ok(Some((start, end)))
            }
            _ => Err("Project start and end times must both be set".into()),
        }
    }

    pub fn matches_capture_time(&self, capture_time: Option<i64>) -> bool {
        let Some(time) = capture_time.and_then(|t| {
            if self.range_is_exact {
                Some(t)
            } else {
                self.granularity.bucket(t)
            }
        }) else {
            return false;
        };
        self.capture_range()
            .ok()
            .flatten()
            .is_some_and(|(start, end)| start <= time && time <= end)
    }
}

impl Project {
    pub fn explicitly_selects_clip(
        &self,
        device_id: &str,
        path: &str,
        size: u64,
        modified_ms: Option<i64>,
        file_id: Option<&str>,
    ) -> bool {
        self.clip_selections.iter().any(|selection| {
            selection
                .files
                .iter()
                .any(|file| file.matches(device_id, path, size, modified_ms, file_id))
        })
    }

    pub fn belongs_to(&self, space: &super::Space) -> bool {
        if space.use_global_projects {
            self.global
        } else {
            !self.global && self.space_id == space.id
        }
    }

    pub fn ranges(&self) -> Vec<ProjectCaptureRange> {
        self.capture_ranges.clone().unwrap_or_else(|| {
            vec![ProjectCaptureRange {
                start_time: self.start_time,
                end_time: self.end_time,
                granularity: self.granularity,
                range_is_exact: self.range_is_exact,
            }]
        })
    }

    pub fn capture_ranges(&self) -> Result<Vec<(i64, i64)>, String> {
        self.ranges()
            .iter()
            .map(ProjectCaptureRange::capture_range)
            .collect::<Result<Vec<_>, _>>()
            .map(|ranges| ranges.into_iter().flatten().collect())
    }

    pub fn matches_capture_time(&self, capture_time: Option<i64>) -> bool {
        self.ranges()
            .iter()
            .any(|range| range.matches_capture_time(capture_time))
    }
}

/// Validates the entire space, including updates arriving through sync.
pub fn validate_project_ranges(projects: &[Project], allow_overlap: bool) -> Result<(), String> {
    for project in projects {
        project.capture_ranges()?;
        for selection in &project.clip_selections {
            if selection.files.is_empty() {
                return Err("A clip selection must contain files".into());
            }
            for file in &selection.files {
                if file.device_id.is_empty()
                    || file.path.is_empty()
                    || file.path.starts_with('/')
                    || file.path.contains('\\')
                    || file
                        .path
                        .split('/')
                        .any(|part| part.is_empty() || part == "." || part == "..")
                {
                    return Err("Invalid selected clip identity".into());
                }
                if file
                    .capture_time
                    .is_some_and(|time| Utc.timestamp_millis_opt(time).single().is_none())
                {
                    return Err("Invalid selected clip capture time".into());
                }
            }
        }
    }
    if allow_overlap {
        return Ok(());
    }
    let active: Vec<&Project> = projects
        .iter()
        .filter(|project| !project.archived)
        .collect();
    for (index, project) in active.iter().enumerate() {
        for other in &active[index + 1..] {
            for range in project.ranges() {
                let Some((start, end)) = range.capture_range()? else {
                    continue;
                };
                for other_range in other.ranges() {
                    let Some((other_start, other_end)) = other_range.capture_range()? else {
                        continue;
                    };
                    // Each range's bucket includes the entire final minute/day/year.
                    if range.matches_capture_time(Some(other_start))
                        || range.matches_capture_time(Some(other_end))
                        || other_range.matches_capture_time(Some(start))
                        || other_range.matches_capture_time(Some(end))
                    {
                        return Err(format!(
                            "Project ranges overlap: {} and {}",
                            project.name, other.name
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}
