use super::*;
use crate::domain::FileCopy;
use crate::plan::FailureMap;
use crate::testing::Fixture;
use crate::transfer::{run_transfer, JobHandle, JobState, TransferJob};
use parking_lot::Mutex;
use std::sync::Arc;

fn handle() -> JobHandle {
    JobHandle::new(
        TransferJob {
            analysis: None,
            id: "w".into(),
            flow_id: "wipe".into(),
            label: String::new(),
            state: JobState::Queued,
            files_done: 0,
            files_total: 0,
            bytes_done: 0,
            bytes_total: 0,
            current_file: None,
            speed_bps: 0,
            bytes_per_sec: None,
            eta_secs: None,
            errors: vec![],
            warnings: vec![],
            remote_hash_active: false,
            kind: crate::transfer::JobKind::Transfer,
            wipe_phase: None,
            pending_conflict: None,
            check_results: None,
        },
        Arc::new(|| {}),
    )
}

fn backed_up() -> Fixture {
    let fx = Fixture::new();
    fx.write_card_file("DCIM/A.JPG", b"a");
    fx.write_card_file("DCIM/B.JPG", b"b");
    run_transfer(
        &fx.store,
        &fx.resolver,
        "project",
        "flow",
        &handle(),
        &Mutex::new(FailureMap::new()),
    )
    .unwrap();
    fx
}

#[test]
fn format_folders_are_validated_before_erasing_and_ignored_by_delete_files() {
    let fx = backed_up();
    let sibling = crate::domain::Source {
        id: "sibling".into(),
        format_folders: vec!["../escape".into()],
        ..fx.source.clone()
    };
    fx.store.put(&sibling).unwrap();
    assert!(wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::QuickFormat,
        true,
        &handle()
    )
    .unwrap_err()
    .contains("Invalid format folder"));
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
    let mut source = fx.source.clone();
    source.format_folders = vec!["New Folder/Clips".into()];
    fx.store.put(&source).unwrap();
    wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle(),
    )
    .unwrap();
    assert!(!fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(!fx.card_dir.path().join("New Folder").exists());
}

#[test]
fn delete_wipe_preserves_excluded_unknown_and_changed_files_without_affecting_transfers() {
    use crate::domain::{FileRule, RuleAction, RuleSyntax};
    let fx = backed_up();
    fx.write_card_file("DCIM/PRIVATE/UNKNOWN.JPG", b"never backed up");
    fx.write_card_file("DCIM/B.JPG", b"changed since backup");
    let mut card = fx.card.clone();
    card.safe_copy_rules = vec![
        FileRule::path(RuleAction::Exclude, RuleSyntax::Glob, "B.JPG"),
        FileRule::path(RuleAction::Exclude, RuleSyntax::Glob, "PRIVATE/"),
    ];
    fx.store.put(&card).unwrap();
    let plan = plan_wipe(&fx.store, &fx.resolver, "project", "src").unwrap();
    assert!(plan.eligible);
    assert_eq!((plan.files_total, plan.ignored), (3, 2));
    let ctx = crate::plan::resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let files =
        crate::plan::classify_flow(&ctx, &crate::plan::Catalog::load(&fx.store).unwrap(), None);
    assert!(files
        .iter()
        .any(|file| file.rel_path == "PRIVATE/UNKNOWN.JPG"
            && file.category == crate::plan::Category::ToTransfer));
    wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle(),
    )
    .unwrap();
    assert!(!fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(fx.card_dir.path().join("DCIM/B.JPG").exists());
    assert!(fx.card_dir.path().join("DCIM/PRIVATE/UNKNOWN.JPG").exists());
    assert!(crate::plan::Catalog::load(&fx.store)
        .unwrap()
        .file_at("card", "DCIM/B.JPG", None)
        .is_some());
}

