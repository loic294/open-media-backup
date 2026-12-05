use crate::domain::{
    Computer, Destination, Device, DeviceMapping, Entity, EntityKind, Flow, Project, Source, Space,
};
use crate::store::Store;
use serde_json::Value;

type Result<T> = std::result::Result<T, String>;

fn put<E: Entity>(store: &Store, value: Value) -> Result<()> {
    let entity: E =
        serde_json::from_value(value).map_err(|e| format!("invalid {}: {e}", E::KIND.as_str()))?;
    if entity.id().is_empty() {
        return Err("entity id is required".into());
    }
    store.put(&entity).map_err(|e| e.to_string())
}

/// Saves a configuration entity coming from the UI. Catalog entities are engine-owned.
pub fn save_entity(store: &Store, kind: &str, mut value: Value) -> Result<()> {
    let mut promoted = Vec::new();
    let mut cleared = Vec::new();
    if kind == "space" {
        let space: Space =
            serde_json::from_value(value.clone()).map_err(|e| format!("invalid space: {e}"))?;
        let previous = store.get::<Space>(&space.id).map_err(|e| e.to_string())?;
        if space.use_global_projects && !previous.as_ref().is_some_and(|s| s.use_global_projects) {
            for mut project in store.list::<Project>().map_err(|e| e.to_string())? {
                if project.space_id == space.id && !project.global {
                    project.global = true;
                    promoted.push(project);
                }
            }
        } else if !space.use_global_projects
            && previous.as_ref().is_some_and(|s| s.use_global_projects)
        {
            for mut source in store
                .list_by::<Source>("space_id", &space.id)
                .map_err(|e| e.to_string())?
            {
                if matches!(
                    source.project_scope,
                    crate::domain::ProjectScope::Selected { .. }
                ) {
                    source.project_scope = crate::domain::ProjectScope::None;
                    cleared.push(source);
                }
            }
        }
        value = serde_json::to_value(space).map_err(|e| e.to_string())?;
    } else if kind == "project" {
        let mut project: Project =
            serde_json::from_value(value.clone()).map_err(|e| format!("invalid project: {e}"))?;
        let existing = store
            .get::<Project>(&project.id)
            .map_err(|e| e.to_string())?;
        let origin = store
            .get::<Space>(&project.space_id)
            .map_err(|e| e.to_string())?;
        project.global |= existing.as_ref().is_some_and(|p| p.global)
            || origin.as_ref().is_some_and(|s| s.use_global_projects);
        value = serde_json::to_value(project).map_err(|e| e.to_string())?;
    }
    if kind == "device" {
        let device: Device = serde_json::from_value(value.clone())
            .map_err(|error| format!("invalid device: {error}"))?;
        let existing: Option<Device> = store.get(&device.id).map_err(|error| error.to_string())?;
        if existing
            .as_ref()
            .is_some_and(|existing| existing.safe_copy_rules != device.safe_copy_rules)
        {
            return Err("Use save_device_safe_copy_rules to change device safe-copy rules".into());
        }
        if existing.is_none() && !device.safe_copy_rules.is_empty() {
            return Err("Use save_device_safe_copy_rules to set device safe-copy rules".into());
        }
    }
    validate_save(store, kind, &value, &promoted, &cleared)?;
    match EntityKind::parse(kind).ok_or_else(|| format!("unknown kind {kind}"))? {
        EntityKind::Space => {
            let mut documents = vec![(EntityKind::Space, value)];
            for project in promoted {
                documents.push((
                    EntityKind::Project,
                    serde_json::to_value(project).map_err(|e| e.to_string())?,
                ));
            }
            for source in cleared {
                documents.push((
                    EntityKind::Source,
                    serde_json::to_value(source).map_err(|e| e.to_string())?,
                ));
            }
            store.put_batch(&documents).map_err(|e| e.to_string())
        }
        EntityKind::Project => put::<Project>(store, value),
        EntityKind::Device => put::<Device>(store, value),
        EntityKind::DeviceMapping => put::<DeviceMapping>(store, value),
        EntityKind::Computer => put::<Computer>(store, value),
        EntityKind::Source => put::<Source>(store, value),
        EntityKind::Destination => put::<Destination>(store, value),
        EntityKind::Flow => put::<Flow>(store, value),
        EntityKind::FileRecord | EntityKind::FileCopy | EntityKind::SafeCopyOverride => {
            Err("file catalog entries are read-only".into())
        }
    }
}

