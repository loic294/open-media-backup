use crate::domain::{Device, Source};
use crate::paths::join_relative;
use crate::store::Store;
use std::path::{Path, PathBuf};
use std::process::Command;

pub(super) fn format_folders(store: &Store, device_id: &str) -> Result<Vec<String>, String> {
    let sources = store.list::<Source>().map_err(|e| e.to_string())?;
    let mut folders = std::collections::BTreeSet::new();
    for source in sources
        .iter()
        .filter(|source| source.device_id == device_id)
    {
        source.validate_format_folders()?;
        folders.extend(source.format_folders.iter().cloned());
    }
    Ok(folders.into_iter().collect())
}

pub(super) fn recreate_folders(root: &Path, folders: &[String]) -> Result<(), String> {
    for folder in folders {
        crate::domain::validate_format_folder(folder)?;
    }
    if !root.is_dir() {
        return Err("formatted volume is not mounted".into());
    }
    for folder in folders {
        let path = join_relative(root, folder);
        let relative = path.strip_prefix(root).map_err(|e| e.to_string())?;
        let mut current = root.to_path_buf();
        for component in relative.components() {
            current.push(component);
            let result = match std::fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => Ok(()),
                Ok(_) => Err(std::io::Error::other(
                    "path is not a directory or is a symlink",
                )),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(&current),
                Err(e) => Err(e),
            };
            result.map_err(|e| {
                format!("volume was formatted, but could not recreate folder {folder:?}: {e}")
            })?;
        }
    }
    Ok(())
}

/// Volume labels are limited (exFAT: 11 chars on macOS diskutil, 15 on Windows).
fn label(name: &str) -> String {
    let clean: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == ' ' || *c == '_')
        .collect();
    let trimmed: String = clean.trim().chars().take(11).collect();
    if trimmed.is_empty() {
        "MEDIA".into()
    } else {
        trimmed.to_uppercase()
    }
}

fn device_label(device: &Device) -> String {
    let name = device.format_name.trim();
    label(if name.is_empty() { &device.name } else { name })
}

