use super::{marker::Marker, volumes::VolumeMatch, ProbeInfo};
use crate::domain::{Device, DeviceMapping};

pub(crate) fn identify_volume(
    probe: &ProbeInfo,
    marker: Option<&Marker>,
    devices: &[Device],
    mappings: &[DeviceMapping],
    computer_id: &str,
) -> Option<(String, VolumeMatch)> {
    if let Some(marker) = marker {
        return devices
            .iter()
            .any(|d| d.id == marker.device_id)
            .then(|| (marker.device_id.clone(), VolumeMatch::Marker));
    }

    if let Some(uuid) = probe.volume_uuid.as_deref().filter(|s| !s.is_empty()) {
        let mut matches = devices
            .iter()
            .filter(|d| d.volume_uuid.as_deref() == Some(uuid));
        if let Some(device) = matches.next() {
            if matches.next().is_none() {
                return Some((device.id.clone(), VolumeMatch::VolumeUuid));
            }
        }
    }

    // Removable-media serials can identify the reader, and mount paths are reused.
    if probe.removable {
        return None;
    }

    if let Some(serial) = probe.hw_serial.as_deref().filter(|s| !s.is_empty()) {
        let mut matches = devices.iter().filter(|d| {
            d.hw_serial.as_deref() == Some(serial) && !conflicting_volume_uuid(probe, d)
        });
        if let Some(device) = matches.next() {
            if matches.next().is_none() {
                return Some((device.id.clone(), VolumeMatch::HwSerial));
            }
        }
    }

    mappings
        .iter()
        .filter(|m| m.computer_id == computer_id && same_path(&m.root_path, &probe.mount_path))
        .find_map(|m| {
            devices
                .iter()
                .find(|d| d.id == m.device_id && !conflicting_volume_uuid(probe, d))
                .map(|d| (d.id.clone(), VolumeMatch::Mapping))
        })
}

pub(crate) fn conflicting_volume_uuid(probe: &ProbeInfo, device: &Device) -> bool {
    match (
        probe.volume_uuid.as_deref().filter(|s| !s.is_empty()),
        device.volume_uuid.as_deref().filter(|s| !s.is_empty()),
    ) {
        (Some(actual), Some(expected)) => actual != expected,
        _ => false,
    }
}

pub(crate) fn same_path(a: &str, b: &str) -> bool {
    normalize_path(a) == normalize_path(b)
}

