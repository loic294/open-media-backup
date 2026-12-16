use super::*;
use crate::domain::{
    validate_project_ranges, FileRule, HashAlgo, Project, ProjectCaptureRange, ProjectClip,
    ProjectClipSelection, ProjectGranularity, ProjectScope, RuleExpr, Source, Space,
};
use crate::testing::Fixture;
use chrono::{DateTime, Utc};
use std::collections::HashMap;

fn time(value: &str) -> i64 {
    value.parse::<DateTime<Utc>>().unwrap().timestamp_millis()
}

fn project(id: &str, start: &str, end: &str, granularity: ProjectGranularity) -> Project {
    Project {
        id: id.into(),
        name: id.into(),
        space_id: "space".into(),
        start_time: Some(time(start)),
        end_time: Some(time(end)),
        granularity,
        ..Default::default()
    }
}

#[test]
fn legacy_serialization_defaults_and_new_fields_round_trip() {
    let legacy: Project = serde_json::from_str(r#"{"id":"old","name":"Old"}"#).unwrap();
    assert!(legacy.capture_ranges().unwrap().is_empty());
    assert!(!legacy.matches_capture_time(Some(0)));
    assert_eq!(legacy.granularity, ProjectGranularity::Minute);
    assert!(!legacy.range_is_exact);
    assert!(!legacy.global);
    let space: Space = serde_json::from_str(r#"{"id":"space"}"#).unwrap();
    assert_eq!(space.final_copies_required, 2);
    assert_eq!(space.hash_algo, HashAlgo::Blake3);
    assert!(space.allow_project_overlap);
    assert!(!space.use_global_projects);
    assert_eq!(space.temporary_copies_per_final, 0);
    assert!(!space.skip_counts_as_safe_copy);
    let explicit_xxh64: Space =
        serde_json::from_str(r#"{"id":"space","hash_algo":"xxh64"}"#).unwrap();
    assert_eq!(explicit_xxh64.hash_algo, HashAlgo::Xxh64);
    let mut enabled_skip_copy = space.clone();
    enabled_skip_copy.skip_counts_as_safe_copy = true;
    assert_eq!(
        serde_json::from_value::<Space>(serde_json::to_value(&enabled_skip_copy).unwrap()).unwrap(),
        enabled_skip_copy
    );
    let mut source: Source = serde_json::from_str(r#"{"id":"source"}"#).unwrap();
    assert_eq!(source.project_scope, ProjectScope::All);
    source.project_scope = ProjectScope::Selected {
        project_ids: vec!["p".into()],
    };
    assert_eq!(
        serde_json::from_value::<Source>(serde_json::to_value(&source).unwrap()).unwrap(),
        source
    );
    let p = project(
        "p",
        "2026-01-01T00:00:00Z",
        "2026-01-02T00:00:00Z",
        ProjectGranularity::Day,
    );
    assert_eq!(
        serde_json::from_value::<Project>(serde_json::to_value(&p).unwrap()).unwrap(),
        p
    );
}

#[test]
fn explicit_clips_override_dates_without_selecting_gaps_and_removal_restores_matching() {
    let fx = Fixture::new();
    for name in ["A.MP4", "B.MP4", "C.MP4", "UNKNOWN.MP4"] {
        fx.write_card_file(&format!("DCIM/Trip A/{name}"), b"x");
    }
    let mut dated = project(
        "dated",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
        ProjectGranularity::Day,
    );
    dated.values.insert("client".into(), "dates".into());
    let mut owner = fx.project.clone();
    owner.clip_selections = vec![ProjectClipSelection {
        files: ["A.MP4", "C.MP4", "UNKNOWN.MP4"]
            .map(|name| ProjectClip {
                device_id: "card".into(),
                path: format!("DCIM/Trip A/{name}"),
                size: 1,
                modified_ms: None,
                file_id: None,
                capture_time: None,
            })
            .into(),
    }];
    fx.store.put_all(&[dated.clone(), owner.clone()]).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    destination.use_backup_marker = false;
    destination.subfolder_per_source = false;
    fx.store.put(&destination).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let catalog = Catalog::load(&fx.store).unwrap();
    let files = source_files(ctx.source_root.as_deref(), "DCIM", "card", &catalog);
    let captures = HashMap::from([
        ("Trip A/A.MP4".into(), time("2026-01-01T01:00:00Z")),
        ("Trip A/B.MP4".into(), time("2026-01-01T02:00:00Z")),
        ("Trip A/C.MP4".into(), time("2026-01-01T03:00:00Z")),
    ]);
    let planned = classify_files_with_capture_times(&ctx, &catalog, files.clone(), &captures, None);
    assert_eq!(planned.len(), 4);
    for file in &planned {
        let expected = if file.rel_path == "Trip A/B.MP4" {
            "dated"
        } else {
            "project"
        };
        assert_eq!(file.project_id.as_deref(), Some(expected));
        assert_eq!(file.category, Category::ToTransfer);
        assert_eq!(
            file.target_path,
            Some(format!(
                "{}/{path}",
                if expected == "dated" { "dated" } else { "Trip" },
                path = file.rel_path
            ))
        );
    }
    // Filtering out the owner must not let other projects steal the clips.
    let mut scoped = ctx;
    scoped.source.project_scope = ProjectScope::Selected {
        project_ids: vec!["dated".into()],
    };
    let planned =
        classify_files_with_capture_times(&scoped, &catalog, files.clone(), &captures, None);
    assert!(planned
        .iter()
        .filter(|file| file.rel_path != "Trip A/B.MP4")
        .all(|file| file.project_id.is_none() && file.category == Category::Ignored));
    owner.clip_selections.clear();
    fx.store.put(&owner).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let restored = classify_files_with_capture_times(&ctx, &catalog, files, &captures, None);
    assert_eq!(
        restored
            .iter()
            .filter(|file| file.project_id.as_deref() == Some("dated"))
            .count(),
        3
    );
    assert_eq!(
        restored
            .iter()
            .find(|file| file.rel_path.ends_with("UNKNOWN.MP4"))
            .unwrap()
            .project_id,
        None
    );
}

#[test]
fn selected_clip_identity_does_not_match_reused_names_or_other_devices() {
    let file = ProjectClip {
        device_id: "card".into(),
        path: "DCIM/Trip A/Clip.MP4".into(),
        size: 100,
        modified_ms: Some(12),
        file_id: None,
        capture_time: None,
    };
    assert!(file.matches("card", &file.path, 100, Some(12), None));
    for (device, path, size, modified) in [
        ("other", file.path.as_str(), 100, Some(12)),
        ("card", "DCIM/Trip A/clip.MP4", 100, Some(12)),
        ("card", r"DCIM\Trip A\Clip.MP4", 100, Some(12)),
        ("card", file.path.as_str(), 101, Some(12)),
        ("card", file.path.as_str(), 100, Some(13)),
    ] {
        assert!(!file.matches(device, path, size, modified, None));
    }
    let hashed = ProjectClip {
        file_id: Some("blake3:original".into()),
        ..file
    };
    assert!(hashed.matches("backup", "Renamed.MP4", 100, None, Some("blake3:original")));
    assert!(!hashed.matches("card", &hashed.path, 100, Some(12), Some("blake3:changed")));
}

#[test]
fn global_projects_route_in_other_spaces_and_local_mode_excludes_them() {
    let fx = Fixture::new();
    let space = Space {
        use_global_projects: true,
        ..fx.space.clone()
    };
    fx.store.put(&space).unwrap();
    let shared = Project {
        id: "shared".into(),
        space_id: "origin".into(),
        global: true,
        ..project(
            "shared",
            "2026-01-01T00:00:00Z",
            "2026-01-01T00:00:00Z",
            ProjectGranularity::Day,
        )
    };
    fx.store.put(&shared).unwrap();
    let mut source = fx.source.clone();
    source.project_scope = ProjectScope::Selected {
        project_ids: vec![shared.id.clone()],
    };
    fx.store.put(&source).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    destination.subfolder_per_source = false;
    fx.store.put(&destination).unwrap();
    fx.write_card_file("DCIM/A.JPG", b"x");
    let context = WorkspaceContext {
        space_id: space.id.clone(),
        project_id: Some(shared.id.clone()),
    };
    let ctx = resolve_workspace_flow(&fx.store, &fx.resolver, &context, &fx.flow.id).unwrap();
    assert!(ctx.config_error.is_none(), "{:?}", ctx.config_error);
    assert_eq!(ctx.projects, vec![shared.clone()]);
    let catalog = Catalog::load(&fx.store).unwrap();
    let files = source_files(ctx.source_root.as_deref(), "DCIM", "card", &catalog);
    let captures = HashMap::from([("A.JPG".into(), time("2026-01-01T12:00:00Z"))]);
    let planned = classify_files_with_capture_times(&ctx, &catalog, files, &captures, None);
    assert_eq!(planned.len(), 1);
    assert_eq!(planned[0].project_id.as_deref(), Some("shared"));
    assert_eq!(planned[0].target_path.as_deref(), Some("shared/A.JPG"));
    assert_eq!(planned[0].category, Category::ToTransfer);
    // The legacy flow wrapper must use the flow's space, not the project's origin.
    assert!(resolve_flow(&fx.store, &fx.resolver, "shared", &fx.flow.id).is_ok());
    fx.store.put(&fx.space).unwrap();
    assert!(context.load(&fx.store).is_err());
    let local_context = WorkspaceContext {
        project_id: None,
        ..context
    };
    let local =
        resolve_workspace_flow(&fx.store, &fx.resolver, &local_context, &fx.flow.id).unwrap();
    assert!(local.projects.iter().all(|p| !p.global));
    assert!(local
        .config_error
        .unwrap()
        .contains("Source references a project"));
}

#[test]
fn capture_buckets_are_inclusive_and_missing_capture_never_matches() {
    let mut p = project(
        "p",
        "2026-01-01T12:34:00Z",
        "2026-01-01T12:34:00Z",
        ProjectGranularity::Minute,
    );
    assert!(p.matches_capture_time(Some(time("2026-01-01T12:34:59.999Z"))));
    assert!(!p.matches_capture_time(Some(time("2026-01-01T12:35:00Z"))));
    assert!(!p.matches_capture_time(None));
    p.granularity = ProjectGranularity::Day;
    assert!(p.matches_capture_time(Some(time("2026-01-01T23:59:59.999Z"))));
    p.granularity = ProjectGranularity::Year;
    assert!(p.matches_capture_time(Some(time("2026-12-31T23:59:59.999Z"))));
    assert!(!p.matches_capture_time(Some(time("2027-01-01T00:00:00Z"))));
    assert_eq!(ProjectGranularity::Minute.bucket(-1), Some(-60_000));
    p.end_time = None;
    assert!(p.capture_ranges().is_err());
}

#[test]
fn explicit_local_day_bounds_survive_round_trip_and_match_without_utc_bucketing() {
    // Los Angeles spring-forward day is 23 hours, with both bounds stored in UTC.
    let mut p = project(
        "local",
        "2026-03-08T08:00:00Z",
        "2026-03-09T06:59:59.999Z",
        ProjectGranularity::Day,
    );
    p.range_is_exact = true;
    let p: Project = serde_json::from_value(serde_json::to_value(p).unwrap()).unwrap();
    let (start, end) = p.capture_ranges().unwrap()[0];
    assert_eq!(end - start + 1, 23 * 60 * 60 * 1000);
    assert!(p.matches_capture_time(Some(start)));
    assert!(p.matches_capture_time(Some(end)));
    assert!(!p.matches_capture_time(Some(start - 1)));
    assert!(!p.matches_capture_time(Some(end + 1)));
    assert!(!p.matches_capture_time(None));
    let overlapping = project(
        "legacy",
        "2026-03-09T06:59:00Z",
        "2026-03-09T06:59:00Z",
        ProjectGranularity::Minute,
    );
    assert!(validate_project_ranges(&[p.clone(), overlapping], false).is_err());
    let mut next = p.clone();
    next.start_time = Some(end + 1);
    next.end_time = Some(end + 60_000);
    assert!(validate_project_ranges(&[p.clone(), next.clone()], false).is_ok());
    next.start_time = Some(end);
    assert!(validate_project_ranges(&[p, next], false).is_err());
}

#[test]
fn overlap_validation_includes_shared_endpoints_and_mixed_granularity() {
    let mut a = project(
        "a",
        "2026-01-01T10:00:00Z",
        "2026-01-01T12:00:00Z",
        ProjectGranularity::Minute,
    );
    let mut b = project(
        "b",
        "2026-01-01T12:00:00Z",
        "2026-01-01T13:00:00Z",
        ProjectGranularity::Minute,
    );
    assert!(validate_project_ranges(&[a.clone(), b.clone()], true).is_ok());
    assert!(validate_project_ranges(&[a.clone(), b.clone()], false).is_err());
    let mut archived = b.clone();
    archived.archived = true;
    assert!(validate_project_ranges(&[a.clone(), archived], false).is_ok());
    b.start_time = Some(time("2026-01-01T12:01:00Z"));
    assert!(validate_project_ranges(&[a.clone(), b.clone()], false).is_ok());
    a.granularity = ProjectGranularity::Day;
    assert!(validate_project_ranges(&[a, b], false).is_err());
}

#[test]
fn multiple_capture_ranges_round_trip_match_independently_and_validate_all_bounds() {
    let mut p = project(
        "multiple",
        "2026-01-01T12:34:00Z",
        "2026-01-01T12:34:00Z",
        ProjectGranularity::Minute,
    );
    let second = ProjectCaptureRange {
        start_time: Some(time("2026-03-08T08:00:00Z")),
        end_time: Some(time("2026-03-09T06:59:59.999Z")),
        granularity: ProjectGranularity::Day,
        range_is_exact: true,
    };
    p.capture_ranges = Some(vec![p.ranges()[0], second, second]);
    let restored: Project = serde_json::from_value(serde_json::to_value(&p).unwrap()).unwrap();
    assert_eq!(restored, p);
    assert!(p.matches_capture_time(Some(time("2026-01-01T12:34:59.999Z"))));
    assert!(p.matches_capture_time(second.end_time));
    assert!(!p.matches_capture_time(Some(time("2026-02-01T00:00:00Z"))));
    assert!(!p.matches_capture_time(Some(second.end_time.unwrap() + 1)));
    assert!(validate_project_ranges(&[p.clone()], false).is_ok());
    let gap = project(
        "gap",
        "2026-02-01T00:00:00Z",
        "2026-02-01T00:00:00Z",
        ProjectGranularity::Day,
    );
    assert!(validate_project_ranges(&[p.clone(), gap], false).is_ok());
    let other = project(
        "other",
        "2026-03-09T06:59:00Z",
        "2026-03-09T06:59:00Z",
        ProjectGranularity::Minute,
    );
    assert!(validate_project_ranges(&[p.clone(), other], false).is_err());
    p.capture_ranges.as_mut().unwrap()[1].end_time = None;
    assert!(p.capture_ranges().is_err());
    p.capture_ranges.as_mut().unwrap()[1].end_time = Some(0);
    assert!(p.capture_ranges().is_err());
    p.capture_ranges = Some(vec![]);
    assert!(p.capture_ranges().unwrap().is_empty());
    assert!(!p.matches_capture_time(p.start_time));
}

#[test]
fn multiple_ranges_trigger_metadata_extraction_and_route_each_clip_only_once() {
    let fx = Fixture::new();
    for (name, date) in [
        ("FIRST", "2026-01-01T12:00:00Z"),
        ("GAP", "2026-02-01T12:00:00Z"),
        ("SECOND", "2026-03-01T12:00:00Z"),
    ] {
        fx.write_card_file(&format!("DCIM/{name}.MP4"), b"video");
        fx.write_card_file(
            &format!("DCIM/{name}M01.XML"),
            format!(r#"<NonRealTimeMeta><CreationDate value="{date}"/></NonRealTimeMeta>"#)
                .as_bytes(),
        );
    }
    let mut p = fx.project.clone();
    let first = ProjectCaptureRange {
        start_time: Some(time("2026-01-01T00:00:00Z")),
        end_time: Some(time("2026-01-01T00:00:00Z")),
        granularity: ProjectGranularity::Day,
        range_is_exact: false,
    };
    let second = ProjectCaptureRange {
        start_time: Some(time("2026-03-01T12:00:00Z")),
        end_time: Some(time("2026-03-01T12:00:59.999Z")),
        range_is_exact: true,
        granularity: ProjectGranularity::Minute,
    };
    // No legacy bounds: classification must inspect the range collection.
    p.start_time = None;
    p.end_time = None;
    p.capture_ranges = Some(vec![first, second, second]);
    fx.store.put(&p).unwrap();
    assert_eq!(fx.store.get::<Project>(&p.id).unwrap().unwrap(), p);
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    destination.use_backup_marker = false;
    fx.store.put(&destination).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let catalog = Catalog::load(&fx.store).unwrap();
    let planned = classify_flow(&ctx, &catalog, None);
    for name in ["FIRST", "SECOND"] {
        let clips: Vec<_> = planned
            .iter()
            .filter(|file| file.rel_path == format!("{name}.MP4"))
            .collect();
        assert_eq!(clips.len(), 1);
        assert_eq!(clips[0].project_id.as_deref(), Some(p.id.as_str()));
        assert_eq!(clips[0].category, Category::ToTransfer);
    }
    let gap = planned
        .iter()
        .find(|file| file.rel_path == "GAP.MP4")
        .unwrap();
    assert_eq!(gap.project_id, None);
    assert_eq!(gap.category, Category::Ignored);
}

#[test]
fn routes_each_matching_project_using_its_values_not_the_selection() {
    let fx = Fixture::new();
    let mut space = fx.space.clone();
    space.variables.push(crate::domain::VariableDef {
        name: "project_name".into(),
        default_value: String::new(),
        required: true,
    });
    fx.store.put(&space).unwrap();
    fx.write_card_file("DCIM/A.JPG", b"x");
    let mut a = project(
        "a",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
        ProjectGranularity::Day,
    );
    let mut b = a.clone();
    a.values.insert("client".into(), "Alice".into());
    b.id = "b".into();
    b.name = "b".into();
    b.values.insert("client".into(), "Bob".into());
    let mut archived = a.clone();
    archived.id = "archived".into();
    archived.archived = true;
    fx.store.put_all(&[a, b, archived]).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{client}/{project_name}".into();
    destination.subfolder_per_source = false;
    fx.store.put(&destination).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    assert!(ctx.config_error.is_none());
    let catalog = Catalog::load(&fx.store).unwrap();
    let files = source_files(ctx.source_root.as_deref(), "DCIM", "card", &catalog);
    let captures = HashMap::from([("A.JPG".into(), time("2026-01-01T23:59:59.999Z"))]);
    let planned = classify_files_with_capture_times(&ctx, &catalog, files.clone(), &captures, None);
    assert_eq!(planned.len(), 2);
    let mut targets: Vec<_> = planned
        .iter()
        .map(|file| file.target_path.as_deref().unwrap())
        .collect();
    targets.sort();
    assert_eq!(targets, ["Alice/a/A.JPG", "Bob/b/A.JPG"]);
    let failed_route = planned
        .iter()
        .find(|file| file.project_id.as_deref() == Some("a"))
        .unwrap();
    let failures = HashMap::from([(failed_route.failure_key(), "copy failed".into())]);
    let retry = classify_files_with_capture_times(
        &ctx,
        &catalog,
        files.clone(),
        &captures,
        Some(&failures),
    );
    assert_eq!(
        retry
            .iter()
            .find(|file| file.project_id.as_deref() == Some("a"))
            .unwrap()
            .category,
        Category::Error
    );
    assert_eq!(
        retry
            .iter()
            .find(|file| file.project_id.as_deref() == Some("b"))
            .unwrap()
            .category,
        Category::ToTransfer
    );
    assert!(planned
        .iter()
        .all(|file| file.category == Category::ToTransfer && file.project_id.is_some()));
    let unassigned =
        classify_files_with_capture_times(&ctx, &catalog, files.clone(), &HashMap::new(), None);
    assert_eq!(unassigned.len(), 1);
    assert_eq!(unassigned[0].project_id, None);
    assert_eq!(unassigned[0].category, Category::Ignored);
    assert_eq!(
        unassigned[0].ignore_reason.as_deref(),
        Some("No matching project to build the destination path")
    );

    let mut source = fx.source.clone();
    source.project_scope = ProjectScope::Selected {
        project_ids: vec!["b".into()],
    };
    fx.store.put(&source).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let selected =
        classify_files_with_capture_times(&ctx, &catalog, files.clone(), &captures, None);
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0].target_path.as_deref(), Some("Bob/b/A.JPG"));

    source.project_scope = ProjectScope::Selected {
        project_ids: vec!["archived".into()],
    };
    fx.store.put(&source).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let archived = classify_files_with_capture_times(&ctx, &catalog, files, &captures, None);
    assert_eq!(archived.len(), 1);
    assert_eq!(archived[0].project_id, None);
}

#[test]
fn condition_rules_filter_each_project_route_during_classification() {
    let fx = Fixture::new();
    fx.write_card_file("DCIM/A.JPG", b"x");
    let mut a = project(
        "a",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
        ProjectGranularity::Day,
    );
    let mut b = a.clone();
    a.values.insert("client".into(), "Acme".into());
    b.id = "b".into();
    b.name = "b".into();
    b.values.insert("client".into(), "Other".into());
    fx.store.put_all(&[a, b]).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    destination.rules = vec![FileRule::condition(RuleExpr::Eq {
        var: "client".into(),
        value: " acme ".into(),
    })];
    fx.store.put(&destination).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let catalog = Catalog::load(&fx.store).unwrap();
    let files = source_files(ctx.source_root.as_deref(), "DCIM", "card", &catalog);
    let capture = HashMap::from([("A.JPG".into(), time("2026-01-01T12:00:00Z"))]);

    let planned = classify_files_with_capture_times(&ctx, &catalog, files.clone(), &capture, None);
    assert_eq!(planned.len(), 2);
    assert_eq!(
        planned
            .iter()
            .find(|file| file.project_id.as_deref() == Some("a"))
            .unwrap()
            .category,
        Category::ToTransfer
    );
    assert_eq!(
        planned
            .iter()
            .find(|file| file.project_id.as_deref() == Some("b"))
            .unwrap()
            .ignore_reason
            .as_deref(),
        Some("Condition not met: client = \" acme \"")
    );
    assert_eq!(
        planned
            .iter()
            .find(|file| file.project_id.as_deref() == Some("b"))
            .unwrap()
            .category,
        Category::Ignored
    );

    let unassigned =
        classify_files_with_capture_times(&ctx, &catalog, files, &HashMap::new(), None);
    assert_eq!(unassigned[0].project_id, None);
    assert_eq!(unassigned[0].category, Category::Ignored);
}

#[test]
fn none_scope_errors_are_visible_for_synced_configuration_and_saves() {
    let fx = Fixture::new();
    let mut source = fx.source.clone();
    source.project_scope = ProjectScope::None;
    fx.store.put(&source).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{ project_name }".into();
    fx.store.put(&destination).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    assert!(ctx
        .config_error
        .unwrap()
        .contains("cannot use project variables"));
}

#[test]
fn synced_overlap_is_a_config_error() {
    let fx = Fixture::new();
    let a = project(
        "a",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
        ProjectGranularity::Day,
    );
    let mut b = a.clone();
    b.id = "b".into();
    fx.store.put_all(&[a, b]).unwrap();
    let mut space = fx.space.clone();
    space.allow_project_overlap = false;
    // Simulate sync bypassing UI save validation; planning must still block it.
    fx.store.put(&space).unwrap();
    assert!(resolve_flow(&fx.store, &fx.resolver, "project", "flow")
        .unwrap()
        .config_error
        .unwrap()
        .contains("overlap"));
}

#[test]
fn embedded_offsets_convert_but_unknown_zone_stays_unassigned() {
    let mut capture = crate::metadata::CaptureTime {
        local_datetime: "2026-01-01T12:00:00".into(),
        utc_offset_seconds: None,
        source: crate::metadata::CaptureTimeSource::ExifOriginal,
    };
    assert_eq!(capture_time_ms(&capture).unwrap(), None);
    capture.utc_offset_seconds = Some(3600);
    assert_eq!(
        capture_time_ms(&capture).unwrap(),
        Some(time("2026-01-01T11:00:00Z"))
    );
}

#[test]
fn mounted_image_without_embedded_capture_is_unassigned_despite_mtime() {
    let fx = Fixture::new();
    let path = fx.write_card_file("DCIM/A.PNG", b"");
    ::image::RgbImage::new(1, 1).save(&path).unwrap();
    let project = project(
        "ranged",
        "2000-01-01T00:00:00Z",
        "2100-01-01T00:00:00Z",
        ProjectGranularity::Year,
    );
    fx.store.put(&project).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    fx.store.put(&destination).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let planned = classify_flow(&ctx, &Catalog::load(&fx.store).unwrap(), None);
    assert_eq!(planned.len(), 1);
    assert_eq!(planned[0].capture_time, None);
    assert_eq!(planned[0].project_id, None);
    assert_eq!(planned[0].category, Category::Ignored);
    assert!(planned[0].modified_ms.is_some());
}

#[test]
fn same_stem_sidecars_inherit_the_media_capture_time_for_project_matching() {
    let fx = Fixture::new();
    fx.write_card_file("DCIM/IMG_001.JPG", b"image");
    fx.write_card_file("DCIM/IMG_001.XMP", b"sidecar");
    fx.write_card_file("DCIM/CLIP.MP4", b"video");
    fx.write_card_file("DCIM/CLIP.XML", b"video sidecar");
    fx.write_card_file("DCIM/IMG_002.XMP", b"different stem");
    fx.write_card_file("DCIM/Nested/IMG_001.TXT", b"different directory");
    let mut project = fx.project.clone();
    project.start_time = Some(time("2026-01-01T00:00:00Z"));
    project.end_time = Some(time("2026-01-01T00:00:00Z"));
    project.granularity = ProjectGranularity::Day;
    fx.store.put(&project).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    fx.store.put(&destination).unwrap();

    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let catalog = Catalog::load(&fx.store).unwrap();
    let files = source_files(ctx.source_root.as_deref(), "DCIM", "card", &catalog);
    let media_time = time("2026-01-01T12:30:00Z");
    let captures = HashMap::from([
        ("IMG_001.JPG".into(), media_time),
        ("CLIP.MP4".into(), media_time),
    ]);
    let planned = classify_files_with_capture_times(&ctx, &catalog, files, &captures, None);

    let sidecar = planned
        .iter()
        .find(|file| file.rel_path == "IMG_001.XMP")
        .unwrap();
    assert_eq!(sidecar.capture_time, Some(media_time));
    assert_eq!(sidecar.project_id.as_deref(), Some("project"));
    assert_eq!(sidecar.category, Category::ToTransfer);
    let video_sidecar = planned
        .iter()
        .find(|file| file.rel_path == "CLIP.XML")
        .unwrap();
    assert_eq!(video_sidecar.capture_time, Some(media_time));
    assert_eq!(video_sidecar.project_id.as_deref(), Some("project"));
    assert_eq!(video_sidecar.category, Category::ToTransfer);
    for rel_path in ["IMG_002.XMP", "Nested/IMG_001.TXT"] {
        let file = planned
            .iter()
            .find(|file| file.rel_path == rel_path)
            .unwrap();
        assert_eq!(file.capture_time, None);
        assert_eq!(file.project_id, None);
        assert_eq!(file.category, Category::Ignored);
    }
}

#[test]
fn contained_stem_sidecars_inherit_capture_times_in_the_same_directory() {
    let fx = Fixture::new();
    fx.write_card_file("DCIM/C7000.MP4", b"video");
    let matching = [
        "C7000M01.XML",
        "prefix_c7000_metadata.xml",
        "C7000.MP4.xmp",
        "C7000.XML",
    ];
    let unrelated = ["C7001M01.XML", "Nested/C7000M01.XML", "notes.xml"];
    for name in matching.into_iter().chain(unrelated) {
        fx.write_card_file(&format!("DCIM/{name}"), b"sidecar");
    }
    let mut p = fx.project.clone();
    p.start_time = Some(time("2026-01-01T00:00:00Z"));
    p.end_time = p.start_time;
    p.granularity = ProjectGranularity::Day;
    fx.store.put(&p).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    fx.store.put(&destination).unwrap();

    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let catalog = Catalog::load(&fx.store).unwrap();
    let files = source_files(ctx.source_root.as_deref(), "DCIM", "card", &catalog);
    let media_time = time("2026-01-01T12:30:00Z");
    let captures = HashMap::from([("C7000.MP4".into(), media_time)]);
    let planned = classify_files_with_capture_times(&ctx, &catalog, files, &captures, None);
    for name in matching {
        let sidecar = planned.iter().find(|f| f.rel_path == name).unwrap();
        assert_eq!(sidecar.capture_time, Some(media_time), "{name}");
        assert_eq!(sidecar.project_id.as_deref(), Some("project"), "{name}");
        assert_eq!(sidecar.category, Category::ToTransfer, "{name}");
        assert!(sidecar.target_path.is_some(), "{name}");
    }
    for name in unrelated {
        let sidecar = planned.iter().find(|f| f.rel_path == name).unwrap();
        assert_eq!(sidecar.capture_time, None, "{name}");
        assert_eq!(sidecar.project_id, None, "{name}");
        assert_eq!(sidecar.category, Category::Ignored, "{name}");
    }
}

#[test]
fn contained_stem_sidecars_follow_all_matching_projects_but_preserve_explicit_times() {
    let fx = Fixture::new();
    for name in [
        "C700.MP4",
        "C7000.MP4",
        "C7000.MOV",
        "C7000M01.XML",
        "C7000.XMP",
    ] {
        fx.write_card_file(&format!("DCIM/{name}"), b"file");
    }
    let a = project(
        "a",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
        ProjectGranularity::Day,
    );
    let b = project(
        "b",
        "2026-01-02T00:00:00Z",
        "2026-01-02T00:00:00Z",
        ProjectGranularity::Day,
    );
    fx.store.put_all(&[a, b]).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    fx.store.put(&destination).unwrap();

    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let catalog = Catalog::load(&fx.store).unwrap();
    let files = source_files(ctx.source_root.as_deref(), "DCIM", "card", &catalog);
    let first = time("2026-01-01T12:30:00Z");
    let second = time("2026-01-02T12:30:00Z");
    let captures = HashMap::from([
        ("C700.MP4".into(), first),
        ("C7000.MP4".into(), second),
        ("C7000.MOV".into(), second),
        ("C7000.XMP".into(), second),
    ]);
    let planned = classify_files_with_capture_times(&ctx, &catalog, files, &captures, None);
    let sidecars: Vec<_> = planned
        .iter()
        .filter(|f| f.rel_path == "C7000M01.XML")
        .collect();
    assert_eq!(sidecars.len(), 2);
    for id in ["a", "b"] {
        let sidecar = sidecars
            .iter()
            .find(|f| f.project_id.as_deref() == Some(id))
            .unwrap();
        assert_eq!(sidecar.category, Category::ToTransfer);
        assert_eq!(sidecar.capture_time, Some(first));
        assert!(sidecar.target_path.is_some());
    }
    let explicit: Vec<_> = planned
        .iter()
        .filter(|f| f.rel_path == "C7000.XMP")
        .collect();
    assert_eq!(explicit.len(), 1);
    assert_eq!(explicit[0].project_id.as_deref(), Some("b"));
    assert_eq!(explicit[0].capture_time, Some(second));
    assert_eq!(explicit[0].category, Category::ToTransfer);
}

#[test]
fn sidecar_matches_projects_for_any_same_stem_media_capture_time() {
    let fx = Fixture::new();
    fx.write_card_file("DCIM/IMG_001.JPG", b"image");
    fx.write_card_file("DCIM/IMG_001.ARW", b"raw");
    fx.write_card_file("DCIM/IMG_001.XMP", b"sidecar");
    let mut project = fx.project.clone();
    project.start_time = Some(time("2026-01-01T00:00:00Z"));
    project.end_time = Some(time("2026-01-01T00:00:00Z"));
    project.granularity = ProjectGranularity::Day;
    fx.store.put(&project).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    fx.store.put(&destination).unwrap();

    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let catalog = Catalog::load(&fx.store).unwrap();
    let files = source_files(ctx.source_root.as_deref(), "DCIM", "card", &catalog);
    let captures = HashMap::from([
        ("IMG_001.JPG".into(), time("2026-01-01T12:30:00Z")),
        ("IMG_001.ARW".into(), time("2026-01-02T12:30:00Z")),
    ]);
    let planned = classify_files_with_capture_times(&ctx, &catalog, files, &captures, None);
    let sidecar = planned
        .iter()
        .find(|file| file.rel_path == "IMG_001.XMP")
        .unwrap();

    assert_eq!(sidecar.capture_time, Some(time("2026-01-01T12:30:00Z")));
    assert_eq!(sidecar.project_id.as_deref(), Some("project"));
    assert_eq!(sidecar.category, Category::ToTransfer);
}

#[test]
fn each_project_requires_its_own_destination_path_but_safe_copies_remain_device_based() {
    use crate::domain::{FileCopy, FileRecord, HashAlgo};
    let fx = Fixture::new();
    fx.write_card_file("DCIM/A.JPG", b"x");
    let a = project(
        "a",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
        ProjectGranularity::Day,
    );
    let mut b = a.clone();
    b.id = "b".into();
    b.name = "b".into();
    fx.store.put_all(&[a, b]).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    destination.subfolder_per_source = false;
    fx.store.put(&destination).unwrap();
    let file_id = FileRecord::id_for(HashAlgo::Xxh64, "hash");
    let record = FileRecord {
        id: file_id.clone(),
        size: 1,
        hash: "hash".into(),
        ..Default::default()
    };
    let copy = |device: &str, path: &str| FileCopy {
        id: FileCopy::id_for(&file_id, device, path),
        file_id: file_id.clone(),
        device_id: device.into(),
        path: path.into(),
        ..Default::default()
    };
    fx.store.put(&record).unwrap();
    fx.store
        .put_all(&[copy("card", "DCIM/A.JPG"), copy("nas", "a/A.JPG")])
        .unwrap();
    let catalog = Catalog::load(&fx.store).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let files = source_files(ctx.source_root.as_deref(), "DCIM", "card", &catalog);
    let capture = HashMap::from([("A.JPG".into(), time("2026-01-01T10:00:00Z"))]);
    let planned = classify_files_with_capture_times(&ctx, &catalog, files, &capture, None);
    assert_eq!(
        planned
            .iter()
            .find(|f| f.project_id.as_deref() == Some("a"))
            .unwrap()
            .category,
        Category::Transferred
    );
    assert_eq!(
        planned
            .iter()
            .find(|f| f.project_id.as_deref() == Some("b"))
            .unwrap()
            .category,
        Category::ToTransfer
    );
    let finals = FinalSet::load(&fx.store).unwrap();
    let assessment = assess_source(
        &fx.resolver,
        &catalog,
        &fx.space,
        &fx.project,
        &fx.card,
        &fx.source,
        &finals.targets(),
    );
    assert!(assessment.status.wipe_eligible);
    assert_eq!(assessment.status.safe_copies, 1);
}

#[test]
fn offline_sources_infer_projects_from_existing_destination_copies() {
    use crate::domain::{FileCopy, FileRecord, HashAlgo};
    let fx = Fixture::new();
    let a = project(
        "a",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
        ProjectGranularity::Day,
    );
    let mut b = a.clone();
    b.id = "b".into();
    b.name = "b".into();
    fx.store.put_all(&[a, b]).unwrap();
    let mut destination = fx.destination.clone();
    destination.path_template = "{project_name}".into();
    destination.subfolder_per_source = false;
    fx.store.put(&destination).unwrap();
    let record = |hash: &str| FileRecord {
        id: FileRecord::id_for(HashAlgo::Xxh64, hash),
        size: 1,
        hash: hash.into(),
        ..Default::default()
    };
    let copy = |hash: &str, device: &str, path: &str| {
        let file_id = FileRecord::id_for(HashAlgo::Xxh64, hash);
        FileCopy {
            id: FileCopy::id_for(&file_id, device, path),
            file_id,
            device_id: device.into(),
            path: path.into(),
            ..Default::default()
        }
    };
    fx.store.put_all(&[record("sent"), record("new")]).unwrap();
    fx.store
        .put_all(&[
            copy("sent", "card", "DCIM/A.JPG"),
            copy("sent", "nas", "a/A.JPG"),
            copy("new", "card", "DCIM/B.JPG"),
        ])
        .unwrap();
    fx.unmount("card");
    let catalog = Catalog::load(&fx.store).unwrap();
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    assert!(ctx.source_root.is_none());
    let files = source_files(None, "DCIM", "card", &catalog);
    let planned = classify_files_with_capture_times(&ctx, &catalog, files, &HashMap::new(), None);
    let sent: Vec<_> = planned.iter().filter(|f| f.rel_path == "A.JPG").collect();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].project_id.as_deref(), Some("a"));
    assert_eq!(sent[0].category, Category::Transferred);
    let new = planned.iter().find(|f| f.rel_path == "B.JPG").unwrap();
    assert_eq!(new.category, Category::Ignored);
    assert_eq!(
        new.ignore_reason.as_deref(),
        Some("Connect the source to match this file to a project")
    );
    let owner = Project {
        clip_selections: vec![ProjectClipSelection {
            files: vec![ProjectClip {
                device_id: "card".into(),
                path: "DCIM/A.JPG".into(),
                size: 1,
                modified_ms: None,
                file_id: Some(record("sent").id),
                capture_time: None,
            }],
        }],
        ..fx.project.clone()
    };
    fx.store.put(&owner).unwrap();
    let mut ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let planned = classify_flow(&ctx, &catalog, None);
    let selected = planned.iter().find(|f| f.rel_path == "A.JPG").unwrap();
    assert_eq!(selected.project_id.as_deref(), Some("project"));
    // The old project's existing backup must not override explicit ownership offline.
    assert_eq!(selected.category, Category::ToTransfer);
    ctx.source.project_scope = ProjectScope::Selected {
        project_ids: vec!["a".into()],
    };
    let excluded = classify_flow(&ctx, &catalog, None);
    let selected = excluded.iter().find(|f| f.rel_path == "A.JPG").unwrap();
    assert_eq!(selected.project_id, None);
    assert_eq!(selected.category, Category::Ignored);
}