fn run(mut cmd: Command) -> Result<(), String> {
    let output = cmd
        .output()
        .map_err(|e| format!("could not start formatter: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "format failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

pub(super) enum FormattedVolume {
    MacDevice(String),
    MountPoint(PathBuf),
}

impl FormattedVolume {
    pub(super) fn mounted_root(self) -> Result<PathBuf, String> {
        match self {
            Self::MacDevice(identifier) => {
                diskutil_info(&identifier, "MountPoint").map(PathBuf::from)
            }
            Self::MountPoint(root) => Ok(root),
        }
    }
}

fn diskutil_info(target: &str, field: &str) -> Result<String, String> {
    let output = Command::new("diskutil")
        .args(["info", "-plist", target])
        .output()
        .map_err(|e| format!("could not inspect format volume: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "could not inspect format volume: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    diskutil_field(&output.stdout, field)
}

fn diskutil_field(bytes: &[u8], field: &str) -> Result<String, String> {
    let info = plist::Value::from_reader_xml(bytes)
        .map_err(|e| format!("invalid format volume information: {e}"))?;
    info.as_dictionary()
        .and_then(|dict| dict.get(field))
        .and_then(plist::Value::as_string)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| format!("format volume information is missing {field}"))
}

/// Erases the volume as exFAT. Resolve its mount point afterward: macOS may rename it.
pub(super) fn quick_format(root: &Path, device: &Device) -> Result<FormattedVolume, String> {
    if cfg!(target_os = "macos") {
        if !root.starts_with("/Volumes/") || root.components().count() != 3 {
            return Err("refusing to format something that is not an external volume".into());
        }
        let target = root.to_str().ok_or("volume path is not valid UTF-8")?;
        let identifier = diskutil_info(target, "DeviceIdentifier")?;
        let mut cmd = Command::new("diskutil");
        cmd.args(["eraseVolume", "ExFAT", &device_label(device)])
            .arg(&identifier);
        run(cmd)?;
        Ok(FormattedVolume::MacDevice(identifier))
    } else if cfg!(target_os = "windows") {
        let letter = root
            .to_string_lossy()
            .chars()
            .next()
            .filter(|c| c.is_ascii_alphabetic())
            .ok_or("no drive letter")?;
        if letter.eq_ignore_ascii_case(&'C') {
            return Err("refusing to format the system drive".into());
        }
        let script = format!(
            "Format-Volume -DriveLetter {letter} -FileSystem exFAT -NewFileSystemLabel '{}' -Force -Confirm:$false",
            device_label(device)
        );
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
        run(cmd)?;
        Ok(FormattedVolume::MountPoint(root.to_path_buf()))
    } else {
        Err("quick format is not supported on this platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_folders_collects_all_sources_on_only_the_formatted_device() {
        let store = Store::open_in_memory().unwrap();
        for (id, space_id, device_id, paths) in [
            ("a", "one", "card", vec!["DCIM/100MEDIA", "PRIVATE/Clips"]),
            (
                "b",
                "two",
                "card",
                vec!["DCIM/100MEDIA", "Video Files/Clips"],
            ),
            ("c", "one", "other", vec!["Other"]),
        ] {
            store
                .put(&Source {
                    id: id.into(),
                    space_id: space_id.into(),
                    device_id: device_id.into(),
                    format_folders: paths.into_iter().map(str::to_owned).collect(),
                    ..Default::default()
                })
                .unwrap();
        }
        let folders = format_folders(&store, "card").unwrap();
        assert_eq!(
            folders,
            ["DCIM/100MEDIA", "PRIVATE/Clips", "Video Files/Clips"]
        );
        let volume = tempfile::tempdir().unwrap();
        recreate_folders(volume.path(), &folders).unwrap();
        recreate_folders(volume.path(), &folders).unwrap();
        for folder in &folders {
            assert!(join_relative(volume.path(), folder).is_dir());
        }
        assert!(!volume.path().join("Other").exists());
    }

    #[test]
    fn format_folders_errors_do_not_create_missing_mounts_or_follow_symlinks() {
        let volume = tempfile::tempdir().unwrap();
        let missing = volume.path().join("missing mount");
        assert!(recreate_folders(&missing, &["DCIM".into()]).is_err());
        assert!(!missing.exists());
        std::fs::write(volume.path().join("PRIVATE"), b"file").unwrap();
        assert!(recreate_folders(volume.path(), &["PRIVATE/Clips".into()])
            .unwrap_err()
            .contains("volume was formatted"));
        assert!(recreate_folders(volume.path(), &["DCIM".into(), "../escape".into()]).is_err());
        assert!(!volume.path().join("DCIM").exists());
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), volume.path().join("link")).unwrap();
            assert!(recreate_folders(volume.path(), &["link/Clips".into()]).is_err());
            assert!(!outside.path().join("Clips").exists());
        }
    }

    #[test]
    fn format_name_labels_are_safe() {
        assert_eq!(super::label("CAM1 Card #1 extra"), "CAM1 CARD 1");
        assert_eq!(super::label("ü/"), "MEDIA");
    }

    #[test]
    fn format_name_overrides_display_name_only_for_formatting() {
        let mut device = Device {
            name: "Camera card".into(),
            format_name: " a7_iv ".into(),
            ..Default::default()
        };
        assert_eq!(device_label(&device), "A7_IV");
        assert_eq!(device.name, "Camera card");
        device.format_name = "   ".into();
        assert_eq!(device_label(&device), "CAMERA CARD");
        device.format_name.clear();
        assert_eq!(device_label(&device), "CAMERA CARD");
        device.format_name = "ü/'".into();
        assert_eq!(device_label(&device), "MEDIA");
    }

    #[test]
    fn format_name_mount_resolution_uses_disk_identifier_not_label() {
        let xml = br#"<?xml version="1.0"?><plist version="1.0"><dict>
            <key>DeviceIdentifier</key><string>disk4s1</string>
            <key>MountPoint</key><string>/Volumes/A7_IV 1</string>
            </dict></plist>"#;
        assert_eq!(diskutil_field(xml, "DeviceIdentifier").unwrap(), "disk4s1");
        assert_eq!(
            diskutil_field(xml, "MountPoint").unwrap(),
            "/Volumes/A7_IV 1"
        );
        assert!(diskutil_field(b"invalid", "MountPoint").is_err());
        let unmounted = br#"<?xml version="1.0"?><plist version="1.0"><dict>
            <key>DeviceIdentifier</key><string>disk4s1</string></dict></plist>"#;
        assert!(diskutil_field(unmounted, "MountPoint").is_err());
    }
}
