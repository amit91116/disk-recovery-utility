mod ntfs_scanner;

use memchr::memmem;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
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
    folder: String,
    file_type: String,
    mime_type: String,
    size_bytes: usize,
    offset: u64,
    mft_record: Option<u64>,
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
    mime: &'static str,
    header: &'static [u8],
    footer: &'static [u8],
    max_size: usize,
}

const SIGNATURES: &[FileSignature] = &[
    FileSignature {
        ext: "jpg",
        folder: "Carved_Images",
        label: "JPEG Image",
        mime: "image/jpeg",
        header: &[0xFF, 0xD8, 0xFF],
        footer: &[0xFF, 0xD9],
        max_size: 15 * 1024 * 1024,
    },
    FileSignature {
        ext: "png",
        folder: "Carved_Images",
        label: "PNG Image",
        mime: "image/png",
        header: &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
        footer: &[0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82],
        max_size: 20 * 1024 * 1024,
    },
    FileSignature {
        ext: "pdf",
        folder: "Carved_Documents",
        label: "PDF Document",
        mime: "application/pdf",
        header: b"%PDF-",
        footer: b"%%EOF",
        max_size: 30 * 1024 * 1024,
    },
    FileSignature {
        ext: "mp4",
        folder: "Carved_Videos",
        label: "MP4 Video",
        mime: "video/mp4",
        header: &[0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70],
        footer: &[0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        max_size: 25 * 1024 * 1024,
    },
];

/// Infers human-readable file type and MIME type from an NTFS filename extension
fn infer_metadata_from_filename(filename: &str) -> (&'static str, &'static str) {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    match ext.as_str() {
        "jpg" | "jpeg" => ("JPEG Image", "image/jpeg"),
        "png" => ("PNG Image", "image/png"),
        "gif" => ("GIF Image", "image/gif"),
        "webp" => ("WebP Image", "image/webp"),
        "pdf" => ("PDF Document", "application/pdf"),
        "mp4" => ("MP4 Video", "video/mp4"),
        "webm" => ("WebM Video", "video/webm"),
        "txt" | "md" | "csv" | "log" | "json" => ("Text Document", "text/plain"),
        "docx" => (
            "Word Document",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
        "xlsx" => (
            "Excel Spreadsheet",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ),
        "zip" => ("ZIP Archive", "application/zip"),
        _ => ("Recovered File", "application/octet-stream"),
    }
}

fn read_raw_slice(source_drive: &str, offset: u64, size_bytes: usize) -> Result<Vec<u8>, String> {
    let mut disk = File::open(source_drive).map_err(|e| format!("Failed to open drive: {}", e))?;

    let sector_size: u64 = 4096;
    let aligned_offset = (offset / sector_size) * sector_size;
    let prefix_skip = (offset - aligned_offset) as usize;
    let total_to_read = prefix_skip + size_bytes;
    let aligned_read_len =
        ((total_to_read + sector_size as usize - 1) / sector_size as usize) * sector_size as usize;

    disk.seek(SeekFrom::Start(aligned_offset))
        .map_err(|e| format!("Seek failed: {}", e))?;

    let mut raw_buf = vec![0u8; aligned_read_len];
    disk.read_exact(&mut raw_buf)
        .map_err(|e| format!("Read failed: {}", e))?;

    Ok(raw_buf[prefix_skip..prefix_skip + size_bytes].to_vec())
}

/// Reads file bytes via NTFS $MFT data runs OR raw disk offset for live previewing
#[tauri::command]
fn preview_file(
    source_drive: String,
    offset: u64,
    size_bytes: usize,
    mft_record: Option<u64>,
) -> Result<Vec<u8>, String> {
    if let Some(rec_num) = mft_record {
        let bytes = ntfs_scanner::read_ntfs_file_bytes(&source_drive, rec_num)?;
        let max_preview = 25 * 1024 * 1024;
        Ok(bytes.into_iter().take(max_preview).collect())
    } else {
        let max_preview = 25 * 1024 * 1024;
        let safe_size = size_bytes.min(max_preview);
        read_raw_slice(&source_drive, offset, safe_size)
    }
}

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

/// Quick Scan: Reads NTFS $MFT to recover original filenames and nested folder paths
#[tauri::command]
fn quick_scan_ntfs(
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
        match ntfs_scanner::scan_ntfs_mft(&source_drive) {
            Ok(entries) => {
                for (idx, entry) in entries.into_iter().enumerate() {
                    if !is_running.load(Ordering::SeqCst) {
                        break;
                    }

                    let (file_type, mime_type) = infer_metadata_from_filename(&entry.filename);

                    let _ = app.emit(
                        "file-discovered",
                        DiscoveredFile {
                            id: idx + 1,
                            filename: entry.filename,
                            folder: entry.folder_path,
                            file_type: file_type.into(),
                            mime_type: mime_type.into(),
                            size_bytes: entry.size_bytes as usize,
                            offset: 0,
                            mft_record: Some(entry.record_number),
                        },
                    );
                }
            }
            Err(e) => {
                eprintln!("NTFS Quick Scan error: {}", e);
                let _ = app.emit("scan-error", e);
            }
        }

        let _ = app.emit(
            "scan-progress",
            ScanProgressEvent {
                mb_scanned: 0,
                is_complete: true,
            },
        );
        is_running.store(false, Ordering::SeqCst);
    });

    Ok("NTFS Quick Scan started".into())
}

