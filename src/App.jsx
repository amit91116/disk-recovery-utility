import { useEffect, useState, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  HardDrive,
  RefreshCw,
  Play,
  Square,
  Folder,
  CheckSquare,
  Download,
} from "lucide-react";

export default function App() {
  const [drives, setDrives] = useState([]);
  const [selectedDrive, setSelectedDrive] = useState(null);
  const [files, setFiles] = useState([]);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [activeFolder, setActiveFolder] = useState("ALL");
  const [mbScanned, setMbScanned] = useState(0);
  const [scanning, setScanning] = useState(false);
  const [recovering, setRecovering] = useState(false);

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

    return () => {
      unlistenFile.then((fn) => fn());
      unlistenProgress.then((fn) => fn());
    };
  }, []);

  // Group discovered files into folders
  const folders = useMemo(() => {
    const map = {};
    for (const f of files) {
      map[f.folder] = (map[f.folder] || 0) + 1;
    }
    return map;
  }, [files]);

  // Filter table rows by active folder
  const visibleFiles = useMemo(() => {
    if (activeFolder === "ALL") return files;
    return files.filter((f) => f.folder === activeFolder);
  }, [files, activeFolder]);

  const handleStartScan = async () => {
    if (!selectedDrive) return alert("Please select a drive to scan.");
    setFiles([]);
    setSelectedIds(new Set());
    setActiveFolder("ALL");
    setMbScanned(0);
    setScanning(true);

    try {
      await invoke("start_scan", {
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
      alert(`Successfully recovered ${count} file(s) to ${outputDir}`);
    } catch (err) {
      alert(`Recovery Failed: ${err}`);
    } finally {
      setRecovering(false);
    }
  };

  const allVisibleSelected =
    visibleFiles.length > 0 && visibleFiles.every((f) => selectedIds.has(f.id));

  return (
    <div style={{ padding: "24px", fontFamily: "system-ui, sans-serif", maxWidth: "1050px", margin: "0 auto" }}>
      {/* Header & Drive Picker */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h2>1. Select Drive to Scan</h2>
        <div style={{ display: "flex", gap: "10px" }}>
          <button
            onClick={fetchDrives}
            disabled={scanning}
            style={{ display: "flex", alignItems: "center", gap: "6px", padding: "8px 12px", cursor: "pointer" }}
          >
            <RefreshCw size={16} /> Refresh
          </button>

          {!scanning ? (
            <button
              onClick={handleStartScan}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                padding: "8px 18px",
                backgroundColor: "#2563eb",
                color: "#fff",
                border: "none",
                borderRadius: "6px",
                fontWeight: "bold",
                cursor: "pointer",
              }}
            >
              <Play size={16} /> Start Scan
            </button>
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
            Status: <strong>{scanning ? "Indexing..." : "Ready"}</strong>
          </span>
          <span>
            Scanned: <strong>{mbScanned} MB</strong>
          </span>
          <span>
            Found: <strong>{files.length} files</strong>
          </span>
        </div>

        <button
          onClick={handleRecoverSelected}
          disabled={selectedIds.size === 0 || recovering || scanning}
          style={{
            display: "flex",
            alignItems: "center", gap: "8px",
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

      {/* Explorer Layout: Folder Tree + File Selection Table */}
      <div style={{ display: "grid", gridTemplateColumns: "220px 1fr", gap: "20px", marginTop: "20px" }}>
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
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                cursor: "pointer",
                background: activeFolder === folderName ? "#dbeafe" : "transparent",
                fontWeight: activeFolder === folderName ? "bold" : "normal",
                display: "flex",
                justifyContent: "space-between",
                marginBottom: "4px",
              }}
            >
              <span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <Folder size={16} color="#eab308" /> {folderName}
              </span>
              <span>{count}</span>
            </div>
          ))}
        </div>

        {/* Right Pane: Checkable File List */}
        <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
          <table width="100%" cellPadding={10} style={{ borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ backgroundColor: "#f8fafc", borderBottom: "2px solid #cbd5e1", textAlign: "left" }}>
                <th style={{ width: "40px" }}>
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={toggleSelectAllVisible}
                    disabled={visibleFiles.length === 0}
                  />
                </th>
                <th>Filename</th>
                <th>Folder</th>
                <th>Type</th>
                <th>Size</th>
              </tr>
            </thead>
            <tbody>
              {visibleFiles.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: "center", color: "#94a3b8", padding: "32px" }}>
                    No files indexed yet. Click <strong>Start Scan</strong> to find recoverable files.
                  </td>
                </tr>
              ) : (
                visibleFiles.map((f) => {
                  const checked = selectedIds.has(f.id);
                  return (
                    <tr
                      key={f.id}
                      onClick={() => toggleFile(f.id)}
                      style={{
                        borderBottom: "1px solid #e2e8f0",
                        backgroundColor: checked ? "#f0fdf4" : "#ffffff",
                        cursor: "pointer",
                      }}
                    >
                      <td>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => { }}
                        />
                      </td>
                      <td style={{ fontWeight: "500" }}>{f.filename}</td>
                      <td style={{ color: "#64748b", fontSize: "13px" }}>{f.folder}</td>
                      <td>{f.file_type}</td>
                      <td>{(f.size_bytes / 1024).toFixed(1)} KB</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}