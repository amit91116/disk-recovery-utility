use memchr::memmem;
use serde::Serialize;
use std::fs::{self, File};
use std::io::{Read, Write};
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

#[derive(Clone, Serialize)]
struct RecoveredFileEvent {
    id: usize,
    filename: String,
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
    label: &'static str,
    header: &'static [u8],
    footer: &'static [u8],
    max_size: usize,
}

const SIGNATURES: &[FileSignature] = &[
    FileSignature {
        ext: "jpg",
        label: "JPEG Image",
        header: &[0xFF, 0xD8, 0xFF],
        footer: &[0xFF, 0xD9],
        max_size: 15 * 1024 * 1024,
    },
    FileSignature {
        ext: "png",
        label: "PNG Image",
        header: &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
        footer: &[0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82],
        max_size: 20 * 1024 * 1024,
    },
    FileSignature {
        ext: "pdf",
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

#[tauri::command]
fn start_scan(
    app: AppHandle,
    state: State<'_, ScanState>,
    source_drive: String,
    output_dir: String,
) -> Result<String, String> {
    if state.is_running.load(Ordering::SeqCst) {
        return Err("A scan is already running.".into());
    }

    let is_running = Arc::clone(&state.is_running);
    is_running.store(true, Ordering::SeqCst);

    thread::spawn(move || {
        if let Err(e) = run_carver(&app, &is_running, &source_drive, &output_dir) {
            eprintln!("Carver error: {}", e);
        }
        is_running.store(false, Ordering::SeqCst);
    });

    Ok("Scan started".into())
}

#[tauri::command]
fn stop_scan(state: State<'_, ScanState>) {
    state.is_running.store(false, Ordering::SeqCst);
}

fn run_carver(
    app: &AppHandle,
    is_running: &Arc<AtomicBool>,
    source_path: &str,
    out_dir: &str,
) -> std::io::Result<()> {
    const BUFFER_SIZE: usize = 4096 * 256; // 1 MB sector-aligned buffer
    fs::create_dir_all(out_dir)?;

    let mut disk = File::open(source_path)?;
    let mut buffer = vec![0u8; BUFFER_SIZE];
    let mut active_carve: Option<(File, &'static FileSignature, String, u64, usize)> = None;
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
            if let Some((ref mut file, sig, ref filename, start_offset, ref mut written)) = active_carve {
                // Search for footer using fast SIMD memmem
                if let Some(rel_idx) = memmem::find(&chunk[pos..], sig.footer) {
                    let end_idx = pos + rel_idx + sig.footer.len();
                    let slice = &chunk[pos..end_idx];
                    file.write_all(slice)?;
                    *written += slice.len();

                    let _ = app.emit(
                        "file-recovered",
                        RecoveredFileEvent {
                            id: count,
                            filename: filename.clone(),
                            file_type: sig.label.into(),
                            size_bytes: *written,
                            offset: start_offset,
                        },
                    );

                    active_carve = None;
                    pos = end_idx;
                } else {
                    let remaining = &chunk[pos..];
                    file.write_all(remaining)?;
                    *written += remaining.len();
                    pos = chunk.len();

                    if *written >= sig.max_size {
                        active_carve = None;
                    }
                }
            } else {
                // Find earliest header match among supported signatures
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
                    let full_path = Path::new(out_dir).join(&filename);
                    let mut f = File::create(full_path)?;
                    f.write_all(sig.header)?;

                    active_carve = Some((
                        f,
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
        .invoke_handler(tauri::generate_handler![list_drives, start_scan, stop_scan])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
