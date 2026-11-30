use ntfs::structured_values::{NtfsFileName, NtfsFileNamespace};
use ntfs::{Ntfs, NtfsAttributeType, NtfsFileFlags, NtfsReadSeek};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};

/// Sector-aligned wrapper around `std::fs::File` required on Windows raw volumes
pub struct SectorAlignedReader {
    inner: File,
    pos: u64,
    sector_size: u64,
}

impl SectorAlignedReader {
    pub fn new(file: File) -> Self {
        Self {
            inner: file,
            pos: 0,
            sector_size: 4096,
        }
    }
}

impl Read for SectorAlignedReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let aligned_start = (self.pos / self.sector_size) * self.sector_size;
        let skip = (self.pos - aligned_start) as usize;
        let total_needed = skip + buf.len();
        let aligned_len = ((total_needed + self.sector_size as usize - 1) / self.sector_size as usize)
            * self.sector_size as usize;

        self.inner.seek(SeekFrom::Start(aligned_start))?;
        let mut temp = vec![0u8; aligned_len];
        let n = self.inner.read(&mut temp)?;
        if n <= skip {
            return Ok(0);
        }
        let available = (n - skip).min(buf.len());
        buf[..available].copy_from_slice(&temp[skip..skip + available]);
        self.pos += available as u64;
        Ok(available)
    }
}

impl Seek for SectorAlignedReader {
    fn seek(&mut self, style: SeekFrom) -> std::io::Result<u64> {
        let new_pos = match style {
            SeekFrom::Start(p) => p as i64,
            SeekFrom::Current(delta) => self.pos as i64 + delta,
            SeekFrom::End(_) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Unsupported,
                    "End seek unsupported",
                ))
            }
        };
        if new_pos < 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Negative seek",
            ));
        }
        self.pos = new_pos as u64;
        Ok(self.pos)
    }
}

pub struct MftRecoveredEntry {
    pub record_number: u64,
    pub filename: String,
    pub folder_path: String,
    pub size_bytes: u64,
}

/// Scans the NTFS Master File Table for deleted files and reconstructs their folder paths
pub fn scan_ntfs_mft(source_drive: &str) -> Result<Vec<MftRecoveredEntry>, String> {
    let file = File::open(source_drive).map_err(|e| format!("Failed to open volume: {}", e))?;
    let mut reader = BufReader::with_capacity(65536, SectorAlignedReader::new(file));

    let ntfs = Ntfs::new(&mut reader).map_err(|e| format!("Not a valid NTFS volume: {}", e))?;

    // MFT Record 0 is always the $MFT file itself; its $DATA length tells us how many records exist
    let mft_record_zero = ntfs
        .file(&mut reader, 0)
        .map_err(|e| format!("Failed to read $MFT record 0: {}", e))?;

    let mft_data_size = if let Some(Ok(item)) = mft_record_zero.data(&mut reader, "") {
        item.to_attribute()
            .map(|attr| attr.value_length())
            .unwrap_or(0)
    } else {
        0
    };

    let record_size = ntfs.file_record_size() as u64;
    let total_records = if record_size > 0 {
        mft_data_size / record_size
    } else {
        0
    };

    // Step A: Build directory lookup map: record_id -> (folder_name, parent_record_id)
    let mut dir_map: HashMap<u64, (String, u64)> = HashMap::new();
    let mut deleted_candidates: Vec<(u64, String, u64, u64)> = Vec::new();

    for record_num in 0..total_records {
        let Ok(file_record) = ntfs.file(&mut reader, record_num) else {
            continue;
        };

        // Extract best human-readable filename (prefer Win32 or Win32AndDos over short DOS 8.3 names)
        let mut best_name: Option<(String, u64)> = None;
        let mut attrs = file_record.attributes();
        while let Some(Ok(attr_item)) = attrs.next(&mut reader) {
            let Ok(attr) = attr_item.to_attribute() else {
                continue;
            };
            if let Ok(NtfsAttributeType::FileName) = attr.ty() {
                if let Ok(fn_attr) = attr.structured_value::<_, NtfsFileName>(&mut reader) {
                    let ns = fn_attr.namespace();
                    let name = fn_attr.name().to_string_lossy();
                    let parent_id = fn_attr.parent_directory_reference().file_record_number();

                    if ns != NtfsFileNamespace::Dos || best_name.is_none() {
                        best_name = Some((name, parent_id));
                        if ns == NtfsFileNamespace::Win32 || ns == NtfsFileNamespace::Win32AndDos {
                            break;
                        }
                    }
                }
            }
        }

        let Some((name, parent_id)) = best_name else {
            continue;
        };

        // Skip internal NTFS system metadata files ($MFT, $LogFile, $Bitmap, etc.)
        if name.starts_with('$') && record_num < 24 {
            continue;
        }

        if file_record.is_directory() {
            dir_map.insert(record_num, (name, parent_id));
        } else if !file_record.flags().contains(NtfsFileFlags::IN_USE) {
            // Deleted file found! Get its exact size from the unnamed $DATA attribute
            let size = if let Some(Ok(item)) = file_record.data(&mut reader, "") {
                item.to_attribute()
                    .map(|attr| attr.value_length())
                    .unwrap_or(0)
            } else {
                0
            };

            if size > 0 {
                deleted_candidates.push((record_num, name, parent_id, size));
            }
        }
    }

    // Step B: Walk parent_id chains to reconstruct full directory paths (e.g. "Work\Reports")
    let mut results = Vec::new();
    for (rec_num, filename, mut parent_id, size_bytes) in deleted_candidates {
        let mut path_parts = Vec::new();
        let mut visited = 0;

        // Record 5 is always the NTFS root directory ("\")
        while parent_id != 5 && visited < 32 {
            if let Some((folder_name, next_parent)) = dir_map.get(&parent_id) {
                path_parts.push(folder_name.clone());
                if *next_parent == parent_id {
                    break;
                }
                parent_id = *next_parent;
            } else {
                path_parts.push("Orphaned_Folder".to_string());
                break;
            }
            visited += 1;
        }

        path_parts.reverse();
        let folder_path = if path_parts.is_empty() {
            "Root".to_string()
        } else {
            path_parts.join("\\")
        };

        results.push(MftRecoveredEntry {
            record_number: rec_num,
            filename,
            folder_path,
            size_bytes,
        });
    }

    Ok(results)
}

/// Extracts the exact byte stream of a deleted file using its NTFS $MFT record number
pub fn read_ntfs_file_bytes(source_drive: &str, record_number: u64) -> Result<Vec<u8>, String> {
    let file = File::open(source_drive).map_err(|e| format!("Failed to open volume: {}", e))?;
    let mut reader = BufReader::with_capacity(65536, SectorAlignedReader::new(file));

    let ntfs = Ntfs::new(&mut reader).map_err(|e| e.to_string())?;
    let file_record = ntfs
        .file(&mut reader, record_number)
        .map_err(|e| e.to_string())?;
    let data_item = file_record
        .data(&mut reader, "")
        .ok_or("No default $DATA stream found")?
        .map_err(|e| e.to_string())?;

    let attr = data_item.to_attribute().map_err(|e| e.to_string())?;
    let mut value = attr.value(&mut reader).map_err(|e| e.to_string())?;

    let mut out = vec![0u8; value.len() as usize];
    value
        .read_exact(&mut reader, &mut out)
        .map_err(|e| e.to_string())?;
    Ok(out)
}