#[test]
fn exclusions_do_not_weaken_hash_guard_for_still_required_files() {
    use crate::domain::{FileRule, RuleAction, RuleSyntax};
    let fx = backed_up();
    let mut card = fx.card.clone();
    card.safe_copy_rules = vec![FileRule::path(
        RuleAction::Exclude,
        RuleSyntax::Glob,
        "B.JPG",
    )];
    fx.store.put(&card).unwrap();
    fx.write_card_file("DCIM/A.JPG", b"x");
    assert!(wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle()
    )
    .unwrap_err()
    .contains("changed"));
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(fx.card_dir.path().join("DCIM/B.JPG").exists());
}

#[test]
fn device_exclusions_apply_to_overlapping_source_views_and_runtime() {
    use crate::domain::{FileRule, RuleAction, RuleSyntax, Source};
    let fx = backed_up();
    let mut card = fx.card.clone();
    card.safe_copy_rules = vec![FileRule::path(
        RuleAction::Exclude,
        RuleSyntax::Glob,
        "*.JPG",
    )];
    fx.store.put(&card).unwrap();
    fx.store
        .put(&Source {
            id: "parent".into(),
            path_template: "".into(),
            ..fx.source.clone()
        })
        .unwrap();
    let plan = plan_wipe(&fx.store, &fx.resolver, "project", "src").unwrap();
    assert_eq!(plan.ignored, 2);
    assert!(plan.eligible);
    fx.write_card_file("DCIM/A.JPG", b"x");
    wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle(),
    )
    .unwrap();
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(fx.card_dir.path().join("DCIM/B.JPG").exists());
}

#[test]
fn workspace_delete_preserves_files_excluded_in_any_active_project() {
    use crate::domain::{FileRule, Project, RuleExpr};
    let fx = backed_up();
    let mut project = fx.project.clone();
    project.values.insert("keep".into(), "yes".into());
    fx.store.put(&project).unwrap();
    fx.store
        .put(&Project {
            id: "other-project".into(),
            values: std::collections::BTreeMap::from([("keep".into(), "no".into())]),
            ..project.clone()
        })
        .unwrap();
    let mut card = fx.card.clone();
    card.safe_copy_rules = vec![FileRule::condition(RuleExpr::Eq {
        var: "keep".into(),
        value: "yes".into(),
    })];
    fx.store.put(&card).unwrap();
    assert!(
        plan_workspace_wipe(&fx.store, &fx.resolver, "src")
            .unwrap()
            .eligible
    );
    wipe_workspace(
        &fx.store,
        &fx.resolver,
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle(),
    )
    .unwrap();
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(fx.card_dir.path().join("DCIM/B.JPG").exists());
}

#[test]
fn manual_wipe_retires_whole_device_and_resets_offline_and_reused_filename_status() {
    use crate::domain::{Flow, Source, Space};
    use crate::plan::{classify_flow, project_status, resolve_flow, Catalog, Category};
    let fx = backed_up();
    let sibling = Source {
        id: "sibling".into(),
        space_id: "other-space".into(),
        path_template: "PRIVATE".into(),
        ..fx.source.clone()
    };
    fx.store
        .put(&Space {
            id: "other-space".into(),
            ..fx.space.clone()
        })
        .unwrap();
    fx.store.put(&sibling).unwrap();
    fx.store
        .put(&Flow {
            id: "sibling-flow".into(),
            source_id: sibling.id.clone(),
            space_id: sibling.space_id.clone(),
            ..fx.flow.clone()
        })
        .unwrap();
    let copy = fx
        .store
        .list::<FileCopy>()
        .unwrap()
        .into_iter()
        .find(|copy| copy.device_id == "card")
        .unwrap();
    fx.store
        .put(&FileCopy {
            id: FileCopy::id_for(&copy.file_id, "card", "PRIVATE/OLD.JPG"),
            path: "PRIVATE/OLD.JPG".into(),
            ..copy
        })
        .unwrap();
    let before = Catalog::load(&fx.store).unwrap();
    assert_eq!(
        project_status(
            &fx.store,
            &fx.resolver,
            &before,
            "project",
            &FailureMap::new()
        )
        .unwrap()
        .sources[0]
            .safe_copies,
        1
    );
    mark_manually_wiped(&fx.store, "src").unwrap();
    let after = Catalog::load(&fx.store).unwrap();
    assert_eq!(after.copies_under("card", "").count(), 0);
    assert_eq!(after.copies_under("nas", "").count(), 2);
    assert!(
        fx.card_dir.path().join("DCIM/A.JPG").exists(),
        "Acknowledgment must not delete files"
    );
    let status = project_status(
        &fx.store,
        &fx.resolver,
        &after,
        "project",
        &FailureMap::new(),
    )
    .unwrap();
    assert_eq!(status.sources[0].safe_copies, 0);
    assert!(!status.sources[0].wipe_eligible);
    let ctx = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    let files = classify_flow(&ctx, &after, None);
    assert!(files
        .iter()
        .all(|file| file.category == Category::ToTransfer && file.file_id.is_none()));
    // A same-size filename reused by the camera must not inherit old verification.
    fx.write_card_file("DCIM/A.JPG", b"x");
    assert!(classify_flow(&ctx, &after, None)
        .iter()
        .all(|file| file.category == Category::ToTransfer));
    fx.unmount("card");
    let offline = resolve_flow(&fx.store, &fx.resolver, "project", "flow").unwrap();
    assert!(classify_flow(&offline, &after, None).is_empty());
    let status = project_status(
        &fx.store,
        &fx.resolver,
        &after,
        "project",
        &FailureMap::new(),
    )
    .unwrap();
    assert_eq!(status.sources[0].file_count, 0);
    assert_eq!(status.sources[0].safe_copies, 0);
}

