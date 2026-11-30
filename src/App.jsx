import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { HardDrive, RefreshCw, FolderOpen, Play, Square, FileCheck } from "lucide-react";

export default function App() {
  const [drives, setDrives] = useState([]);
  const [selectedDrive, setSelectedDrive] = useState(null);
  const [outputDir, setOutputDir] = useState("");
  const [files, setFiles] = useState([]);
  const [mbScanned, setMbScanned] = useState(0);
  const [scanning, setScanning] = useState(false);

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

    const unlistenFile = listen("file-recovered", (event) => {
      setFiles((prev) => [event.payload, ...prev]);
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

  const handleSelectFolder = async () => {
    const selected = await open({
      directory: true,
      multiple: false,
      title: "Select Safe Output Folder (Different Drive)",
    });
    if (selected) {
      setOutputDir(selected);
    }
  };

  const handleStartScan = async () => {
    if (!selectedDrive) return alert("Please select a drive to scan.");
    if (!outputDir) return alert("Please select an output folder.");

    // Safety guard: prevent saving onto the same drive being scanned
    if (outputDir.toUpperCase().startsWith(selectedDrive.mount_point.toUpperCase())) {
      return alert("Safety Warning: Choose an output folder on a DIFFERENT drive so you don't overwrite deleted files!");
    }

    setFiles([]);
    setMbScanned(0);
    setScanning(true);

    try {
      await invoke("start_scan", {
        sourceDrive: selectedDrive.raw_device_path,
        outputDir,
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

  return (
    <div style={{ padding: "24px", fontFamily: "system-ui, sans-serif", maxWidth: "900px", margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h2>1. Select Drive to Recover From</h2>
        <button
          onClick={fetchDrives}
          disabled={scanning}
          style={{ display: "flex", alignItems: "center", gap: "6px", padding: "8px 12px", cursor: "pointer" }}
        >
          <RefreshCw size={16} /> Refresh Drives
        </button>
      </div>

      {/* Drive Cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: "16px", marginTop: "12px" }}>
        {drives.map((d) => {
          const isSelected = selectedDrive?.raw_device_path === d.raw_device_path;
          return (
            <div
              key={d.raw_device_path}
              onClick={() => !scanning && setSelectedDrive(d)}
              style={{
                border: isSelected ? "2px solid #2563eb" : "1px solid #cbd5e1",
                borderRadius: "8px",
                padding: "16px",
                cursor: scanning ? "not-allowed" : "pointer",
                backgroundColor: isSelected ? "#eff6ff" : "#ffffff",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: "bold", fontSize: "18px" }}>
                <HardDrive size={20} color={isSelected ? "#2563eb" : "#475569"} />
                <span>{d.mount_point}</span>
              </div>
              <p style={{ margin: "8px 0 4px", fontSize: "13px", color: "#475569" }}>
                Handle: <code>{d.raw_device_path}</code>
              </p>
              <p style={{ margin: "0", fontSize: "13px", color: "#64748b" }}>
                {d.file_system || "RAW"} • {d.available_gb} GB free / {d.total_gb} GB
              </p>
            </div>
          );
        })}
      </div>

      {/* Output Folder & Scan Controls */}
      <h2 style={{ marginTop: "28px" }}>2. Choose Safe Output Location & Scan</h2>
      <div style={{ display: "flex", gap: "12px", alignItems: "center", marginTop: "12px" }}>
        <button
          onClick={handleSelectFolder}
          disabled={scanning}
          style={{ display: "flex", alignItems: "center", gap: "6px", padding: "10px 14px", cursor: "pointer" }}
        >
          <FolderOpen size={16} /> Choose Output Folder
        </button>

        <input
          value={outputDir}
          readOnly
          placeholder="No folder selected..."
          style={{ flex: 1, padding: "10px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#f8fafc" }}
        />

        {!scanning ? (
          <button
            onClick={handleStartScan}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: "10px 20px",
              backgroundColor: "#2563eb",
              color: "#fff",
              border: "none",
              borderRadius: "6px",
              fontWeight: "bold",
              cursor: "pointer",
            }}
          >
            <Play size={16} /> Start Deep Scan
          </button>
        ) : (
          <button
            onClick={handleStopScan}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: "10px 20px",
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

      {/* Live Progress Bar */}
      <div style={{ marginTop: "20px", padding: "12px 16px", background: "#f1f5f9", borderRadius: "8px", display: "flex", justifyContent: "space-between" }}>
        <span>
          Status: <strong>{scanning ? "Scanning raw sectors..." : "Ready"}</strong>
        </span>
        <span>
          Data Scanned: <strong>{mbScanned} MB</strong>
        </span>
        <span>
          Recovered: <strong>{files.length} files</strong>
        </span>
      </div>

      {/* Results Table */}
      <table width="100%" cellPadding={10} style={{ borderCollapse: "collapse", marginTop: "20px", border: "1px solid #e2e8f0" }}>
        <thead>
          <tr style={{ backgroundColor: "#f8fafc", borderBottom: "2px solid #cbd5e1", textAlign: "left" }}>
            <th>#</th>
            <th>Filename</th>
            <th>Type</th>
            <th>Size</th>
            <th>Disk Offset</th>
          </tr>
        </thead>
        <tbody>
          {files.length === 0 ? (
            <tr>
              <td colSpan={5} style={{ textAlign: "center", color: "#94a3b8", padding: "24px" }}>
                No files carved yet. Select a drive and click Start Deep Scan.
              </td>
            </tr>
          ) : (
            files.map((f) => (
              <tr key={f.id} style={{ borderBottom: "1px solid #e2e8f0" }}>
                <td>{f.id}</td>
                <td style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: "500" }}>
                  <FileCheck size={16} color="#16a34a" /> {f.filename}
                </td>
                <td>{f.file_type}</td>
                <td>{(f.size_bytes / 1024).toFixed(1)} KB</td>
                <td><code>0x{f.offset.toString(16).toUpperCase()}</code></td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
