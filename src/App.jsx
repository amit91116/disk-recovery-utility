import { useEffect, useState, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  HardDrive,
  RefreshCw,
  Zap,
  Search,
  Square,
  Folder,
  Download,
  Eye,
  X,
  Coffee
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";


export default function App() {
  const [drives, setDrives] = useState([]);
  const [selectedDrive, setSelectedDrive] = useState(null);
  const [files, setFiles] = useState([]);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [activeFolder, setActiveFolder] = useState("ALL");
  const [mbScanned, setMbScanned] = useState(0);
  const [scanMode, setScanMode] = useState(""); // "quick" or "deep"
  const [scanning, setScanning] = useState(false);
  const [recovering, setRecovering] = useState(false);

  // Preview state
  const [previewItem, setPreviewItem] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  
  //Buy me coffee link
  const [lastRecovered, setLastRecovered] = useState(null);
  const BMC_URL = "https://buymeacoffee.com/azadworks";

  const handleBuyCoffee = async () => {
    try {
      await openUrl(BMC_URL);
    } catch (err) {
      console.error("Failed to open Buy Me a Coffee link:", err);
    }
  };
  const fetchDrives = async () => {
    try {
      const result = await invoke("list_drives");
      setDrives(result);
      if (result.length > 0 && !selectedDrive) {
        setSelectedDrive(result[result.length - 1]);
      }
    } catch (err) {
      console.error("Failed to list drives:", err);
    }
  };

  useEffect(() => {
    fetchDrives();

    const unlistenFile = listen("file-discovered", (event) => {
      setFiles((prev) => [...prev, event.payload]);
    });

    const unlistenProgress = listen("scan-progress", (event) => {
      setMbScanned(event.payload.mb_scanned);
      if (event.payload.is_complete) {
        setScanning(false);
      }
    });

    const unlistenError = listen("scan-error", (event) => {
      alert(`Scan Error: ${event.payload}`);
      setScanning(false);
    });

    return () => {
      unlistenFile.then((fn) => fn());
      unlistenProgress.then((fn) => fn());
      unlistenError.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const folders = useMemo(() => {
    const map = {};
    for (const f of files) {
      map[f.folder] = (map[f.folder] || 0) + 1;
    }
    return map;
  }, [files]);

  const visibleFiles = useMemo(() => {
    if (activeFolder === "ALL") return files;
    return files.filter((f) => f.folder === activeFolder);
  }, [files, activeFolder]);

  const triggerScan = async (mode) => {
    if (!selectedDrive) return alert("Please select a drive to scan.");
    closePreview();
    setFiles([]);
    setSelectedIds(new Set());
    setActiveFolder("ALL");
    setMbScanned(0);
    setScanMode(mode);
    setScanning(true);

    const command = mode === "quick" ? "quick_scan_ntfs" : "start_scan";
    try {
      await invoke(command, {
        sourceDrive: selectedDrive.raw_device_path,
      });
    } catch (err) {
      alert(`Scan Error: ${err}`);
      setScanning(false);
    }
  };

  const handleStopScan = async () => {
    await invoke("stop_scan");
    setScanning(false);
  };

  const toggleFile = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    const allVisibleSelected =
      visibleFiles.length > 0 && visibleFiles.every((f) => selectedIds.has(f.id));

    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        visibleFiles.forEach((f) => next.delete(f.id));
      } else {
        visibleFiles.forEach((f) => next.add(f.id));
      }
      return next;
    });
  };

  const handlePreview = async (e, file) => {
    e.stopPropagation();
    if (scanning) return alert("Please wait for scan to finish or stop it before previewing.");

    setLoadingPreview(true);
    setPreviewItem(file);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);

    try {
      const rawBytes = await invoke("preview_file", {
        sourceDrive: selectedDrive.raw_device_path,
        offset: file.offset,
        sizeBytes: file.size_bytes,
        mftRecord: file.mft_record,
      });

      const uint8Array = new Uint8Array(rawBytes);
      const blob = new Blob([uint8Array], { type: file.mime_type });
      const url = URL.createObjectURL(blob);
      setPreviewUrl(url);
    } catch (err) {
      alert(`Preview failed: ${err}`);
      setPreviewItem(null);
    } finally {
      setLoadingPreview(false);
    }
  };

  const closePreview = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
    setPreviewItem(null);
  };

  const handleRecoverSelected = async () => {
    const chosenFiles = files.filter((f) => selectedIds.has(f.id));
    if (chosenFiles.length === 0) return;

    const outputDir = await open({
      directory: true,
      multiple: false,
      title: "Select Safe Output Folder (Different Drive)",
    });

    if (!outputDir) return;

    if (outputDir.toUpperCase().startsWith(selectedDrive.mount_point.toUpperCase())) {
      return alert(
        "Safety Warning: Choose an output folder on a DIFFERENT drive so you don't overwrite deleted files!"
      );
    }

    setRecovering(true);
    try {
      const count = await invoke("recover_selected", {
        sourceDrive: selectedDrive.raw_device_path,
        outputDir,
        files: chosenFiles,
      });
      setLastRecovered({ count, outputDir });
    } catch (err) {
      alert(`Recovery Failed: ${err}`);
    } finally {
      setRecovering(false);
    }
  };

  const allVisibleSelected =
    visibleFiles.length > 0 && visibleFiles.every((f) => selectedIds.has(f.id));

  return (
    <div style={{ padding: "24px", fontFamily: "system-ui, sans-serif", maxWidth: "1300px", margin: "0 auto" }}>
      {/* Header & Scan Mode Buttons */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
        <h2>Select Drive to Scan</h2>
        <div style={{ display: "flex", gap: "10px" }}>
          <button
            onClick={fetchDrives}
            disabled={scanning}
            style={{ display: "flex", alignItems: "center", gap: "6px", padding: "8px 12px", cursor: "pointer" }}
          >
            <RefreshCw size={16} /> Refresh
          </button>
          <button
            onClick={handleBuyCoffee}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: "8px 14px",
              backgroundColor: "#FFDD00",
              color: "#000000",
              border: "none",
              borderRadius: "6px",
              fontWeight: "bold",
              cursor: "pointer",
            }}
          >
            <Coffee size={16} /> Buy Me a Coffee
          </button>

          {!scanning ? (
            <>
              <button
                onClick={() => triggerScan("quick")}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "8px 16px",
                  backgroundColor: "#0d9488",
                  color: "#fff",
                  border: "none",
                  borderRadius: "6px",
                  fontWeight: "bold",
                  cursor: "pointer",
                }}
              >
                <Zap size={16} /> Quick Scan (NTFS Names & Folders)
              </button>

              <button
                onClick={() => triggerScan("deep")}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "8px 16px",
                  backgroundColor: "#2563eb",
                  color: "#fff",
                  border: "none",
                  borderRadius: "6px",
                  fontWeight: "bold",
                  cursor: "pointer",
                }}
              >
                <Search size={16} /> Deep Scan (Raw Signatures)
              </button>
            </>
          ) : (
            <button
              onClick={handleStopScan}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                padding: "8px 18px",
                backgroundColor: "#dc2626",
                color: "#fff",
                border: "none",
                borderRadius: "6px",
                fontWeight: "bold",
                cursor: "pointer",
              }}
            >
              <Square size={16} /> Stop Scan
            </button>
          )}
        </div>
      </div>

      {/* Drive Cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))", gap: "12px", marginTop: "12px" }}>
        {drives.map((d) => {
          const isSelected = selectedDrive?.raw_device_path === d.raw_device_path;
          return (
            <div
              key={d.raw_device_path}
              onClick={() => !scanning && setSelectedDrive(d)}
              style={{
                border: isSelected ? "2px solid #2563eb" : "1px solid #cbd5e1",
                borderRadius: "8px",
                padding: "12px",
                cursor: scanning ? "not-allowed" : "pointer",
                backgroundColor: isSelected ? "#eff6ff" : "#ffffff",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: "bold", fontSize: "16px" }}>
                <HardDrive size={18} color={isSelected ? "#2563eb" : "#475569"} />
                <span>{d.mount_point}</span>
              </div>
              <p style={{ margin: "6px 0 0", fontSize: "12px", color: "#64748b" }}>
                {d.file_system || "RAW"} • {d.available_gb} GB free / {d.total_gb} GB
              </p>
            </div>
          );
        })}
      </div>

      {/* Status Bar & Recover Action */}
      <div
        style={{
          marginTop: "20px",
          padding: "12px 16px",
          background: "#f1f5f9",
          borderRadius: "8px",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <div style={{ display: "flex", gap: "24px" }}>
          <span>
            Status: <strong>{scanning ? (scanMode === "quick" ? "Scanning $MFT..." : "Deep Carving...") : "Ready"}</strong>
          </span>
          {scanMode === "deep" && (
            <span>
              Scanned: <strong>{mbScanned} MB</strong>
            </span>
          )}
          <span>
            Found: <strong>{files.length} files</strong>
          </span>
        </div>

        <button
          onClick={handleRecoverSelected}
          disabled={selectedIds.size === 0 || recovering || scanning}
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "10px 18px",
            backgroundColor: selectedIds.size > 0 ? "#16a34a" : "#94a3b8",
            color: "#fff",
            border: "none",
            borderRadius: "6px",
            fontWeight: "bold",
            cursor: selectedIds.size > 0 ? "pointer" : "not-allowed",
          }}
        >
          <Download size={16} />
          {recovering ? "Recovering..." : `Recover Selected (${selectedIds.size})`}
        </button>
      </div>
      {/* Recovery Success Message */}
      {lastRecovered && (
        <div
          style={{
            marginTop: "16px",
            padding: "16px 20px",
            backgroundColor: "#f0fdf4",
            border: "1px solid #86efac",
            borderRadius: "8px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px",
          }}
        >
          <div>
            <strong style={{ color: "#166534", fontSize: "15px" }}>
              Successfully recovered {lastRecovered.count} file(s) to {lastRecovered.outputDir}!
            </strong>
            <p style={{ margin: "4px 0 0", fontSize: "13px", color: "#15803d" }}>
              Did Azad Works save your files today? Consider supporting free, no-paywall software.
            </p>
          </div>

          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <button
              onClick={handleBuyCoffee}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                padding: "9px 16px",
                backgroundColor: "#FFDD00",
                color: "#000000",
                border: "none",
                borderRadius: "6px",
                fontWeight: "bold",
                cursor: "pointer",
              }}
            >
              <Coffee size={16} /> Support Azad Works
            </button>
            <button
              onClick={() => setLastRecovered(null)}
              style={{
                background: "none",
                border: "none",
                color: "#64748b",
                cursor: "pointer",
                padding: "6px",
              }}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* 3-Pane Explorer Layout */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: previewItem ? "220px 1fr 380px" : "220px 1fr",
          gap: "16px",
          marginTop: "20px",
          alignItems: "start",
        }}
      >
        {/* Left Sidebar: Folders */}
        <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px", background: "#f8fafc" }}>
          <h4 style={{ margin: "0 0 12px", color: "#334155" }}>Folders</h4>

          <div
            onClick={() => setActiveFolder("ALL")}
            style={{
              padding: "8px 10px",
              borderRadius: "6px",
              cursor: "pointer",
              background: activeFolder === "ALL" ? "#dbeafe" : "transparent",
              fontWeight: activeFolder === "ALL" ? "bold" : "normal",
              display: "flex",
              justifyContent: "space-between",
              marginBottom: "4px",
            }}
          >
            <span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <Folder size={16} color="#2563eb" /> All Files
            </span>
            <span>{files.length}</span>
          </div>

          {Object.entries(folders).map(([folderName, count]) => (
            <div
              key={folderName}
              onClick={() => setActiveFolder(folderName)}
              title={folderName}
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                cursor: "pointer",
                background: activeFolder === folderName ? "#dbeafe" : "transparent",
                fontWeight: activeFolder === folderName ? "bold" : "normal",
                display: "flex",
                justifyContent: "space-between",
                gap: "8px",
                marginBottom: "4px",
              }}
            >
              <span
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                <Folder size={16} color="#eab308" style={{ flexShrink: 0 }} /> {folderName}
              </span>
              <span>{count}</span>
            </div>
          ))}
        </div>

        {/* Middle Pane: Checkable File List */}
        <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
          <table width="100%" cellPadding={10} style={{ borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ backgroundColor: "#f8fafc", borderBottom: "2px solid #cbd5e1", textAlign: "left" }}>
                <th style={{ width: "36px" }}>
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={toggleSelectAllVisible}
                    disabled={visibleFiles.length === 0}
                  />
                </th>
                <th>Filename</th>
                <th>Type</th>
                <th>Size</th>
                <th style={{ width: "80px" }}>Preview</th>
              </tr>
            </thead>
            <tbody>
              {visibleFiles.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: "center", color: "#94a3b8", padding: "32px" }}>
                    Click <strong>Quick Scan</strong> (for NTFS original filenames &amp; folders) or <strong>Deep Scan</strong>.
                  </td>
                </tr>
              ) : (
                visibleFiles.map((f) => {
                  const checked = selectedIds.has(f.id);
                  const isPreviewing = previewItem?.id === f.id;
                  return (
                    <tr
                      key={f.id}
                      onClick={() => toggleFile(f.id)}
                      style={{
                        borderBottom: "1px solid #e2e8f0",
                        backgroundColor: isPreviewing ? "#eff6ff" : checked ? "#f0fdf4" : "#ffffff",
                        cursor: "pointer",
                      }}
                    >
                      <td>
                        <input type="checkbox" checked={checked} onChange={() => { }} />
                      </td>
                      <td style={{ fontWeight: "500" }}>{f.filename}</td>
                      <td style={{ fontSize: "13px", color: "#475569" }}>{f.file_type}</td>
                      <td style={{ fontSize: "13px" }}>{(f.size_bytes / 1024).toFixed(1)} KB</td>
                      <td>
                        <button
                          onClick={(e) => handlePreview(e, f)}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "4px",
                            padding: "4px 8px",
                            borderRadius: "4px",
                            border: "1px solid #cbd5e1",
                            background: "#fff",
                            cursor: "pointer",
                            fontSize: "12px",
                          }}
                        >
                          <Eye size={14} /> View
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Right Pane: Live Preview */}
        {previewItem && (
          <div
            style={{
              border: "1px solid #cbd5e1",
              borderRadius: "8px",
              padding: "16px",
              background: "#f8fafc",
              position: "sticky",
              top: "20px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
              <strong style={{ fontSize: "14px", wordBreak: "break-all" }}>{previewItem.filename}</strong>
              <button
                onClick={closePreview}
                style={{ background: "none", border: "none", cursor: "pointer", padding: "4px" }}
              >
                <X size={18} />
              </button>
            </div>

            <div
              style={{
                background: "#ffffff",
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                minHeight: "260px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                overflow: "hidden",
              }}
            >
              {loadingPreview && <p style={{ color: "#64748b" }}>Reading raw sectors...</p>}

              {!loadingPreview && previewUrl && previewItem.mime_type.startsWith("image/") && (
                <img
                  src={previewUrl}
                  alt={previewItem.filename}
                  style={{ maxWidth: "100%", maxHeight: "360px", objectFit: "contain" }}
                />
              )}

              {!loadingPreview && previewUrl && previewItem.mime_type === "application/pdf" && (
                <iframe
                  src={previewUrl}
                  title={previewItem.filename}
                  style={{ width: "100%", height: "380px", border: "none" }}
                />
              )}

              {!loadingPreview && previewUrl && previewItem.mime_type.startsWith("video/") && (
                <video
                  src={previewUrl}
                  controls
                  autoPlay
                  style={{ width: "100%", maxHeight: "360px" }}
                />
              )}

              {!loadingPreview &&
                previewUrl &&
                !previewItem.mime_type.startsWith("image/") &&
                previewItem.mime_type !== "application/pdf" &&
                !previewItem.mime_type.startsWith("video/") && (
                  <p style={{ color: "#64748b", padding: "16px", textAlign: "center", fontSize: "13px" }}>
                    No visual preview for <strong>{previewItem.file_type}</strong>, but the file is ready to recover!
                  </p>
                )}
            </div>

            <div style={{ marginTop: "12px", fontSize: "12px", color: "#64748b" }}>
              <div>Path: {previewItem.folder}</div>
              <div>Type: {previewItem.file_type}</div>
              <div>Size: {(previewItem.size_bytes / 1024).toFixed(1)} KB</div>
              <div>
                Source:{" "}
                {previewItem.mft_record !== null
                  ? `NTFS MFT Record #${previewItem.mft_record}`
                  : `Offset 0x${previewItem.offset.toString(16).toUpperCase()}`}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}