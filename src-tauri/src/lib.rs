use memchr::memmem;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use sysinfo::Disks;
use tauri::{AppHandle, Emitter, State};

#[derive(Serialize)]
pub struct DriveInfo {
    name: String,
    mount_point: String,
    raw_device_path: String,
    file_system: String,
    total_gb: f64,
    available_gb: f64,
    is_removable: bool,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct DiscoveredFile {
    id: usize,
    filename: String,
    folder: String, // Virtual folder category (e.g., "Images", "Documents")
    file_type: String,
    size_bytes: usize,
    offset: u64,
}

#[derive(Clone, Serialize)]
struct ScanProgressEvent {
    mb_scanned: u64,
    is_complete: bool,
}

struct ScanState {
    is_running: Arc<AtomicBool>,
}

struct FileSignature {
    ext: &'static str,
    folder: &'static str,
    label: &'static str,
    header: &'static [u8],
    footer: &'static [u8],
    max_size: usize,
}

const SIGNATURES: &[FileSignature] = &[
    FileSignature {
        ext: "jpg",
        folder: "Images",
        label: "JPEG Image",
        header: &[0xFF, 0xD8, 0xFF],
        footer: &[0xFF, 0xD9],
        max_size: 15 * 1024 * 1024,
    },
    FileSignature {
        ext: "png",
        folder: "Images",
        label: "PNG Image",
        header: &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
        footer: &[0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82],
        max_size: 20 * 1024 * 1024,
    },
    FileSignature {
        ext: "pdf",
        folder: "Documents",
        label: "PDF Document",
        header: b"%PDF-",
        footer: b"%%EOF",
        max_size: 30 * 1024 * 1024,
    },
];

#[tauri::command]
fn list_drives() -> Vec<DriveInfo> {
    let disks = Disks::new_with_refreshed_list();
    let mut drives = Vec::new();

    for disk in &disks {
        let mount = disk.mount_point().to_string_lossy().to_string();

        #[cfg(windows)]
        let raw_path = {
            let trimmed = mount.trim_end_matches('\\');
            format!(r"\\.\{}", trimmed)
        };

        #[cfg(not(windows))]
        let raw_path = disk.name().to_string_lossy().to_string();

        let bytes_to_gb = |b: u64| (b as f64 / 1_073_741_824.0 * 100.0).round() / 100.0;

        drives.push(DriveInfo {
            name: disk.name().to_string_lossy().to_string(),
            mount_point: mount,
            raw_device_path: raw_path,
            file_system: disk.file_system().to_string_lossy().to_string(),
            total_gb: bytes_to_gb(disk.total_space()),
            available_gb: bytes_to_gb(disk.available_space()),
            is_removable: disk.is_removable(),
        });
    }

    drives
}

/// Phase 1: Dry Scan - Finds file offsets & sizes without writing anything to disk
#[tauri::command]
fn start_scan(
    app: AppHandle,
    state: State<'_, ScanState>,
    source_drive: String,
) -> Result<String, String> {
    if state.is_running.load(Ordering::SeqCst) {
        return Err("A scan is already running.".into());
    }

    let is_running = Arc::clone(&state.is_running);
    is_running.store(true, Ordering::SeqCst);

    thread::spawn(move || {
        if let Err(e) = index_drive(&app, &is_running, &source_drive) {
            eprintln!("Scan error: {}", e);
        }
        is_running.store(false, Ordering::SeqCst);
    });

    Ok("Dry scan started".into())
}

#[tauri::command]
fn stop_scan(state: State<'_, ScanState>) {
    state.is_running.store(false, Ordering::SeqCst);
}

/// Phase 2: Selective Recovery - Seeks directly to chosen offsets and extracts only selected files
#[tauri::command]
fn recover_selected(
    source_drive: String,
    output_dir: String,
    files: Vec<DiscoveredFile>,
) -> Result<usize, String> {
    let mut disk = File::open(&source_drive).map_err(|e| format!("Failed to open drive: {}", e))?;
    let mut recovered_count = 0;

    for item in files {
        // Recreate folder hierarchy inside output directory (e.g., C:\Recovered\Images\)
        let target_folder = Path::new(&output_dir).join(&item.folder);
        fs::create_dir_all(&target_folder).map_err(|e| e.to_string())?;

        // Align seek offset to 4096-byte sector boundary for Windows raw volume compatibility
        let sector_size: u64 = 4096;
        let aligned_offset = (item.offset / sector_size) * sector_size;
        let prefix_skip = (item.offset - aligned_offset) as usize;
        let total_to_read = prefix_skip + item.size_bytes;

        // Round read length up to nearest sector boundary
        let aligned_read_len = ((total_to_read + sector_size as usize - 1) / sector_size as usize) * sector_size as usize;

        disk.seek(SeekFrom::Start(aligned_offset))
            .map_err(|e| format!("Seek failed for {}: {}", item.filename, e))?;

        let mut raw_buf = vec![0u8; aligned_read_len];
        disk.read_exact(&mut raw_buf)
            .map_err(|e| format!("Read failed for {}: {}", item.filename, e))?;

        // Slice out the exact file bytes and write to destination
        let file_bytes = &raw_buf[prefix_skip..prefix_skip + item.size_bytes];
        let dest_path = target_folder.join(&item.filename);
        let mut out_file = File::create(&dest_path).map_err(|e| e.to_string())?;
        out_file.write_all(file_bytes).map_err(|e| e.to_string())?;

        recovered_count += 1;
    }

    Ok(recovered_count)
}

fn index_drive(
    app: &AppHandle,
    is_running: &Arc<AtomicBool>,
    source_path: &str,
) -> std::io::Result<()> {
    const BUFFER_SIZE: usize = 4096 * 256; // 1 MB sector-aligned buffer
    let mut disk = File::open(source_path)?;
    let mut buffer = vec![0u8; BUFFER_SIZE];

    // Track (signature, filename, start_offset, bytes_accumulated)
    let mut active_carve: Option<(&'static FileSignature, String, u64, usize)> = None;
    let mut count = 0usize;
    let mut total_scanned = 0u64;

    while is_running.load(Ordering::SeqCst) {
        let mut bytes_read = 0;
        while bytes_read < buffer.len() {
            match disk.read(&mut buffer[bytes_read..]) {
                Ok(0) => break,
                Ok(n) => bytes_read += n,
                Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        if bytes_read == 0 {
            break;
        }

        let chunk = &buffer[..bytes_read];
        let mut pos = 0;

        while pos < chunk.len() {
            if let Some((sig, ref filename, start_offset, ref mut size_so_far)) = active_carve {
                if let Some(rel_idx) = memmem::find(&chunk[pos..], sig.footer) {
                    let end_idx = pos + rel_idx + sig.footer.len();
                    *size_so_far += end_idx - pos;

                    let _ = app.emit(
                        "file-discovered",
                        DiscoveredFile {
                            id: count,
                            filename: filename.clone(),
                            folder: sig.folder.into(),
                            file_type: sig.label.into(),
                            size_bytes: *size_so_far,
                            offset: start_offset,
                        },
                    );

                    active_carve = None;
                    pos = end_idx;
                } else {
                    *size_so_far += chunk.len() - pos;
                    pos = chunk.len();

                    if *size_so_far >= sig.max_size {
                        active_carve = None;
                    }
                }
            } else {
                let mut earliest: Option<(usize, &'static FileSignature)> = None;
                for sig in SIGNATURES {
                    if let Some(rel_idx) = memmem::find(&chunk[pos..], sig.header) {
                        let abs_idx = pos + rel_idx;
                        if earliest.map_or(true, |(best_idx, _)| abs_idx < best_idx) {
                            earliest = Some((abs_idx, sig));
                        }
                    }
                }

                if let Some((match_idx, sig)) = earliest {
                    count += 1;
                    let filename = format!("recovered_{:04}.{}", count, sig.ext);
                    active_carve = Some((
                        sig,
                        filename,
                        total_scanned + match_idx as u64,
                        sig.header.len(),
                    ));
                    pos = match_idx + sig.header.len();
                } else {
                    pos = chunk.len();
                }
            }
        }

        total_scanned += bytes_read as u64;
        if total_scanned % (8 * 1024 * 1024) == 0 {
            let _ = app.emit(
                "scan-progress",
                ScanProgressEvent {
                    mb_scanned: total_scanned / (1024 * 1024),
                    is_complete: false,
                },
            );
        }
    }

    let _ = app.emit(
        "scan-progress",
        ScanProgressEvent {
            mb_scanned: total_scanned / (1024 * 1024),
            is_complete: true,
        },
    );
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(ScanState {
            is_running: Arc::new(AtomicBool::new(false)),
        })
        .invoke_handler(tauri::generate_handler![
            list_drives,
            start_scan,
            stop_scan,
            recover_selected
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