#[test]
fn manual_wipe_persists_and_syncs_without_project_or_mounted_device() {
    use crate::store::{Store, VersionVector};
    let fx = backed_up();
    fx.unmount("card");
    fx.store
        .delete(crate::domain::EntityKind::Project, "project")
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("catalog.sqlite");
    let persistent = Store::open(&path).unwrap();
    persistent
        .apply_remote(&fx.store.ops_since(&VersionVector::new(), 10000).unwrap())
        .unwrap();
    let peer = Store::open_in_memory().unwrap();
    peer.apply_remote(&persistent.ops_since(&VersionVector::new(), 10000).unwrap())
        .unwrap();
    mark_manually_wiped(&persistent, "src").unwrap();
    peer.apply_remote(
        &persistent
            .ops_since(&peer.version_vector().unwrap(), 10000)
            .unwrap(),
    )
    .unwrap();
    let vv = persistent.version_vector().unwrap();
    mark_manually_wiped(&persistent, "src").unwrap();
    assert_eq!(
        persistent.version_vector().unwrap(),
        vv,
        "Repeated acknowledgment should be idempotent"
    );
    drop(persistent);
    let reopened = Store::open(&path).unwrap();
    assert_eq!(
        reopened.list::<FileCopy>().unwrap(),
        peer.list::<FileCopy>().unwrap()
    );
    assert_eq!(
        crate::plan::Catalog::load(&reopened)
            .unwrap()
            .copies_under("card", "")
            .count(),
        0
    );
    assert_eq!(
        crate::plan::Catalog::load(&peer)
            .unwrap()
            .copies_under("nas", "")
            .count(),
        2
    );
}

#[test]
fn manual_wipe_rejects_missing_and_final_devices_without_mutation() {
    let fx = backed_up();
    let before = fx.store.list::<FileCopy>().unwrap();
    assert!(mark_manually_wiped(&fx.store, "unknown").is_err());
    let detached = crate::domain::Source {
        device_id: "".into(),
        ..fx.source.clone()
    };
    fx.store.put(&detached).unwrap();
    assert!(mark_manually_wiped(&fx.store, "src").is_err());
    let final_source = crate::domain::Source {
        device_id: "nas".into(),
        ..fx.source.clone()
    };
    fx.store.put(&final_source).unwrap();
    assert!(mark_manually_wiped(&fx.store, "src")
        .unwrap_err()
        .contains("Final"));
    assert_eq!(fx.store.list::<FileCopy>().unwrap(), before);
}