fn validate_save(
    store: &Store,
    kind: &str,
    value: &Value,
    promoted: &[Project],
    cleared: &[Source],
) -> Result<()> {
    let err = |e: crate::store::StoreError| e.to_string();
    let mut spaces = store.list::<Space>().map_err(err)?;
    let mut projects = store.list::<Project>().map_err(err)?;
    let mut sources = store.list::<Source>().map_err(err)?;
    let mut destinations = store.list::<Destination>().map_err(err)?;
    let mut flows = store.list::<Flow>().map_err(err)?;
    for project in promoted {
        if let Some(existing) = projects.iter_mut().find(|p| p.id == project.id) {
            *existing = project.clone();
        }
    }
    for source in cleared {
        if let Some(existing) = sources.iter_mut().find(|s| s.id == source.id) {
            *existing = source.clone();
        }
    }
    fn replace<E: Entity>(entities: &mut Vec<E>, value: &Value) -> Result<()> {
        let entity: E = serde_json::from_value(value.clone())
            .map_err(|e| format!("invalid {}: {e}", E::KIND.as_str()))?;
        entities.retain(|e| e.id() != entity.id());
        entities.push(entity);
        Ok(())
    }
    match kind {
        "space" => {
            let space: Space =
                serde_json::from_value(value.clone()).map_err(|e| format!("invalid space: {e}"))?;
            if space.final_copies_required == 0 {
                return Err("Required copies must be at least 1".into());
            }
            replace(&mut spaces, value)?;
        }
        "project" => {
            let project: Project = serde_json::from_value(value.clone())
                .map_err(|e| format!("invalid project: {e}"))?;
            project.capture_ranges()?;
            replace(&mut projects, value)?;
        }
        "source" => {
            let source: Source = serde_json::from_value(value.clone())
                .map_err(|e| format!("invalid source: {e}"))?;
            source.validate_format_folders()?;
            replace(&mut sources, value)?;
        }
        "destination" => {
            let destination: Destination =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            if let Some(mapping) = destination.remote_hash.as_ref().filter(|m| m.enabled) {
                if destination.kind != crate::domain::DestinationKind::Folder
                    || mapping.server_id.is_empty()
                    || mapping.root.is_empty()
                {
                    return Err("Remote hash checks require a folder destination, server and remote device-root folder".into());
                }
                let (id, relative) = mapping.root.split_once('/').unwrap_or((&mapping.root, ""));
                if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err("Invalid remote hash root id".into());
                }
                omb_hash::protocol::validate_relative(relative).map_err(|e| e.to_string())?;
            }
            replace(&mut destinations, value)?;
        }
        "flow" => replace(&mut flows, value)?,
        _ => return Ok(()),
    }
    // Shared project changes also revalidate every global-mode space.
    let space_id = if kind == "space" {
        value.get("id")
    } else {
        value.get("space_id")
    }
    .and_then(Value::as_str);
    let global_change = !promoted.is_empty()
        || (kind == "project" && value.get("global").and_then(Value::as_bool) == Some(true));
    for space in spaces.iter().filter(|space| {
        (Some(space.id.as_str()) == space_id && !(kind == "project" && global_change))
            || (global_change && space.use_global_projects)
    }) {
        let own_projects: Vec<Project> = projects
            .iter()
            .filter(|p| p.belongs_to(space))
            .cloned()
            .collect();
        crate::domain::validate_project_ranges(&own_projects, space.allow_project_overlap)?;
        for source in sources.iter().filter(|s| s.space_id == space.id) {
            source.validate_projects(space, &own_projects)?;
        }
        for flow in flows.iter().filter(|f| f.space_id == space.id) {
            if cleared.iter().any(|s| s.id == flow.source_id) {
                continue;
            }
            if let (Some(source), Some(destination)) = (
                sources.iter().find(|s| s.id == flow.source_id),
                destinations.iter().find(|d| d.id == flow.destination_id),
            ) {
                crate::plan::validate_source_destination(
                    source,
                    destination,
                    space,
                    &own_projects,
                )?;
            }
        }
    }
    Ok(())
}

/// Deletes an entity and everything that depends on it.
pub fn delete_entity(store: &Store, kind: &str, id: &str) -> Result<()> {
    let kind = EntityKind::parse(kind).ok_or_else(|| format!("unknown kind {kind}"))?;
    let err = |e: crate::store::StoreError| e.to_string();
    let ids = |list: Vec<String>, kind: EntityKind| -> Result<()> {
        list.iter()
            .try_for_each(|id| store.delete(kind, id).map_err(err))
    };
    match kind {
        EntityKind::Space => {
            ids(
                store
                    .list_by::<crate::domain::SafeCopyOverride>("space_id", id)
                    .map_err(err)?
                    .into_iter()
                    .map(|entry| entry.id)
                    .collect(),
                EntityKind::SafeCopyOverride,
            )?;
            ids(
                store
                    .list_by::<Flow>("space_id", id)
                    .map_err(err)?
                    .into_iter()
                    .map(|e| e.id)
                    .collect(),
                EntityKind::Flow,
            )?;
            ids(
                store
                    .list_by::<Source>("space_id", id)
                    .map_err(err)?
                    .into_iter()
                    .map(|e| e.id)
                    .collect(),
                EntityKind::Source,
            )?;
            ids(
                store
                    .list_by::<Destination>("space_id", id)
                    .map_err(err)?
                    .into_iter()
                    .map(|e| e.id)
                    .collect(),
                EntityKind::Destination,
            )?;
            ids(
                store
                    .list_by::<Project>("space_id", id)
                    .map_err(err)?
                    .into_iter()
                    .filter(|e| !e.global)
                    .map(|e| e.id)
                    .collect(),
                EntityKind::Project,
            )?;
        }
        EntityKind::Source => {
            ids(
                store
                    .list_by::<Flow>("source_id", id)
                    .map_err(err)?
                    .into_iter()
                    .map(|e| e.id)
                    .collect(),
                EntityKind::Flow,
            )?;
        }
        EntityKind::Destination => {
            ids(
                store
                    .list_by::<Flow>("destination_id", id)
                    .map_err(err)?
                    .into_iter()
                    .map(|e| e.id)
                    .collect(),
                EntityKind::Flow,
            )?;
        }
        EntityKind::Project => {
            for mut source in store.list::<Source>().map_err(err)? {
                if let crate::domain::ProjectScope::Selected { project_ids } =
                    &mut source.project_scope
                {
                    let count = project_ids.len();
                    project_ids.retain(|project_id| project_id != id);
                    if project_ids.len() != count {
                        store.put(&source).map_err(err)?;
                    }
                }
            }
        }
        EntityKind::Device => {
            return store.delete_device(id).map_err(err);
        }
        EntityKind::FileRecord | EntityKind::FileCopy | EntityKind::SafeCopyOverride => {
            return Err("file catalog entries are read-only".into())
        }
        _ => {}
    }
    store.delete(kind, id).map_err(err)
}