fn normalize_path(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        path.to_string()
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(id: &str, serial: Option<&str>, uuid: Option<&str>) -> Device {
        Device {
            id: id.into(),
            hw_serial: serial.map(str::to_string),
            volume_uuid: uuid.map(str::to_string),
            ..Default::default()
        }
    }

    fn probe(serial: Option<&str>, uuid: Option<&str>) -> ProbeInfo {
        ProbeInfo {
            mount_path: "/Volumes/CARD".into(),
            hw_serial: serial.map(str::to_string),
            volume_uuid: uuid.map(str::to_string),
            ..Default::default()
        }
    }

    #[test]
    fn unique_serial_wins() {
        let got = identify_volume(
            &probe(Some("S1"), Some("V1")),
            None,
            &[device("a", Some("S1"), None)],
            &[],
            "c",
        );
        assert_eq!(got, Some(("a".into(), VolumeMatch::HwSerial)));
    }

    #[test]
    fn ambiguous_serial_falls_back_to_marker() {
        let devices = [device("a", Some("S1"), None), device("b", Some("S1"), None)];
        let marker = Marker {
            device_id: "b".into(),
            name: "B".into(),
            written_at: 1,
        };
        let got = identify_volume(&probe(Some("S1"), None), Some(&marker), &devices, &[], "c");
        assert_eq!(got, Some(("b".into(), VolumeMatch::Marker)));
    }

    #[test]
    fn formatted_card_with_no_marker_or_uuid_is_unknown() {
        let got = identify_volume(
            &probe(None, None),
            None,
            &[device("a", None, Some("old"))],
            &[],
            "c",
        );
        assert_eq!(got, None);
    }

    #[test]
    fn mapping_matches_current_computer_path() {
        let devices = [device("a", None, None)];
        let mappings = [DeviceMapping {
            id: "a@c".into(),
            device_id: "a".into(),
            computer_id: "c".into(),
            root_path: "/Volumes/CARD/".into(),
        }];
        let got = identify_volume(&probe(None, None), None, &devices, &mappings, "c");
        assert_eq!(got, Some(("a".into(), VolumeMatch::Mapping)));
    }

    #[test]
    fn swapped_windows_card_does_not_inherit_reader_serial() {
        let devices = [device("pocket", Some("reader"), Some("pocket-volume"))];
        let mappings = [DeviceMapping {
            id: "pocket@c".into(),
            device_id: "pocket".into(),
            computer_id: "c".into(),
            root_path: "D:/".into(),
        }];
        let sony = ProbeInfo {
            mount_path: "D:\\".into(),
            name: "SonyA7IV_IV".into(),
            hw_serial: Some("reader".into()),
            volume_uuid: Some("sony-volume".into()),
            removable: true,
            ..Default::default()
        };
        assert_eq!(identify_volume(&sony, None, &devices, &mappings, "c"), None);
    }

    #[test]
    fn swapped_windows_card_does_not_inherit_drive_mapping() {
        let devices = [device("pocket", None, Some("pocket-volume"))];
        let mappings = [DeviceMapping {
            id: "pocket@c".into(),
            device_id: "pocket".into(),
            computer_id: "c".into(),
            root_path: "D:/".into(),
        }];
        let sony = ProbeInfo {
            mount_path: "D:\\".into(),
            name: "SonyA7IV_IV".into(),
            volume_uuid: Some("sony-volume".into()),
            removable: true,
            ..Default::default()
        };
        assert_eq!(identify_volume(&sony, None, &devices, &mappings, "c"), None);
    }

    #[test]
    fn swapped_windows_card_marker_beats_shared_reader_serial() {
        let devices = [
            device("pocket", Some("reader"), Some("pocket-volume")),
            device("sony", None, Some("sony-volume")),
        ];
        let sony = ProbeInfo {
            mount_path: "D:/".into(),
            name: "SonyA7IV_IV".into(),
            hw_serial: Some("reader".into()),
            volume_uuid: Some("sony-volume".into()),
            removable: true,
            ..Default::default()
        };
        let marker = Marker {
            device_id: "sony".into(),
            name: "SonyA7IV_IV".into(),
            written_at: 1,
        };
        assert_eq!(
            identify_volume(&sony, Some(&marker), &devices, &[], "c"),
            Some(("sony".into(), VolumeMatch::Marker))
        );
    }

    #[test]
    fn registered_cards_keep_separate_identity_at_the_same_windows_drive() {
        let devices = [
            device("pocket", Some("reader"), Some("pocket-volume")),
            device("sony", Some("reader"), Some("sony-volume")),
        ];
        let mappings: Vec<_> = devices
            .iter()
            .map(|d| DeviceMapping {
                id: format!("{}@c", d.id),
                device_id: d.id.clone(),
                computer_id: "c".into(),
                root_path: "D:/".into(),
            })
            .collect();
        for (id, uuid) in [("pocket", "pocket-volume"), ("sony", "sony-volume")] {
            for mount_path in ["D:/", "D:\\", "d:\\"] {
                for name in ["Pocket4", "SonyA7IV_IV", "Renamed card", "SAME_LABEL"] {
                    let mounted = ProbeInfo {
                        mount_path: mount_path.into(),
                        name: name.into(),
                        hw_serial: Some("reader".into()),
                        volume_uuid: Some(uuid.into()),
                        removable: true,
                        ..Default::default()
                    };
                    assert_eq!(
                        identify_volume(&mounted, None, &devices, &mappings, "c"),
                        Some((id.into(), VolumeMatch::VolumeUuid))
                    );
                }
            }
        }
    }

    #[test]
    fn removable_card_without_identity_cannot_use_serial_or_mapping() {
        let devices = [device("pocket", Some("reader"), None)];
        let mappings = [DeviceMapping {
            id: "pocket@c".into(),
            device_id: "pocket".into(),
            computer_id: "c".into(),
            root_path: "D:/".into(),
        }];
        let mounted = ProbeInfo {
            mount_path: "D:/".into(),
            hw_serial: Some("reader".into()),
            removable: true,
            ..Default::default()
        };
        assert_eq!(
            identify_volume(&mounted, None, &devices, &mappings, "c"),
            None
        );
    }

    #[test]
    fn conflicting_uuid_rejects_fallbacks_even_when_reader_reports_fixed_media() {
        let devices = [device("pocket", Some("reader"), Some("pocket-volume"))];
        let mappings = [DeviceMapping {
            id: "pocket@c".into(),
            device_id: "pocket".into(),
            computer_id: "c".into(),
            root_path: "D:/".into(),
        }];
        let mounted = ProbeInfo {
            mount_path: "D:/".into(),
            hw_serial: Some("reader".into()),
            volume_uuid: Some("sony-volume".into()),
            removable: false,
            ..Default::default()
        };
        assert_eq!(
            identify_volume(&mounted, None, &devices, &mappings, "c"),
            None
        );
    }

    #[test]
    fn unregistered_marker_does_not_fall_back_to_another_device() {
        let devices = [device("pocket", Some("reader"), Some("volume"))];
        let marker = Marker {
            device_id: "sony".into(),
            name: "SonyA7IV_IV".into(),
            written_at: 1,
        };
        assert_eq!(
            identify_volume(
                &probe(Some("reader"), Some("volume")),
                Some(&marker),
                &devices,
                &[],
                "c"
            ),
            None
        );
    }
}