#[test]
fn manual_wipe_rolls_back_all_copies_when_persistence_fails() {
    use crate::store::{Store, VersionVector};
    let fx = backed_up();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("catalog.sqlite");
    let store = Store::open(&path).unwrap();
    store
        .apply_remote(&fx.store.ops_since(&VersionVector::new(), 10000).unwrap())
        .unwrap();
    let before = store.list::<FileCopy>().unwrap();
    let vv = store.version_vector().unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch("CREATE TRIGGER reject_manual_wipe BEFORE INSERT ON entities WHEN NEW.kind = 'file_copy' BEGIN SELECT RAISE(ABORT, 'catalog write failed'); END;").unwrap();
    assert!(mark_manually_wiped(&store, "src")
        .unwrap_err()
        .contains("catalog write failed"));
    assert_eq!(store.list::<FileCopy>().unwrap(), before);
    assert_eq!(store.version_vector().unwrap(), vv);
}

#[test]
fn plan_blocks_until_enough_copies() {
    let fx = Fixture::new();
    fx.write_card_file("DCIM/A.JPG", b"a");
    let plan = plan_wipe(&fx.store, &fx.resolver, "project", "src").unwrap();
    assert!(!plan.eligible);
    assert_eq!(plan.reason.as_deref(), Some("Needs Home NAS"));
    assert!(wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle()
    )
    .is_err());
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
}

#[test]
fn delete_files_after_verification() {
    let fx = backed_up();
    let plan = plan_wipe(&fx.store, &fx.resolver, "project", "src").unwrap();
    assert!(plan.eligible, "{:?}", plan.reason);
    wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle(),
    )
    .unwrap();
    assert!(!fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(fx.card_dir.path().join("DCIM").is_dir());
    let copies = fx.store.list::<FileCopy>().unwrap();
    assert!(copies
        .iter()
        .filter(|c| c.device_id == "card")
        .all(|c| c.removed));
    assert!(copies
        .iter()
        .filter(|c| c.device_id == "nas")
        .all(|c| !c.removed));
}

#[test]
fn workspace_wipe_uses_space_policy_independent_of_projects() {
    let fx = backed_up();
    let mut archived = fx.project.clone();
    archived.id = "archived".into();
    archived.name = "Archived".into();
    archived.archived = true;
    fx.store.put(&archived).unwrap();
    let plan = plan_workspace_wipe(&fx.store, &fx.resolver, "src").unwrap();
    assert!(plan.eligible, "{:?}", plan.reason);

    let mut active = archived;
    active.id = "active".into();
    active.name = "Active".into();
    active.archived = false;
    fx.store.put(&active).unwrap();
    assert!(
        plan_workspace_wipe(&fx.store, &fx.resolver, "src")
            .unwrap()
            .eligible
    );
    let mut space = fx.space.clone();
    space.final_copies_required = 2;
    fx.store.put(&space).unwrap();
    let plan = plan_workspace_wipe(&fx.store, &fx.resolver, "src").unwrap();
    assert!(!plan.eligible);
    assert!(plan.reason.unwrap().contains("Requires 2 effective copies"));

    let mut source = fx.source.clone();
    source.project_scope = crate::domain::ProjectScope::Selected {
        project_ids: vec![fx.project.id.clone()],
    };
    fx.store.put(&source).unwrap();
    let plan = plan_workspace_wipe(&fx.store, &fx.resolver, "src").unwrap();
    assert!(!plan.eligible);
    assert!(plan.reason.unwrap().contains("Requires 2 effective copies"));
}

#[test]
fn workspace_wipe_blocks_unresolved_source_paths_without_inventing_project_values() {
    let fx = backed_up();
    let second = crate::domain::Project {
        id: "second".into(),
        name: "Second".into(),
        ..fx.project.clone()
    };
    fx.store.put(&second).unwrap();
    let source = crate::domain::Source {
        path_template: "DCIM/{project}".into(),
        ..fx.source.clone()
    };
    fx.store.put(&source).unwrap();

    let plan = plan_workspace_wipe(&fx.store, &fx.resolver, "src").unwrap();
    assert!(!plan.eligible);
    assert!(plan.reason.unwrap().contains("missing value for {project}"));
}