/// Deep Scan: Raw sector-by-sector signature carver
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
            eprintln!("Deep Scan error: {}", e);
            let _ = app.emit("scan-error", e.to_string());
        }
        is_running.store(false, Ordering::SeqCst);
    });

    Ok("Deep scan started".into())
}

#[tauri::command]
fn stop_scan(state: State<'_, ScanState>) {
    state.is_running.store(false, Ordering::SeqCst);
}

/// Extracts selected files via either NTFS $MFT data runs or raw byte offsets
#[tauri::command]
fn recover_selected(
    source_drive: String,
    output_dir: String,
    files: Vec<DiscoveredFile>,
) -> Result<usize, String> {
    let mut recovered_count = 0;

    for item in files {
        let target_folder = Path::new(&output_dir).join(&item.folder);
        fs::create_dir_all(&target_folder).map_err(|e| e.to_string())?;

        let file_bytes = if let Some(rec_num) = item.mft_record {
            ntfs_scanner::read_ntfs_file_bytes(&source_drive, rec_num)?
        } else {
            read_raw_slice(&source_drive, item.offset, item.size_bytes)?
        };

        let dest_path = target_folder.join(&item.filename);
        let mut out_file = File::create(&dest_path).map_err(|e| e.to_string())?;
        out_file.write_all(&file_bytes).map_err(|e| e.to_string())?;

        recovered_count += 1;
    }

    Ok(recovered_count)
}

fn index_drive(
    app: &AppHandle,
    is_running: &Arc<AtomicBool>,
    source_path: &str,
) -> std::io::Result<()> {
    const BUFFER_SIZE: usize = 4096 * 256;
    let mut disk = File::open(source_path)?;
    let mut buffer = vec![0u8; BUFFER_SIZE];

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
                            mime_type: sig.mime.into(),
                            size_bytes: *size_so_far,
                            offset: start_offset,
                            mft_record: None,
                        },
                    );
                    active_carve = None;
                    pos = end_idx;
                } else {
                    *size_so_far += chunk.len() - pos;
                    pos = chunk.len();
                    if *size_so_far >= sig.max_size {
                        let _ = app.emit(
                            "file-discovered",
                            DiscoveredFile {
                                id: count,
                                filename: filename.clone(),
                                folder: sig.folder.into(),
                                file_type: sig.label.into(),
                                mime_type: sig.mime.into(),
                                size_bytes: *size_so_far,
                                offset: start_offset,
                                mft_record: None,
                            },
                        );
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
            quick_scan_ntfs,
            start_scan,
            stop_scan,
            recover_selected,
            preview_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
