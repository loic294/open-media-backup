use super::{
    identify::{conflicting_volume_uuid, identify_volume},
    marker::{read_marker, write_marker},
    volumes::{probe_path, upsert_mapping},
    DeviceError,
};
use crate::{
    domain::{new_id, Device},
    store::Store,
};
use std::path::{Path, PathBuf};

pub fn register_device(
    store: &Store,
    mount_path: &str,
    mut device: Device,
) -> Result<Device, DeviceError> {
    if device.id.is_empty() {
        device.id = new_id();
    }
    refresh_device_hints(&mut device, mount_path, false);
    if let Err(err) = write_marker(Path::new(mount_path), &device) {
        log::warn!("failed to write device marker at {mount_path}: {err}");
    }
    store.put(&device)?;
    upsert_mapping(store, &device.id, store.computer_id(), mount_path);
    Ok(device)
}

pub fn relink_device(
    store: &Store,
    device_id: &str,
    mount_path: &str,
) -> Result<Device, DeviceError> {
    let mut device = store
        .get::<Device>(device_id)?
        .ok_or_else(|| DeviceError::NotFound(device_id.into()))?;
    refresh_device_hints(&mut device, mount_path, true);
    if let Err(err) = write_marker(Path::new(mount_path), &device) {
        log::warn!("failed to write device marker at {mount_path}: {err}");
    }
    store.put(&device)?;
    upsert_mapping(store, &device.id, store.computer_id(), mount_path);
    Ok(device)
}

pub fn resolve_root(store: &Store, device_id: &str) -> Option<PathBuf> {
    let id = format!("{}@{}", device_id, store.computer_id());
    let mapping = store
        .get::<crate::domain::DeviceMapping>(&id)
        .ok()
        .flatten()?;
    let path = PathBuf::from(&mapping.root_path);
    if !path.exists() {
        return None;
    }
    let devices = store
        .list::<Device>()
        .map_err(|err| {
            log::warn!("failed to list devices while resolving {device_id}: {err}");
        })
        .ok()?;
    let device = devices.iter().find(|d| d.id == device_id)?;
    if let Some(marker) = read_marker(&path) {
        return (marker.device_id == device_id).then_some(path);
    }
    let root_path = path.to_str().or_else(|| {
        log::warn!("device mapping {id} is not a UTF-8 path");
        None
    })?;
    let mut probe = probe_path(root_path);
    if !probe.removable {
        return (!conflicting_volume_uuid(&probe, device)).then_some(path);
    }
    let marker = read_marker(Path::new(&probe.mount_path));
    // Folder mappings identify their registered root, not the containing volume's root.
    probe.mount_path = mapping.root_path.clone();
    let mappings = store
        .list::<crate::domain::DeviceMapping>()
        .map_err(|err| {
            log::warn!("failed to list mappings while resolving {device_id}: {err}");
        })
        .ok()?;
    let matched = identify_volume(
        &probe,
        marker.as_ref(),
        &devices,
        &mappings,
        store.computer_id(),
    )?;
    (matched.0 == device_id).then_some(path)
}

fn refresh_device_hints(device: &mut Device, mount_path: &str, overwrite: bool) {
    let probe = probe_path(mount_path);
    if device.name.is_empty() {
        device.name = probe.name;
    }
    if overwrite || device.hw_serial.is_none() {
        device.hw_serial = probe.hw_serial;
    }
    if overwrite || device.volume_uuid.is_none() {
        device.volume_uuid = probe.volume_uuid;
    }
    if overwrite || device.capacity_bytes.is_none() {
        device.capacity_bytes = probe.total_bytes;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    #[test]
    fn registers_arbitrary_folder_and_mapping() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in_memory().unwrap();
        let device = register_device(
            &store,
            dir.path().to_str().unwrap(),
            Device {
                name: "NAS".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!device.id.is_empty());
        assert_eq!(resolve_root(&store, &device.id).unwrap(), dir.path());
    }

    #[test]
    fn relink_missing_device_errors() {
        let store = Store::open_in_memory().unwrap();
        assert!(matches!(
            relink_device(&store, "missing", "."),
            Err(DeviceError::NotFound(_))
        ));
    }

    #[test]
    fn replaced_card_marker_rejects_stale_mapping() {
        let dir = tempfile::Builder::new()
            .prefix("card swap ")
            .tempdir()
            .unwrap();
        let store = Store::open_in_memory().unwrap();
        let pocket = register_device(
            &store,
            dir.path().to_str().unwrap(),
            Device {
                name: "Pocket4".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let sony = register_device(
            &store,
            dir.path().to_str().unwrap(),
            Device {
                name: "SonyA7IV_IV".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(resolve_root(&store, &pocket.id), None);
        assert_eq!(
            std::fs::canonicalize(resolve_root(&store, &sony.id).unwrap()).unwrap(),
            std::fs::canonicalize(dir.path()).unwrap()
        );
        drop(dir);
        assert_eq!(resolve_root(&store, &sony.id), None);
    }

    #[test]
    fn markerless_fixed_folder_keeps_its_explicit_mapping() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in_memory().unwrap();
        let device = register_device(
            &store,
            dir.path().to_str().unwrap(),
            Device {
                name: "Archive".into(),
                ..Default::default()
            },
        )
        .unwrap();
        store
            .put(&Device {
                id: "another-folder".into(),
                volume_uuid: device.volume_uuid.clone(),
                ..Default::default()
            })
            .unwrap();
        std::fs::remove_file(
            dir.path()
                .join(super::super::MARKER_DIR)
                .join("device.json"),
        )
        .unwrap();
        assert_eq!(
            std::fs::canonicalize(resolve_root(&store, &device.id).unwrap()).unwrap(),
            std::fs::canonicalize(dir.path()).unwrap()
        );
    }
}