#[test]
fn workspace_wipe_deletes_shared_source_files_after_all_active_projects_pass() {
    let fx = backed_up();
    let second = crate::domain::Project {
        id: "second".into(),
        name: "Second".into(),
        ..fx.project.clone()
    };
    fx.store.put(&second).unwrap();

    wipe_workspace(
        &fx.store,
        &fx.resolver,
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle(),
    )
    .unwrap();

    assert!(!fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(!fx.card_dir.path().join("DCIM/B.JPG").exists());
}

#[test]
fn modified_file_aborts_everything() {
    let fx = backed_up();
    std::fs::write(fx.card_dir.path().join("DCIM/B.JPG"), b"x").unwrap();
    let err = wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle(),
    )
    .unwrap_err();
    assert!(err.contains("B.JPG"), "{err}");
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
}

#[test]
fn skipping_verification_deletes_changed_files_without_reading_contents() {
    let fx = backed_up();
    fx.write_card_file("DCIM/B.JPG", b"x");
    let job = handle();
    wipe_workspace(
        &fx.store,
        &fx.resolver,
        "src",
        WipeMethod::DeleteFiles,
        false,
        &job,
    )
    .unwrap();
    assert!(!fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(!fx.card_dir.path().join("DCIM/B.JPG").exists());
    let state = job.snapshot();
    assert_eq!(state.bytes_done, 0);
    assert_eq!(state.bytes_total, 0);
    assert_eq!(state.files_done, state.files_total);
    assert_eq!(
        state.warnings,
        ["File contents were not re-verified before wiping."]
    );
    assert!(fx
        .store
        .list::<FileCopy>()
        .unwrap()
        .iter()
        .filter(|copy| copy.device_id == "card")
        .all(|copy| copy.removed));
}

#[test]
fn wipe_progress_counts_deleted_files_separately_from_verification() {
    use crate::transfer::{JobKind, WipePhase};
    use std::sync::Weak;

    for verify in [false, true] {
        let fx = backed_up();
        let snapshots = Arc::new(Mutex::new(Vec::new()));
        let job = Arc::new_cyclic(|weak: &Weak<JobHandle>| {
            let weak = weak.clone();
            let snapshots = snapshots.clone();
            JobHandle::new(
                TransferJob::new(
                    "wipe".into(),
                    "wipe:src".into(),
                    "Wipe card".into(),
                    JobKind::Wipe,
                ),
                Arc::new(move || {
                    if let Some(job) = weak.upgrade() {
                        snapshots.lock().push(job.snapshot());
                    }
                }),
            )
        });
        wipe_workspace(
            &fx.store,
            &fx.resolver,
            "src",
            WipeMethod::DeleteFiles,
            verify,
            &job,
        )
        .unwrap();
        let snapshots = snapshots.lock();
        assert_eq!(snapshots[0].wipe_phase, Some(WipePhase::Preparing));
        assert_eq!(
            snapshots
                .iter()
                .any(|j| j.wipe_phase == Some(WipePhase::Verifying)),
            verify,
        );
        let deleting: Vec<_> = snapshots
            .iter()
            .filter(|j| j.wipe_phase == Some(WipePhase::Deleting))
            .collect();
        assert_eq!(
            deleting.iter().map(|j| j.files_done).collect::<Vec<_>>(),
            [0, 1, 2],
        );
        assert!(deleting
            .iter()
            .all(|j| j.files_total == 2 && j.bytes_total == 0));
        assert_eq!(
            snapshots.last().unwrap().wipe_phase,
            Some(WipePhase::Finishing)
        );
        assert!(!fx.card_dir.path().join("DCIM/A.JPG").exists());
        assert!(!fx.card_dir.path().join("DCIM/B.JPG").exists());
    }
}

#[test]
fn skipping_verification_cannot_bypass_backup_eligibility_for_either_method() {
    for method in [WipeMethod::DeleteFiles, WipeMethod::QuickFormat] {
        let fx = Fixture::new();
        fx.write_card_file("DCIM/A.JPG", b"a");
        let err =
            wipe_workspace(&fx.store, &fx.resolver, "src", method, false, &handle()).unwrap_err();
        assert!(err.contains("Needs"), "{err}");
        assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
    }
}

#[test]
fn bypassing_backup_checks_is_independent_of_hash_verification() {
    let fx = backed_up();
    let mut space = fx.space.clone();
    space.final_copies_required = 2;
    fx.store.put(&space).unwrap();
    fx.store
        .delete(crate::domain::EntityKind::Project, "project")
        .unwrap();
    let plan = plan_workspace_wipe(&fx.store, &fx.resolver, "src").unwrap();
    assert!(!plan.eligible);
    assert!(plan.bypass_allowed);
    fx.write_card_file("DCIM/B.JPG", b"x");
    let options = WipeOptions {
        verify_before_wipe: true,
        bypass_backup_checks: true,
    };
    let err = wipe_workspace(
        &fx.store,
        &fx.resolver,
        "src",
        WipeMethod::DeleteFiles,
        options,
        &handle(),
    )
    .unwrap_err();
    assert!(err.contains("changed"), "{err}");
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
    wipe_workspace(
        &fx.store,
        &fx.resolver,
        "src",
        WipeMethod::DeleteFiles,
        WipeOptions {
            verify_before_wipe: false,
            ..options
        },
        &handle(),
    )
    .unwrap();
    assert!(!fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(!fx.card_dir.path().join("DCIM/B.JPG").exists());
}

#[test]
fn bypass_deletes_unknown_source_files_but_preserves_exclusions_and_other_sources() {
    use crate::domain::{FileRule, RuleAction, RuleSyntax, Source};
    let fx = backed_up();
    fx.write_card_file("DCIM/A.JPG", b"replaced with different sized contents");
    fx.write_card_file("DCIM/UNKNOWN.JPG", b"never backed up");
    fx.write_card_file("DCIM/PRIVATE/KEEP.JPG", b"keep");
    fx.write_card_file("VIDEO/OTHER.MP4", b"outside selected source");
    fx.store
        .put(&Source {
            id: "sibling".into(),
            path_template: "VIDEO".into(),
            ..fx.source.clone()
        })
        .unwrap();
    let mut card = fx.card.clone();
    card.safe_copy_rules = vec![FileRule::path(
        RuleAction::Exclude,
        RuleSyntax::Glob,
        "PRIVATE/",
    )];
    fx.store.put(&card).unwrap();
    let options = WipeOptions {
        verify_before_wipe: true,
        bypass_backup_checks: true,
    };
    let err = wipe_workspace(
        &fx.store,
        &fx.resolver,
        "src",
        WipeMethod::DeleteFiles,
        options,
        &handle(),
    )
    .unwrap_err();
    assert!(err.contains("Disable file verification"), "{err}");
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
    wipe_workspace(
        &fx.store,
        &fx.resolver,
        "src",
        WipeMethod::DeleteFiles,
        WipeOptions {
            verify_before_wipe: false,
            ..options
        },
        &handle(),
    )
    .unwrap();
    assert!(!fx.card_dir.path().join("DCIM/UNKNOWN.JPG").exists());
    assert!(fx
        .store
        .list::<FileCopy>()
        .unwrap()
        .iter()
        .filter(|copy| copy.device_id == "card")
        .all(|copy| copy.removed));
    assert!(fx.card_dir.path().join("DCIM/PRIVATE/KEEP.JPG").exists());
    assert!(fx.card_dir.path().join("VIDEO/OTHER.MP4").exists());
}

#[test]
fn bypass_cannot_override_device_and_configuration_protections() {
    for kind in [
        "final",
        "offline",
        "disabled",
        "unresolved",
        "invalid-rules",
    ] {
        for method in [WipeMethod::DeleteFiles, WipeMethod::QuickFormat] {
            let fx = backed_up();
            match kind {
                "final" => {
                    let mut card = fx.card.clone();
                    card.role = crate::domain::DeviceRole::Final;
                    fx.store.put(&card).unwrap();
                }
                "offline" => {
                    fx.resolver.0.lock().remove("card");
                }
                "disabled" => {
                    let mut source = fx.source.clone();
                    source.offer_wipe = false;
                    fx.store.put(&source).unwrap();
                }
                "unresolved" => {
                    fx.store
                        .put(&crate::domain::Source {
                            id: "sibling".into(),
                            path_template: "{unknown}".into(),
                            ..fx.source.clone()
                        })
                        .unwrap();
                }
                "invalid-rules" => {
                    let mut card = fx.card.clone();
                    card.safe_copy_rules = vec![crate::domain::FileRule::path(
                        crate::domain::RuleAction::Exclude,
                        crate::domain::RuleSyntax::Regex,
                        "[",
                    )];
                    fx.store.put(&card).unwrap();
                }
                _ => unreachable!(),
            }
            assert!(
                !plan_workspace_wipe(&fx.store, &fx.resolver, "src")
                    .unwrap()
                    .bypass_allowed
            );
            assert!(
                wipe_workspace(
                    &fx.store,
                    &fx.resolver,
                    "src",
                    method,
                    WipeOptions {
                        verify_before_wipe: false,
                        bypass_backup_checks: true
                    },
                    &handle(),
                )
                .is_err(),
                "{kind}"
            );
            assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
        }
    }
}

#[test]
fn skipping_verification_still_preserves_excluded_files() {
    use crate::domain::{FileRule, RuleAction, RuleSyntax};
    let fx = backed_up();
    let mut card = fx.card.clone();
    card.safe_copy_rules = vec![FileRule::path(
        RuleAction::Exclude,
        RuleSyntax::Glob,
        "B.JPG",
    )];
    fx.store.put(&card).unwrap();
    fx.write_card_file("DCIM/B.JPG", b"x");
    wipe_workspace(
        &fx.store,
        &fx.resolver,
        "src",
        WipeMethod::DeleteFiles,
        false,
        &handle(),
    )
    .unwrap();
    assert!(!fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(fx.card_dir.path().join("DCIM/B.JPG").exists());
}

#[test]
fn sibling_safety_blocks_preview_and_execution_without_expanding_deletion_scope() {
    let fx = backed_up();
    let sibling = crate::domain::Source {
        id: "sibling".into(),
        path_template: "VIDEO".into(),
        ..fx.source.clone()
    };
    fx.store.put(&sibling).unwrap();
    fx.write_card_file("VIDEO/B.MP4", b"video");
    assert!(
        !plan_wipe(&fx.store, &fx.resolver, "project", "src")
            .unwrap()
            .eligible
    );
    assert!(wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle()
    )
    .is_err());
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
    let flow = crate::domain::Flow {
        id: "sibling-flow".into(),
        source_id: sibling.id,
        ..fx.flow.clone()
    };
    fx.store.put(&flow).unwrap();
    run_transfer(
        &fx.store,
        &fx.resolver,
        "project",
        &flow.id,
        &handle(),
        &Mutex::new(FailureMap::new()),
    )
    .unwrap();
    let plan = plan_wipe(&fx.store, &fx.resolver, "project", "src").unwrap();
    assert!(plan.eligible);
    assert_eq!(plan.files_total, 2);
    assert_eq!(plan.copies[0].total, 2);
    wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::DeleteFiles,
        true,
        &handle(),
    )
    .unwrap();
    assert!(!fx.card_dir.path().join("DCIM/A.JPG").exists());
    assert!(fx.card_dir.path().join("VIDEO/B.MP4").exists());
}

#[test]
fn unresolved_sibling_path_blocks_wipe_preview_and_execution() {
    let fx = backed_up();
    let sibling = crate::domain::Source {
        id: "sibling".into(),
        path_template: "{unknown}".into(),
        ..fx.source.clone()
    };
    fx.store.put(&sibling).unwrap();
    let plan = plan_wipe(&fx.store, &fx.resolver, "project", "src").unwrap();
    assert!(!plan.eligible);
    assert!(plan.reason.unwrap().contains("sibling"));
    assert!(wipe(
        &fx.store,
        &fx.resolver,
        "project",
        "src",
        WipeMethod::QuickFormat,
        true,
        &handle()
    )
    .is_err());
    assert!(fx.card_dir.path().join("DCIM/A.JPG").exists());
}
