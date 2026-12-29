"use client"
import React, { useState, useEffect, useRef, useCallback } from "react"

const API = "http://localhost:3001"

// ──────────────────────────────────────────────────────────────
// HELPERS
// ──────────────────────────────────────────────────────────────

function timeAgo(iso) {
  if (!iso) return "unknown"
  const ms = new Date(iso).getTime()
  if (isNaN(ms)) return "unknown"
  const diff = Date.now() - ms
  if (diff < 0) return "just now"
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return "just now"
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

function getProgress(tasks = []) {
  if (!tasks.length) return 0
  return Math.round(
    (tasks.filter(t => t.status === "completed" || t.status === "completed_with_errors" || t.status === "completed_with_env_issue").length / tasks.length) * 100
  )
}

function safeName(str) {
  return (str || "project")
    .replace(/[^a-z0-9]/gi, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .substring(0, 50)
    .toLowerCase()
}

function parseDeps(str) {
  if (!str || !str.trim()) return []
  return str
    .split(",")
    .map(s => parseInt(s.trim(), 10))
    .filter(n => !isNaN(n) && n > 0)
}

function parseFileRefs(str) {
  if (!str || !str.trim()) return []
  return str
    .split(",")
    .map(s => {
      const num = parseInt(s.trim(), 10)
      return isNaN(num) ? null : num
    })
    .filter(Boolean)
}

function parseTaskRefs(str) {
  if (!str || !str.trim()) return []
  return str
    .split(",")
    .map(s => parseInt(s.trim(), 10))
    .filter(n => !isNaN(n) && n > 0)
}

// Light filename validation: no path separators, no leading dot-only names
function sanitizeFilename(str) {
  if (!str) return ""
  return str.replace(/[\\/]/g, "").trim()
}

// ──────────────────────────────────────────────────────────────
// DESIGN TOKENS
// ──────────────────────────────────────────────────────────────

const T = {
  bg:          "#212121",
  sidebar:     "#171717",
  surface:     "#2f2f2f",
  elevated:    "#3d3d3d",
  border:      "#383838",
  borderMid:   "#4a4a4a",
  accent:      "#E8804A",
  accentHover: "#F09060",
  accentDim:   "#6B3520",
  gold:        "#C9924A",
  white:       "#ECECEC",
  muted:       "#8E8EA0",
  faint:       "#4A4A5A",
  green:       "#10A37F",
  greenDim:    "#0A2E22",
  blue:        "#6A9EC7",
  blueDim:     "#152535",
  amber:       "#C99240",
  red:         "#E05252",
  redDim:      "#2E1212",
  purple:      "#9A70E0",
  purpleDim:   "#221845",
  teal:        "#2AB7A9",
  tealDim:     "#0A2E2B",
  overlay:     "rgba(0,0,0,0.70)",
}

const font = "'Söhne', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif"
const mono = "'Söhne Mono', ui-monospace, SFMono-Regular, 'SF Mono', Consolas, 'Courier New', monospace"

// ──────────────────────────────────────────────────────────────
// STATUS DOT
// ──────────────────────────────────────────────────────────────

function Dot({ status, size = 7 }) {
  const colorMap = {
    running:                  T.green,
    completed:                T.blue,
    pending:                  T.faint,
    failed:                   T.red,
    completed_with_errors:    T.amber,
    completed_with_env_issue: T.amber,
  }
  const c = colorMap[status] || T.faint
  const shouldPulse = status === "running"
  return (
    <span style={{
      display: "inline-block",
      width: size,
      height: size,
      borderRadius: "50%",
      background: c,
      flexShrink: 0,
      animation: shouldPulse ? "pulse 2s ease-in-out infinite" : "none",
    }} />
  )
}

// ──────────────────────────────────────────────────────────────
// SIDEBAR PROJECT ITEM
// ──────────────────────────────────────────────────────────────

function SidebarItem({ project, selected, onClick }) {
  const [hovered, setHovered] = useState(false)
  const isRunning = project.status === "running"
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        width: "100%",
        textAlign: "left",
        background: selected ? T.surface : hovered ? "#232323" : "transparent",
        border: "none",
        borderRadius: 8,
        padding: "9px 12px",
        cursor: "pointer",
        display: "flex",
        alignItems: "flex-start",
        gap: 10,
        marginBottom: 2,
        transition: "background 0.12s",
      }}
    >
      <div style={{ marginTop: 5 }}>
        <Dot status={project.status} size={6} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <p style={{
          fontSize: 13,
          color: selected ? T.white : T.muted,
          fontFamily: font,
          margin: 0,
          lineHeight: 1.45,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}>
          {project.goal}
        </p>
        <p style={{
          fontSize: 10,
          color: T.faint,
          fontFamily: mono,
          margin: "3px 0 0",
        }}>
          {isRunning ? <span style={{ color: T.green }}>running…</span> : timeAgo(project.created_at)}
        </p>
      </div>
    </button>
  )
}

// ──────────────────────────────────────────────────────────────
// TASK ROW
// ──────────────────────────────────────────────────────────────

function TaskRow({ task, index }) {
  const [open, setOpen] = useState(false)
  const isConcat = task.fileAction === "concatenated" || task.type === "concatenate"
  const statusColorMap = {
    completed:                T.blue,
    running:                  T.green,
    pending:                  T.faint,
    failed:                   T.red,
    completed_with_errors:    T.amber,
    completed_with_env_issue: T.amber,
  }
  const sc = statusColorMap[task.status] || T.faint
  const statusLabel = {
    completed:                "done",
    running:                  "running",
    pending:                  "queued",
    failed:                   "failed",
    completed_with_errors:    "review",
    completed_with_env_issue: "env-issue",
  }

  return (
    <div style={{ borderBottom: `1px solid ${T.border}` }}>
      <div
        onClick={() => task.output && setOpen(!open)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "12px 0",
          cursor: task.output ? "pointer" : "default",
        }}
      >
        <span style={{
          fontSize: 10,
          color: T.faint,
          fontFamily: mono,
          minWidth: 22,
        }}>
          {String(index + 1).padStart(2, "0")}
        </span>
        {isConcat
          ? <span style={{ fontSize: 10, color: T.teal }}>🔗</span>
          : <Dot status={task.status} size={7} />
        }
        <span style={{
          flex: 1,
          fontSize: 13,
          color: task.status === "pending" ? T.faint : T.white,
          fontFamily: font,
          lineHeight: 1.4,
        }}>
          {task.title}
          {isConcat && (
            <span style={{
              marginLeft: 6,
              fontSize: 9,
              color: T.teal,
              fontFamily: mono,
              background: T.tealDim,
              padding: "1px 6px",
              borderRadius: 4,
            }}>
              concat
            </span>
          )}
        </span>
        <span style={{
          fontSize: 9,
          color: sc,
          textTransform: "uppercase",
          letterSpacing: "0.1em",
          fontFamily: mono,
          minWidth: 50,
          textAlign: "right",
        }}>
          {statusLabel[task.status] || task.status}
        </span>
        {task.output && <span style={{ color: T.faint, fontSize: 11 }}>{open ? "▲" : "▼"}</span>}
      </div>
      {open && task.output && (
        <div style={{
          padding: "10px 0 14px 34px",
          fontSize: 11,
          color: T.muted,
          lineHeight: 1.8,
          fontFamily: mono,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          maxHeight: 400,
          overflowY: "auto",
        }}>
          {task.output}
        </div>
      )}
    </div>
  )
}

// ──────────────────────────────────────────────────────────────
// LOG FEED
// ──────────────────────────────────────────────────────────────

function LogFeed({ logs = [] }) {
  const colors = {
    project_started:   T.purple,
    task_started:      T.amber,
    worker_started:    T.amber,
    task_completed:    T.green,
    worker_finished:   T.green,
    project_completed: T.green,
    project_failed:    T.red,
    system_warning:    T.amber,
    git_error:         T.red,
  }
  if (!logs.length) {
    return (
      <p style={{
        textAlign: "center",
        padding: "40px 0",
        color: T.faint,
        fontFamily: font,
        fontStyle: "italic",
        fontSize: 13,
      }}>
        No activity yet
      </p>
    )
  }
  return (
    <div>
      {[...logs].reverse().map((log, i) => (
        <div key={i} style={{
          display: "flex",
          gap: 14,
          padding: "8px 0",
          alignItems: "flex-start",
          borderBottom: `1px solid ${T.border}`,
        }}>
          <span style={{
            fontSize: 10,
            color: T.faint,
            fontFamily: mono,
            marginTop: 2,
            minWidth: 52,
          }}>
            {timeAgo(log.timestamp)}
          </span>
          <span style={{
            width: 5,
            height: 5,
            borderRadius: "50%",
            marginTop: 6,
            flexShrink: 0,
            background: colors[log.event] || T.faint,
          }} />
          <span style={{
            fontSize: 12,
            color: T.muted,
            lineHeight: 1.7,
            fontFamily: font,
          }}>
            {log.detail}
          </span>
        </div>
      ))}
    </div>
  )
}

// ──────────────────────────────────────────────────────────────
// FILES TAB
// ──────────────────────────────────────────────────────────────

function FilesTab({ projectId }) {
  const [files, setFiles] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    fetch(`${API}/api/projects/${projectId}/files`)
      .then(r => { if (!r.ok) throw new Error(); return r.json() })
      .then(data => { if (!cancelled) setFiles(Array.isArray(data) ? data : []) })
      .catch(() => { if (!cancelled) setFiles([]) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [projectId])

  const extColor = (ext) => {
    const map = {
      py: T.blue,
      js: T.amber,
      ts: "#6A9EC7",
      html: "#D4895A",
      css: "#9A70E0",
      json: T.green,
      md: T.muted,
      csv: T.gold,
      sql: T.blue,
      sh: T.green,
      txt: T.faint,
    }
    return map[ext] || T.faint
  }

  if (loading) {
    return (
      <p style={{
        textAlign: "center",
        padding: "40px 0",
        color: T.faint,
        fontFamily: font,
        fontSize: 13,
      }}>
        Loading files…
      </p>
    )
  }

  if (!files.length) {
    return (
      <p style={{
        textAlign: "center",
        padding: "40px 0",
        color: T.faint,
        fontStyle: "italic",
        fontFamily: font,
        fontSize: 13,
      }}>
        Files appear when tasks complete
      </p>
    )
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {files.map((f) => {
        const ext = (f.name.split(".").pop() || "").toLowerCase()
        return (
          <div key={f.name} style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "10px 14px",
            background: T.surface,
            borderRadius: 8,
            border: `1px solid ${T.border}`,
          }}>
            <span style={{
              fontSize: 9,
              fontFamily: mono,
              padding: "2px 7px",
              borderRadius: 4,
              background: extColor(ext) + "22",
              color: extColor(ext),
              textTransform: "uppercase",
            }}>
              {ext || "file"}
            </span>
            {f.source && (
              <span style={{
                fontSize: 8,
                fontFamily: mono,
                padding: "1px 5px",
                borderRadius: 3,
                background: f.source === "output" ? T.blueDim : T.greenDim,
                color: f.source === "output" ? T.blue : T.green,
              }}>
                {f.source}
              </span>
            )}
            <span style={{
              flex: 1,
              fontSize: 12,
              color: T.muted,
              fontFamily: mono,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}>
              {f.name}
            </span>
            <a href={`${API}${f.url}`} download style={{
              fontSize: 11,
              color: T.white,
              textDecoration: "none",
              padding: "5px 14px",
              background: T.accentDim,
              border: `1px solid ${T.accent}`,
              borderRadius: 6,
              fontFamily: mono,
            }}>
              ↓ save
            </a>
          </div>
        )
      })}
    </div>
  )
}

// ──────────────────────────────────────────────────────────────
// PROJECT DETAIL VIEW
// ──────────────────────────────────────────────────────────────

function ProjectDetail({ proj }) {
  const [activeTab, setActiveTab] = useState("tasks")
  const progress = getProgress(proj.tasks)
  const statusColorMap = { running: T.green, completed: T.blue, failed: T.red }
  const sc = statusColorMap[proj.status] || T.faint
  const tabs = ["tasks", "logs", "report", "files"]
  const completedCount = (proj.tasks || []).filter(t => t.status === "completed" || t.status === "completed_with_errors" || t.status === "completed_with_env_issue").length
  const totalCount = (proj.tasks || []).length

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div style={{
        padding: "28px 32px 20px",
        borderBottom: `1px solid ${T.border}`,
      }}>
        <div style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          marginBottom: 10,
        }}>
          <Dot status={proj.status} size={7} />
          <span style={{
            fontSize: 9,
            color: sc,
            textTransform: "uppercase",
            letterSpacing: "0.14em",
            fontFamily: mono,
          }}>
            {proj.status}
          </span>
          <span style={{
            marginLeft: 6,
            fontSize: 9,
            color: T.faint,
            fontFamily: mono,
            background: T.elevated,
            padding: "2px 8px",
            borderRadius: 4,
          }}>
            {proj.id?.slice(0, 8)}…
          </span>
          <span style={{
            marginLeft: "auto",
            fontSize: 10,
            color: T.faint,
            fontFamily: mono,
          }}>
            {timeAgo(proj.created_at)}
          </span>
        </div>
        <p style={{
          fontSize: 16,
          color: T.white,
          fontFamily: font,
          lineHeight: 1.55,
          margin: "0 0 14px",
          fontWeight: 400,
        }}>
          {proj.goal}
        </p>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{
            flex: 1,
            height: 2,
            background: T.border,
            borderRadius: 2,
            overflow: "hidden",
          }}>
            <div style={{
              width: `${progress}%`,
              height: "100%",
              background: proj.status === "completed" ? T.blue : T.accent,
              borderRadius: 2,
              transition: "width 0.5s ease",
            }} />
          </div>
          <span style={{
            fontSize: 10,
            color: T.muted,
            fontFamily: mono,
            whiteSpace: "nowrap",
          }}>
            {completedCount}/{totalCount} · {progress}%
          </span>
        </div>
      </div>

      <div style={{
        display: "flex",
        gap: 0,
        padding: "0 32px",
        borderBottom: `1px solid ${T.border}`,
        background: T.sidebar,
      }}>
        {tabs.map((t) => (
          <button
            key={t}
            onClick={() => setActiveTab(t)}
            style={{
              background: "none",
              border: "none",
              padding: "11px 16px",
              cursor: "pointer",
              color: activeTab === t ? T.white : T.faint,
              borderBottom: `2px solid ${activeTab === t ? T.accent : "transparent"}`,
              fontSize: 11,
              fontFamily: mono,
              textTransform: "uppercase",
              letterSpacing: "0.1em",
              transition: "color 0.15s",
            }}
          >
            {t}
          </button>
        ))}
      </div>

      <div style={{
        flex: 1,
        overflowY: "auto",
        padding: "20px 32px",
      }}>
        {activeTab === "tasks" && (
          <>
            {!totalCount && (
              <p style={{
                textAlign: "center",
                padding: "40px 0",
                color: T.faint,
                fontFamily: font,
                fontStyle: "italic",
                fontSize: 13,
              }}>
                Tasks will appear as they execute…
              </p>
            )}
            {(proj.tasks || []).map((t, i) => (
              <TaskRow key={t.id || i} task={t} index={i} />
            ))}
          </>
        )}
        {activeTab === "logs" && <LogFeed logs={proj.logs || []} />}
        {activeTab === "report" && (proj.final_report ? (
          <div style={{
            background: T.surface,
            border: `1px solid ${T.border}`,
            borderLeft: `3px solid ${T.accent}`,
            borderRadius: 8,
            padding: "20px 24px",
          }}>
            <p style={{
              fontSize: 9,
              color: T.muted,
              textTransform: "uppercase",
              letterSpacing: "0.14em",
              fontFamily: mono,
              marginBottom: 16,
            }}>
              Final report
            </p>
            <pre style={{
              fontSize: 13,
              color: T.muted,
              lineHeight: 1.8,
              whiteSpace: "pre-wrap",
              fontFamily: font,
              margin: 0,
              maxHeight: 600,
              overflowY: "auto",
            }}>
              {proj.final_report}
            </pre>
          </div>
        ) : (
          <p style={{
            textAlign: "center",
            padding: "40px 0",
            color: T.faint,
            fontFamily: font,
            fontStyle: "italic",
            fontSize: 13,
          }}>
            Report generates when all tasks complete
          </p>
        ))}
        {activeTab === "files" && <FilesTab projectId={proj.id} />}
      </div>
    </div>
  )
}

// ──────────────────────────────────────────────────────────────
// EMPTY STATE
// ──────────────────────────────────────────────────────────────

function EmptyState({ onFocus }) {
  return (
    <div style={{
      flex: 1,
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      gap: 12,
      padding: 40,
    }}>
      <div style={{
        width: 52,
        height: 52,
        background: T.accentDim,
        border: `1px solid ${T.accent}30`,
        borderRadius: 14,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: 24,
        marginBottom: 8,
      }}>
        ◈
      </div>
      <h2 style={{
        fontSize: 22,
        color: T.white,
        fontFamily: font,
        margin: 0,
        fontWeight: 500,
      }}>
        manageOS
      </h2>
      <p style={{
        fontSize: 14,
        color: T.muted,
        fontFamily: font,
        textAlign: "center",
        maxWidth: 400,
        lineHeight: 1.65,
        margin: 0,
      }}>
        Define your goal, list tasks, link dependencies, attach sources.
      </p>
    </div>
  )
}

// ──────────────────────────────────────────────────────────────
// FILE PATHS MODAL
// ──────────────────────────────────────────────────────────────

function FilePathsModal({ filePaths, setFilePaths, onClose }) {
  const bottomRef = useRef(null)

  function addPath() {
    setFilePaths(prev => [...prev, ""])
    setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: "smooth" }), 60)
  }

  function updatePath(index, value) {
    setFilePaths(prev => prev.map((p, i) => (i === index ? value : p)))
  }

  function removePath(index) {
    setFilePaths(prev => prev.filter((_, i) => i !== index))
  }

  function movePath(index, dir) {
    setFilePaths(prev => {
      const arr = [...prev]
      const target = index + dir
      if (target < 0 || target >= arr.length) return arr
      ;[arr[index], arr[target]] = [arr[target], arr[index]]
      return arr
    })
  }

  function handleKeyDown(e) {
    if (e.key === "Enter") {
      e.preventDefault()
      addPath()
    }
  }

  const validCount = filePaths.filter(p => p.trim()).length

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: T.overlay,
        backdropFilter: "blur(8px)",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div style={{
        background: T.surface,
        border: `1px solid ${T.border}`,
        borderRadius: 14,
        width: "92%",
        maxWidth: 700,
        maxHeight: "85vh",
        display: "flex",
        flexDirection: "column",
        boxShadow: "0 24px 80px rgba(0,0,0,0.6)",
      }}>
        <div style={{
          padding: "20px 24px 16px",
          borderBottom: `1px solid ${T.border}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}>
          <div>
            <h3 style={{
              margin: 0,
              fontSize: 15,
              color: T.white,
              fontFamily: font,
              fontWeight: 500,
            }}>
              Source File Paths
            </h3>
            <p style={{
              margin: "4px 0 0",
              fontSize: 11,
              color: T.muted,
              fontFamily: mono,
            }}>
              Add files to read/overwrite · Reference by serial # in tasks
            </p>
          </div>
          <CloseButton onClick={onClose} />
        </div>

        <div style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          padding: "10px 24px 6px",
          borderBottom: `1px solid ${T.border}`,
        }}>
          <span style={{
            fontSize: 9,
            fontFamily: mono,
            color: T.faint,
            minWidth: 32,
            textAlign: "center",
            textTransform: "uppercase",
            letterSpacing: "0.1em",
          }}>
            #
          </span>
          <span style={{
            flex: 1,
            fontSize: 9,
            fontFamily: mono,
            color: T.faint,
            textTransform: "uppercase",
            letterSpacing: "0.1em",
          }}>
            File / folder path
          </span>
          <span style={{ width: 76 }} />
        </div>

        <div style={{
          flex: 1,
          overflowY: "auto",
          padding: "12px 24px",
        }}>
          {filePaths.length === 0 && (
            <p style={{
              textAlign: "center",
              padding: "30px 0",
              color: T.faint,
              fontFamily: font,
              fontStyle: "italic",
              fontSize: 13,
            }}>
              No file paths yet. Click "+ Add Path" below or press Enter.
            </p>
          )}
          {filePaths.map((fp, i) => (
            <div key={i} style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              marginBottom: 8,
              background: T.elevated,
              borderRadius: 8,
              padding: "8px 12px",
              border: `1px solid ${T.border}`,
            }}>
              <span style={{
                fontSize: 13,
                fontFamily: mono,
                color: T.purple,
                minWidth: 32,
                textAlign: "center",
                fontWeight: 600,
              }}>
                {i + 1}
              </span>
              <input
                value={fp}
                onChange={(e) => updatePath(i, e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={`./path/to/file_${i + 1}.ext`}
                autoFocus={i === filePaths.length - 1}
                style={{
                  flex: 1,
                  background: "transparent",
                  border: "none",
                  outline: "none",
                  color: T.white,
                  fontSize: 13,
                  fontFamily: mono,
                  padding: "6px 0",
                }}
              />
              <button
                onClick={() => movePath(i, -1)}
                disabled={i === 0}
                style={{
                  background: "none",
                  border: "none",
                  color: i === 0 ? T.border : T.faint,
                  fontSize: 14,
                  cursor: i === 0 ? "default" : "pointer",
                  padding: "2px 3px",
                }}
              >
                ↑
              </button>
              <button
                onClick={() => movePath(i, 1)}
                disabled={i === filePaths.length - 1}
                style={{
                  background: "none",
                  border: "none",
                  color: i === filePaths.length - 1 ? T.border : T.faint,
                  fontSize: 14,
                  cursor: i === filePaths.length - 1 ? "default" : "pointer",
                  padding: "2px 3px",
                }}
              >
                ↓
              </button>
              <RemoveButton onClick={() => removePath(i)} />
            </div>
          ))}
          <div ref={bottomRef} />
        </div>

        <div style={{ padding: "0 24px 10px" }}>
          <div style={{
            background: T.bg,
            border: `1px solid ${T.border}`,
            borderRadius: 8,
            padding: "10px 14px",
          }}>
            <p style={{
              fontSize: 10,
              color: T.muted,
              fontFamily: mono,
              lineHeight: 1.7,
              margin: 0,
            }}>
              <span style={{ color: T.purple, fontWeight: 600 }}>Serial #</span> — use in task "File refs" column to link a task to this file.
            </p>
            <p style={{
              fontSize: 10,
              color: T.faint,
              fontFamily: mono,
              lineHeight: 1.7,
              margin: "4px 0 0",
            }}>
              • Task with file ref <span style={{ color: T.purple }}>1</span> reads/overwrites file #1
              <br />
              • Task with file refs <span style={{ color: T.purple }}>1,3</span> reads/overwrites files #1 and #3
              <br />
              • Empty file refs → task gets all source files as read-only context
            </p>
          </div>
        </div>

        <div style={{
          padding: "12px 24px 16px",
          borderTop: `1px solid ${T.border}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}>
          <AddPathButton onClick={addPath} />
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
          }}>
            <span style={{
              fontSize: 11,
              color: T.muted,
              fontFamily: mono,
            }}>
              {validCount} path{validCount !== 1 ? "s" : ""}
            </span>
            <DoneButton onClick={onClose} />
          </div>
        </div>
      </div>
    </div>
  )
}

function AddPathButton({ onClick }) {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        background: hovered ? T.purple + "15" : "none",
        border: `1px dashed ${hovered ? T.purple : T.borderMid}`,
        borderRadius: 8,
        padding: "7px 18px",
        color: T.purple,
        fontSize: 12,
        fontFamily: mono,
        cursor: "pointer",
        transition: "all 0.15s",
      }}
    >
      + Add Path
    </button>
  )
}

// ──────────────────────────────────────────────────────────────
// CONCAT ROW
// ──────────────────────────────────────────────────────────────

function ConcatRow({ task, index, totalTasks, onUpdate, onRemove, onMoveUp, onMoveDown }) {
  const taskRefNums = parseTaskRefs(task.taskRefs || "")
  const hasInvalidRef = taskRefNums.some(r => r < 1 || r > totalTasks || r === index + 1)
  const refError = hasInvalidRef ? "Invalid ref" : taskRefNums.length === 0 ? "Need refs" : null

  return (
    <div style={{
      display: "flex",
      alignItems: "center",
      gap: 10,
      marginBottom: 8,
      background: T.tealDim,
      borderRadius: 8,
      padding: "8px 12px",
      border: `1px solid ${refError ? T.red + "50" : T.teal + "40"}`,
      transition: "border-color 0.15s",
    }}>
      <span style={{
        fontSize: 12,
        fontFamily: mono,
        color: T.teal,
        minWidth: 28,
        textAlign: "center",
        fontWeight: 600,
      }}>
        {index + 1}
      </span>
      <span style={{ fontSize: 13, color: T.teal, flexShrink: 0 }}>🔗</span>

      <div style={{
        display: "flex",
        flexDirection: "column",
        gap: 2,
        flex: 1,
      }}>
        <span style={{
          fontSize: 8,
          color: T.teal,
          fontFamily: mono,
          textTransform: "uppercase",
          letterSpacing: "0.1em",
        }}>
          Task refs (comma-sep)
        </span>
        <div style={{ position: "relative" }}>
          <input
            value={task.taskRefs || ""}
            onChange={(e) => onUpdate({ ...task, taskRefs: e.target.value.replace(/[^0-9,\s]/g, "") })}
            placeholder="e.g. 1,2"
            style={{
              width: "100%",
              background: T.surface,
              border: `1px solid ${refError ? T.red + "50" : T.teal + "30"}`,
              borderRadius: 6,
              padding: "5px 8px",
              color: refError ? T.amber : T.teal,
              fontSize: 12,
              fontFamily: mono,
              outline: "none",
            }}
          />
          {refError && (
            <span style={{
              position: "absolute",
              top: -8,
              right: -4,
              fontSize: 7,
              color: T.red,
              fontFamily: mono,
              background: T.tealDim,
              padding: "1px 4px",
              borderRadius: 3,
              whiteSpace: "nowrap",
              border: `1px solid ${T.red}30`,
            }}>
              {refError}
            </span>
          )}
        </div>
      </div>

      <div style={{
        display: "flex",
        flexDirection: "column",
        gap: 2,
        flex: 1,
      }}>
        <span style={{
          fontSize: 8,
          color: T.teal,
          fontFamily: mono,
          textTransform: "uppercase",
          letterSpacing: "0.1em",
        }}>
          Output filename
        </span>
        <input
          value={task.outputName || ""}
          onChange={(e) => onUpdate({ ...task, outputName: e.target.value })}
          placeholder="e.g. combined"
          style={{
            width: "100%",
            background: T.surface,
            border: `1px solid ${T.teal + "30"}`,
            borderRadius: 6,
            padding: "5px 8px",
            color: T.white,
            fontSize: 12,
            fontFamily: mono,
            outline: "none",
          }}
        />
      </div>

      <div style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 3,
        flexShrink: 0,
      }}>
        <span style={{
          fontSize: 7,
          color: T.teal,
          fontFamily: mono,
          textTransform: "uppercase",
          letterSpacing: "0.08em",
          whiteSpace: "nowrap",
        }}>
          Run after
        </span>
        <RunToggle on={!!task.runAfter} onToggle={() => onUpdate({ ...task, runAfter: !task.runAfter })} />
      </div>

      <button
        onClick={onMoveUp}
        disabled={index === 0}
        style={{
          background: "none",
          border: "none",
          color: index === 0 ? T.border : T.faint,
          fontSize: 14,
          cursor: index === 0 ? "default" : "pointer",
          padding: "2px 3px",
        }}
      >
        ↑
      </button>

      <button
        onClick={onMoveDown}
        disabled={index === totalTasks - 1}
        style={{
          background: "none",
          border: "none",
          color: index === totalTasks - 1 ? T.border : T.faint,
          fontSize: 14,
          cursor: index === totalTasks - 1 ? "default" : "pointer",
          padding: "2px 3px",
        }}
      >
        ↓
      </button>
      <RemoveButton onClick={onRemove} />
    </div>
  )
}

function RunToggle({ on, onToggle }) {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      onClick={onToggle}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={on ? "Will run concatenated file" : "Just concatenate (no run)"}
      style={{
        width: 38,
        height: 20,
        borderRadius: 10,
        border: "none",
        cursor: "pointer",
        background: on ? T.teal : T.elevated,
        position: "relative",
        transition: "background 0.18s",
        outline: hovered ? `2px solid ${T.teal}40` : "none",
        flexShrink: 0,
      }}
    >
      <span style={{
        position: "absolute",
        top: 2,
        left: on ? 20 : 2,
        width: 16,
        height: 16,
        borderRadius: "50%",
        background: on ? "#fff" : T.muted,
        transition: "left 0.18s, background 0.18s",
        display: "block",
      }} />
    </button>
  )
}

// ──────────────────────────────────────────────────────────────
// TASK EDITOR MODAL
// ──────────────────────────────────────────────────────────────

function TaskEditorModal({ tasks, setTasks, filePathCount, onClose }) {
  const bottomRef = useRef(null)
  const totalTasks = tasks.length

  function addTask() {
    setTasks((prev) => [...prev, { type: "task", title: "", deps: "", fileRefs: "", filename: "" }])
    setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: "smooth" }), 60)
  }

  function addConcat() {
    setTasks((prev) => [...prev, { type: "concatenate", taskRefs: "", outputName: "", runAfter: false }])
    setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: "smooth" }), 60)
  }

  function updateTask(index, updated) {
    setTasks((prev) => prev.map((t, i) => (i === index ? updated : t)))
  }

  function updateTitle(index, value) {
    setTasks((prev) => prev.map((t, i) => (i === index ? { ...t, title: value } : t)))
  }

  function updateDeps(index, value) {
    const cleaned = value.replace(/[^0-9,\s]/g, "")
    setTasks((prev) => prev.map((t, i) => (i === index ? { ...t, deps: cleaned } : t)))
  }

  function updateFileRefs(index, value) {
    const cleaned = value.replace(/[^0-9,\s]/g, "")
    setTasks((prev) => prev.map((t, i) => (i === index ? { ...t, fileRefs: cleaned } : t)))
  }

  function updateFilename(index, value) {
    // Strip path separators on input — task output is one filename only
    const cleaned = value.replace(/[\\/]/g, "")
    setTasks((prev) => prev.map((t, i) => (i === index ? { ...t, filename: cleaned } : t)))
  }

  function removeTask(index) {
    setTasks((prev) => prev.filter((_, i) => i !== index))
  }

  function moveTask(index, dir) {
    setTasks((prev) => {
      const arr = [...prev]
      const target = index + dir
      if (target < 0 || target >= arr.length) return arr
      ;[arr[index], arr[target]] = [arr[target], arr[index]]
      return arr
    })
  }

  function handleTaskKeyDown(e) {
    if (e.key === "Enter") {
      e.preventDefault()
      addTask()
    }
  }

  const regularTasks = tasks.filter(t => t.type !== "concatenate")
  const validCount = regularTasks.filter((t) => t.title?.trim()).length
  const linkedCount = regularTasks.filter((t) => (t.deps || "").trim()).length
  const fileRefCount = regularTasks.filter((t) => (t.fileRefs || "").trim()).length
  const filenameCount = regularTasks.filter((t) => (t.filename || "").trim()).length
  const concatCount = tasks.filter(t => t.type === "concatenate").length

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: T.overlay,
        backdropFilter: "blur(8px)",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div style={{
        background: T.surface,
        border: `1px solid ${T.border}`,
        borderRadius: 14,
        width: "95%",
        maxWidth: 1040,
        maxHeight: "88vh",
        display: "flex",
        flexDirection: "column",
        boxShadow: "0 24px 80px rgba(0,0,0,0.6)",
      }}>
        <div style={{
          padding: "20px 24px 16px",
          borderBottom: `1px solid ${T.border}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}>
          <div>
            <h3 style={{
              margin: 0,
              fontSize: 15,
              color: T.white,
              fontFamily: font,
              fontWeight: 500,
            }}>
              Task Plan
            </h3>
            <p style={{
              margin: "4px 0 0",
              fontSize: 11,
              color: T.muted,
              fontFamily: mono,
            }}>
              Tasks in order · Link deps · File refs by serial # · Set output filename ·{" "}
              <span style={{ color: T.teal }}>🔗 Concat tasks merge output files</span>
            </p>
          </div>
          <CloseButton onClick={onClose} />
        </div>

        {/* Column header row */}
        <div style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          padding: "10px 24px 6px",
          borderBottom: `1px solid ${T.border}`,
        }}>
          <span style={{
            fontSize: 9,
            fontFamily: mono,
            color: T.faint,
            minWidth: 28,
            textAlign: "center",
            textTransform: "uppercase",
            letterSpacing: "0.1em",
          }}>
            #
          </span>
          <span style={{
            flex: 1,
            fontSize: 9,
            fontFamily: mono,
            color: T.faint,
            textTransform: "uppercase",
            letterSpacing: "0.1em",
          }}>
            Task / concat description
          </span>
          <span style={{
            width: 90,
            fontSize: 9,
            fontFamily: mono,
            color: T.gold,
            textTransform: "uppercase",
            letterSpacing: "0.1em",
            textAlign: "center",
          }}>
            Task deps
          </span>
          <span style={{
            width: 90,
            fontSize: 9,
            fontFamily: mono,
            color: T.purple,
            textTransform: "uppercase",
            letterSpacing: "0.1em",
            textAlign: "center",
          }}>
            File refs
          </span>
          <span style={{
            width: 130,
            fontSize: 9,
            fontFamily: mono,
            color: T.green,
            textTransform: "uppercase",
            letterSpacing: "0.1em",
            textAlign: "center",
          }}>
            Output filename
          </span>
          <span style={{ width: 76 }} />
        </div>

        <div style={{
          flex: 1,
          overflowY: "auto",
          padding: "12px 24px",
        }}>
          {tasks.length === 0 && (
            <p style={{
              textAlign: "center",
              padding: "30px 0",
              color: T.faint,
              fontFamily: font,
              fontStyle: "italic",
              fontSize: 13,
            }}>
              No tasks yet. Click "+ Add Task" or "🔗 Concat Files" below.
            </p>
          )}

          {tasks.map((task, i) => {
            if (task.type === "concatenate") {
              return (
                <ConcatRow
                  key={i}
                  task={task}
                  index={i}
                  totalTasks={totalTasks}
                  onUpdate={(updated) => updateTask(i, updated)}
                  onRemove={() => removeTask(i)}
                  onMoveUp={() => moveTask(i, -1)}
                  onMoveDown={() => moveTask(i, 1)}
                />
              )
            }

            // Regular task row
            const depNums = parseDeps(task.deps || "")
            const hasSelfRef = depNums.includes(i + 1)
            const hasFutureRef = depNums.some((d) => d > i + 1)
            const hasInvalidDep = depNums.some((d) => d > totalTasks || d === i + 1 || d < 1)
            const depError = hasSelfRef ? "Self ref" : hasFutureRef ? "Future ref" : hasInvalidDep ? "Invalid #" : null
            const fileRefNums = parseFileRefs(task.fileRefs || "")
            const hasInvalidFileRef = fileRefNums.some(f => f > filePathCount || f < 1)
            const fileRefError = hasInvalidFileRef && filePathCount > 0
              ? "Invalid file #"
              : fileRefNums.length > 0 && filePathCount === 0
                ? "No files added"
                : null

            const fname = (task.filename || "").trim()
            const filenameError = fname && /[\\/]/.test(fname) ? "No slashes" : null

            return (
              <div key={i} style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                marginBottom: 8,
                background: T.elevated,
                borderRadius: 8,
                padding: "8px 12px",
                border: `1px solid ${(depError || fileRefError || filenameError) ? T.red + "50" : T.border}`,
                transition: "border-color 0.15s",
              }}>
                <span style={{
                  fontSize: 12,
                  fontFamily: mono,
                  color: T.accent,
                  minWidth: 28,
                  textAlign: "center",
                  fontWeight: 600,
                }}>
                  {i + 1}
                </span>
                <input
                  value={task.title || ""}
                  onChange={(e) => updateTitle(i, e.target.value)}
                  onKeyDown={handleTaskKeyDown}
                  placeholder={`Task ${i + 1}: e.g. "Refactor auth module"`}
                  autoFocus={i === tasks.length - 1 && task.type !== "concatenate"}
                  style={{
                    flex: 1,
                    background: "transparent",
                    border: "none",
                    outline: "none",
                    color: T.white,
                    fontSize: 13,
                    fontFamily: font,
                    padding: "6px 0",
                  }}
                />

                {/* Task deps */}
                <div style={{ position: "relative", width: 90 }}>
                  <input
                    value={task.deps || ""}
                    onChange={(e) => updateDeps(i, e.target.value)}
                    placeholder={i > 0 ? `${i}` : "—"}
                    style={{
                      width: "100%",
                      background: T.surface,
                      border: `1px solid ${depError ? T.red + "50" : (task.deps || "").trim() ? T.gold + "40" : T.border}`,
                      borderRadius: 6,
                      padding: "5px 8px",
                      color: (task.deps || "").trim() ? T.gold : T.faint,
                      fontSize: 11,
                      fontFamily: mono,
                      outline: "none",
                      textAlign: "center",
                    }}
                  />
                  {depError && (
                    <span style={{
                      position: "absolute",
                      top: -8,
                      right: -6,
                      fontSize: 7,
                      color: T.red,
                      fontFamily: mono,
                      background: T.elevated,
                      padding: "1px 4px",
                      borderRadius: 3,
                      whiteSpace: "nowrap",
                      border: `1px solid ${T.red}30`,
                    }}>
                      {depError}
                    </span>
                  )}
                </div>

                {/* File refs */}
                <div style={{ position: "relative", width: 90 }}>
                  <input
                    value={task.fileRefs || ""}
                    onChange={(e) => updateFileRefs(i, e.target.value)}
                    placeholder=" "
                    style={{
                      width: "100%",
                      background: T.surface,
                      border: `1px solid ${fileRefError ? T.red + "50" : (task.fileRefs || "").trim() ? T.purple + "40" : T.border}`,
                      borderRadius: 6,
                      padding: "5px 8px",
                      color: (task.fileRefs || "").trim() ? T.purple : T.faint,
                      fontSize: 11,
                      fontFamily: mono,
                      outline: "none",
                      textAlign: "center",
                    }}
                  />
                  {fileRefError && (
                    <span style={{
                      position: "absolute",
                      top: -8,
                      right: -6,
                      fontSize: 7,
                      color: T.red,
                      fontFamily: mono,
                      background: T.elevated,
                      padding: "1px 4px",
                      borderRadius: 3,
                      whiteSpace: "nowrap",
                      border: `1px solid ${T.red}30`,
                    }}>
                      {fileRefError}
                    </span>
                  )}
                </div>

                {/* Filename */}
                <div style={{ position: "relative", width: 130 }}>
                  <input
                    value={task.filename || ""}
                    onChange={(e) => updateFilename(i, e.target.value)}
                    placeholder="auto"
                    style={{
                      width: "100%",
                      background: T.surface,
                      border: `1px solid ${filenameError ? T.red + "50" : fname ? T.green + "40" : T.border}`,
                      borderRadius: 6,
                      padding: "5px 8px",
                      color: fname ? T.green : T.faint,
                      fontSize: 11,
                      fontFamily: mono,
                      outline: "none",
                      textAlign: "center",
                    }}
                  />
                  {filenameError && (
                    <span style={{
                      position: "absolute",
                      top: -8,
                      right: -6,
                      fontSize: 7,
                      color: T.red,
                      fontFamily: mono,
                      background: T.elevated,
                      padding: "1px 4px",
                      borderRadius: 3,
                      whiteSpace: "nowrap",
                      border: `1px solid ${T.red}30`,
                    }}>
                      {filenameError}
                    </span>
                  )}
                </div>

                <button
                  onClick={() => moveTask(i, -1)}
                  disabled={i === 0}
                  style={{
                    background: "none",
                    border: "none",
                    color: i === 0 ? T.border : T.faint,
                    fontSize: 14,
                    cursor: i === 0 ? "default" : "pointer",
                    padding: "2px 3px",
                  }}
                >
                  ↑
                </button>
                <button
                  onClick={() => moveTask(i, 1)}
                  disabled={i === tasks.length - 1}
                  style={{
                    background: "none",
                    border: "none",
                    color: i === tasks.length - 1 ? T.border : T.faint,
                    fontSize: 14,
                    cursor: i === tasks.length - 1 ? "default" : "pointer",
                    padding: "2px 3px",
                  }}
                >
                  ↓
                </button>
                <RemoveButton onClick={() => removeTask(i)} />
              </div>
            )
          })}
          <div ref={bottomRef} />
        </div>

        <div style={{ padding: "0 24px 10px" }}>
          <div style={{
            background: T.bg,
            border: `1px solid ${T.border}`,
            borderRadius: 8,
            padding: "10px 14px",
          }}>
            <p style={{
              fontSize: 10,
              color: T.muted,
              fontFamily: mono,
              lineHeight: 1.7,
              margin: 0,
            }}>
              <span style={{ color: T.gold, fontWeight: 600 }}>Task deps</span> — earlier task's output this task needs.&nbsp;&nbsp;
              <span style={{ color: T.purple, fontWeight: 600 }}>File refs</span> — source file serial # to read/overwrite.&nbsp;&nbsp;
              <span style={{ color: T.green, fontWeight: 600 }}>Output filename</span> — name for this task's output file (e.g. <span style={{ color: T.green }}>main.py</span>).&nbsp;&nbsp;
              <span style={{ color: T.teal, fontWeight: 600 }}>🔗 Concat</span> — merges output files of listed task serials.
            </p>
            <p style={{
              fontSize: 10,
              color: T.faint,
              fontFamily: mono,
              lineHeight: 1.7,
              margin: "4px 0 0",
            }}>
              • Filename is optional — leave blank for auto-naming. Cannot contain <span style={{ color: T.red }}>/</span> or <span style={{ color: T.red }}>\</span>.
              <br />
              • Concat row: <span style={{ color: T.teal }}>Task refs</span> = serial #s to merge · <span style={{ color: T.teal }}>Run after</span> = execute merged file.
            </p>
          </div>
        </div>

        <div style={{
          padding: "12px 24px 16px",
          borderTop: `1px solid ${T.border}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}>
          <div style={{ display: "flex", gap: 10 }}>
            <AddTaskButton onClick={addTask} />
            <AddConcatButton onClick={addConcat} />
          </div>
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
          }}>
            <span style={{
              fontSize: 11,
              color: T.muted,
              fontFamily: mono,
            }}>
              {validCount} task{validCount !== 1 ? "s" : ""}
              {linkedCount > 0 && <span style={{ color: T.gold, marginLeft: 6 }}>· {linkedCount} linked</span>}
              {fileRefCount > 0 && <span style={{ color: T.purple, marginLeft: 6 }}>· {fileRefCount} files</span>}
              {filenameCount > 0 && <span style={{ color: T.green, marginLeft: 6 }}>· {filenameCount} named</span>}
              {concatCount > 0 && <span style={{ color: T.teal, marginLeft: 6 }}>· {concatCount} concat</span>}
            </span>
            <DoneButton onClick={onClose} />
          </div>
        </div>
      </div>
    </div>
  )
}

// ──────────────────────────────────────────────────────────────
// SHARED SMALL COMPONENTS
// ──────────────────────────────────────────────────────────────

function CloseButton({ onClick }) {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        background: hovered ? T.elevated : "none",
        border: "none",
        color: hovered ? T.white : T.faint,
        fontSize: 18,
        cursor: "pointer",
        width: 30,
        height: 30,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 6,
        transition: "all 0.15s",
      }}
    >
      ×
    </button>
  )
}

function RemoveButton({ onClick }) {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        background: "none",
        border: "none",
        color: hovered ? T.red : T.faint,
        fontSize: 16,
        cursor: "pointer",
        padding: "2px 5px",
        transition: "color 0.15s",
      }}
    >
      ×
    </button>
  )
}

function AddTaskButton({ onClick }) {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        background: hovered ? T.accent + "15" : "none",
        border: `1px dashed ${hovered ? T.accent : T.borderMid}`,
        borderRadius: 8,
        padding: "7px 18px",
        color: T.accent,
        fontSize: 12,
        fontFamily: mono,
        cursor: "pointer",
        transition: "all 0.15s",
      }}
    >
      + Add Task
    </button>
  )
}

function AddConcatButton({ onClick }) {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        background: hovered ? T.teal + "15" : "none",
        border: `1px dashed ${hovered ? T.teal : T.borderMid}`,
        borderRadius: 8,
        padding: "7px 18px",
        color: T.teal,
        fontSize: 12,
        fontFamily: mono,
        cursor: "pointer",
        transition: "all 0.15s",
        display: "flex",
        alignItems: "center",
        gap: 5,
      }}
    >
      🔗 Concat Files
    </button>
  )
}

function DoneButton({ onClick, label = "Done" }) {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        background: hovered ? T.accentHover : T.accent,
        border: "none",
        borderRadius: 8,
        padding: "7px 22px",
        color: "#fff",
        fontSize: 13,
        fontFamily: font,
        fontWeight: 500,
        cursor: "pointer",
        transition: "background 0.15s",
      }}
    >
      {label}
    </button>
  )
}

// ──────────────────────────────────────────────────────────────
// DEPLOY BAR BUTTONS
// ──────────────────────────────────────────────────────────────

function MiniButton({ onClick, label }) {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        background: "none",
        border: `1px solid ${hovered ? T.borderMid : T.border}`,
        borderRadius: 6,
        padding: "3px 10px",
        fontSize: 10,
        color: hovered ? T.muted : T.faint,
        cursor: "pointer",
        fontFamily: mono,
        transition: "all 0.15s",
      }}
    >
      {label}
    </button>
  )
}

function TasksButton({ taskCount, linkedCount, fileRefCount, filenameCount, concatCount, onClick }) {
  const [hovered, setHovered] = useState(false)
  const hasItems = taskCount > 0 || concatCount > 0
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        background: hasItems ? T.accent + "18" : "none",
        border: `1px solid ${hasItems || hovered ? T.accent : T.border}`,
        borderRadius: 6,
        padding: "3px 12px",
        fontSize: 10,
        color: hasItems || hovered ? T.accent : T.faint,
        cursor: "pointer",
        fontFamily: mono,
        display: "flex",
        alignItems: "center",
        gap: 5,
        transition: "all 0.15s",
      }}
    >
      ☰ Tasks
      {taskCount > 0 && (
        <span style={{
          background: T.accent,
          color: "#fff",
          borderRadius: 10,
          padding: "1px 6px",
          fontSize: 9,
          fontWeight: 600,
          marginLeft: 2,
        }}>
          {taskCount}
        </span>
      )}
      {concatCount > 0 && (
        <span style={{
          background: T.teal + "25",
          color: T.teal,
          borderRadius: 10,
          padding: "1px 5px",
          fontSize: 8,
          fontWeight: 600,
        }}>
          🔗{concatCount}
        </span>
      )}
      {linkedCount > 0 && (
        <span style={{
          background: T.gold + "25",
          color: T.gold,
          borderRadius: 10,
          padding: "1px 5px",
          fontSize: 8,
          fontWeight: 600,
        }}>
          ⇒{linkedCount}
        </span>
      )}
      {fileRefCount > 0 && (
        <span style={{
          background: T.purple + "25",
          color: T.purple,
          borderRadius: 10,
          padding: "1px 5px",
          fontSize: 8,
          fontWeight: 600,
        }}>
          📎{fileRefCount}
        </span>
      )}
      {filenameCount > 0 && (
        <span style={{
          background: T.green + "25",
          color: T.green,
          borderRadius: 10,
          padding: "1px 5px",
          fontSize: 8,
          fontWeight: 600,
        }}>
          ✎{filenameCount}
        </span>
      )}
    </button>
  )
}

function FilePathsButton({ filePathCount, onClick }) {
  const [hovered, setHovered] = useState(false)
  const hasItems = filePathCount > 0
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        background: hasItems ? T.purple + "18" : "none",
        border: `1px solid ${hasItems || hovered ? T.purple : T.border}`,
        borderRadius: 6,
        padding: "3px 12px",
        fontSize: 10,
        color: hasItems || hovered ? T.purple : T.faint,
        cursor: "pointer",
        fontFamily: mono,
        display: "flex",
        alignItems: "center",
        gap: 5,
        transition: "all 0.15s",
      }}
    >
      📎 Files
      {filePathCount > 0 && (
        <span style={{
          background: T.purple,
          color: "#fff",
          borderRadius: 10,
          padding: "1px 6px",
          fontSize: 9,
          fontWeight: 600,
          marginLeft: 2,
        }}>
          {filePathCount}
        </span>
      )}
    </button>
  )
}

function SubmitButton({ disabled, onClick }) {
  const [hovered, setHovered] = useState(false)
  const [pressed, setPressed] = useState(false)
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => {
        setHovered(false)
        setPressed(false)
      }}
      onMouseDown={() => setPressed(true)}
      onMouseUp={() => setPressed(false)}
      style={{
        background: disabled ? T.elevated : hovered ? T.accentHover : T.accent,
        border: "none",
        borderRadius: 10,
        width: 40,
        height: 40,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: disabled ? "not-allowed" : "pointer",
        flexShrink: 0,
        transition: "background 0.15s, transform 0.1s",
        transform: pressed && !disabled ? "scale(0.93)" : "scale(1)",
        fontSize: 16,
        color: disabled ? T.faint : "#fff",
      }}
    >
      ↑
    </button>
  )
}

// ──────────────────────────────────────────────────────────────
// DEPLOY BAR
// ──────────────────────────────────────────────────────────────

function DeployBar({ onDeploy, inputRef }) {
  const [goal, setGoal] = useState("")
  const [expanded, setExpanded] = useState(false)
  const [outputPath, setOutputPath] = useState("")
  const [tasks, setTasks] = useState([])
  const [filePaths, setFilePaths] = useState([])
  const [showTaskModal, setShowTaskModal] = useState(false)
  const [showFileModal, setShowFileModal] = useState(false)
  const internalRef = useRef(null)
  const textareaRef = inputRef || internalRef

  function focus() {
    setExpanded(true)
    setTimeout(() => textareaRef.current?.focus(), 50)
  }

  function submit() {
    if (!goal.trim()) return

    // Build the task payload — regular tasks and concat tasks mixed
    const cleanTasks = tasks
      .map((t) => {
        if (t.type === "concatenate") {
          const taskRefs = parseTaskRefs(t.taskRefs || "")
          if (!taskRefs.length) return null
          const outputName = (t.outputName || "concatenated").trim() || "concatenated"
          return {
            type:       "concatenate",
            title:      `Concat [${taskRefs.join(",")}] → ${outputName}`,
            taskRefs,
            outputName,
            runAfter:   !!t.runAfter,
            deps:       [],
            fileRefs:   [],
          }
        }
        // Regular task
        if (!t.title?.trim()) return null
        const fname = sanitizeFilename(t.filename || "")
        return {
          title:    t.title.trim(),
          deps:     parseDeps(t.deps || ""),
          fileRefs: parseFileRefs(t.fileRefs || ""),
          filename: fname || null,
        }
      })
      .filter(Boolean)

    const hasRegular = cleanTasks.some(t => t.type !== "concatenate")
    if (!hasRegular) {
      setShowTaskModal(true)
      return
    }

    const cleanFilePaths = filePaths.filter(p => p.trim())
    onDeploy(goal.trim(), cleanTasks, outputPath.trim(), cleanFilePaths)
    setGoal("")
    setOutputPath("")
    setTasks([])
    setFilePaths([])
    setExpanded(false)
  }

  function handleKey(e) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
    if (e.key === "Escape") setExpanded(false)
  }

  const inputBase = {
    background: T.elevated,
    border: `1px solid ${T.border}`,
    borderRadius: 8,
    padding: "8px 12px",
    color: T.white,
    fontSize: 13,
    fontFamily: font,
    outline: "none",
    width: "100%",
  }

  const regularTasks = tasks.filter(t => t.type !== "concatenate")
  const taskCount = regularTasks.filter((t) => t.title?.trim()).length
  const linkedCount = regularTasks.filter((t) => (t.deps || "").trim()).length
  const fileRefCount = regularTasks.filter((t) => (t.fileRefs || "").trim()).length
  const filenameCount = regularTasks.filter((t) => (t.filename || "").trim()).length
  const concatCount = tasks.filter(t => t.type === "concatenate").length
  const filePathCount = filePaths.filter(p => p.trim()).length

  return (
    <>
      {showTaskModal && (
        <TaskEditorModal
          tasks={tasks}
          setTasks={setTasks}
          filePathCount={filePathCount}
          onClose={() => setShowTaskModal(false)}
        />
      )}
      {showFileModal && (
        <FilePathsModal
          filePaths={filePaths}
          setFilePaths={setFilePaths}
          onClose={() => setShowFileModal(false)}
        />
      )}

      <div style={{
        borderTop: `1px solid ${T.border}`,
        background: T.bg,
        padding: "12px 24px 18px",
      }}>
        {expanded && (
          <div style={{
            marginBottom: 12,
            maxWidth: 900,
            margin: "0 auto 12px",
          }}>
            <div>
              <p style={{
                fontSize: 9,
                color: T.faint,
                fontFamily: mono,
                textTransform: "uppercase",
                letterSpacing: "0.12em",
                marginBottom: 5,
              }}>
                Output destination
              </p>
              <input
                value={outputPath}
                onChange={(e) => setOutputPath(e.target.value)}
                placeholder={`outputs/${safeName(goal) || "new_project"}`}
                style={inputBase}
              />
            </div>
          </div>
        )}

        <div style={{
          maxWidth: 900,
          margin: "0 auto",
          display: "flex",
          gap: 10,
          alignItems: "flex-end",
        }}>
          <div style={{
            flex: 1,
            background: T.surface,
            border: `1px solid ${expanded ? T.borderMid : T.border}`,
            borderRadius: 14,
            padding: "10px 14px",
            transition: "border-color 0.2s, box-shadow 0.2s",
            boxShadow: expanded ? `0 0 0 2px ${T.accent}20` : "none",
          }}>
            <textarea
              ref={textareaRef}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              onKeyDown={handleKey}
              onFocus={() => setExpanded(true)}
              placeholder="What is the company goal?"
              rows={expanded ? 3 : 1}
              style={{
                width: "100%",
                background: "transparent",
                border: "none",
                outline: "none",
                color: T.white,
                fontSize: 14,
                fontFamily: font,
                resize: "none",
                lineHeight: 1.55,
              }}
            />
            <div style={{
              display: "flex",
              gap: 6,
              marginTop: 8,
              flexWrap: "wrap",
            }}>
              {!expanded && (
                <MiniButton onClick={focus} label="+ output" />
              )}
              <TasksButton
                taskCount={taskCount}
                linkedCount={linkedCount}
                fileRefCount={fileRefCount}
                filenameCount={filenameCount}
                concatCount={concatCount}
                onClick={() => setShowTaskModal(true)}
              />
              <FilePathsButton filePathCount={filePathCount} onClick={() => setShowFileModal(true)} />
            </div>
          </div>
          <SubmitButton disabled={!goal.trim()} onClick={submit} />
        </div>

        {expanded && (
          <p style={{
            fontSize: 10,
            color: T.faint,
            fontFamily: mono,
            marginTop: 8,
            textAlign: "center",
          }}>
            Enter to launch · Shift+Enter for new line · Esc to collapse ·{" "}
            {taskCount === 0 && concatCount === 0
              ? <span style={{ color: T.amber }}>⚠ Add tasks first</span>
              : <span>
                  {taskCount} task{taskCount !== 1 ? "s" : ""} ready
                  {concatCount > 0 && <span style={{ color: T.teal }}> · {concatCount} concat</span>}
                  {linkedCount > 0 && <span style={{ color: T.gold }}> · {linkedCount} deps</span>}
                  {filenameCount > 0 && <span style={{ color: T.green }}> · {filenameCount} named</span>}
                  {filePathCount > 0 && <span style={{ color: T.purple }}> · {filePathCount} files</span>}
                </span>
            }
          </p>
        )}
      </div>
    </>
  )
}

// ──────────────────────────────────────────────────────────────
// MAIN APP
// ──────────────────────────────────────────────────────────────

export default function App() {
  const [projects, setProjects] = useState([])
  const [selected, setSelected] = useState(null)
  const inputFocusRef = useRef(null)

  const loadAll = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/projects`)
      const list = await res.json()
      const full = await Promise.all(
        (Array.isArray(list) ? list : []).map((p) =>
          fetch(`${API}/api/projects/${p.id}`)
            .then((r) => r.json())
            .catch(() => null)
        )
      )
      const valid = full.filter((p) => p && p.id)
      setProjects(valid)
      setSelected((prev) => {
        if (prev && valid.find((p) => p.id === prev)) return prev
        return valid.length ? valid[0].id : null
      })
    } catch {}
  }, [])

  useEffect(() => {
    let timeoutId
    let cancelled = false

    async function poll() {
      await loadAll()
      if (!cancelled) {
        timeoutId = setTimeout(poll, 5000)
      }
    }

    poll()
    return () => {
      cancelled = true
      clearTimeout(timeoutId)
    }
  }, [loadAll])

  async function handleDeploy(goal, tasks, outputPath, filePaths) {
    try {
      const res = await fetch(`${API}/api/manager/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal,
          tasks,
          outputPath,
          inputPaths: filePaths,
        }),
      })
      const data = await res.json()
      if (data.error) {
        alert(data.error)
        return
      }
      const newProj = {
        id: data.projectId,
        goal,
        status: "running",
        created_at: new Date().toISOString(),
        tasks: [],
        logs: [],
      }
      setProjects((prev) => [newProj, ...prev])
      setSelected(data.projectId)
    } catch (e) {
      console.error(e)
      alert("Failed to deploy: " + (e?.message || "unknown error"))
    }
  }

  const proj = projects.find((p) => p.id === selected)
  const running = projects.filter((p) => p.status === "running").length

  return (
    <div style={{
      background: T.bg,
      minHeight: "100vh",
      color: T.white,
      fontFamily: font,
      display: "flex",
    }}>
      <style>{`
        @keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: 0.3 } }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        ::-webkit-scrollbar { width: 4px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: ${T.border}; border-radius: 2px; }
        textarea::placeholder, input::placeholder { color: ${T.faint}; }
        textarea { scrollbar-width: none; }
      `}</style>

      <aside style={{
        width: 260,
        flexShrink: 0,
        background: T.sidebar,
        borderRight: `1px solid ${T.border}`,
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        position: "sticky",
        top: 0,
      }}>
        <div style={{
          padding: "16px 14px 12px",
          borderBottom: `1px solid ${T.border}`,
        }}>
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            marginBottom: 12,
          }}>
            <div style={{
              width: 28,
              height: 28,
              background: T.accent,
              borderRadius: 7,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontFamily: mono,
              fontSize: 13,
              color: "#fff",
              flexShrink: 0,
            }}>
              M
            </div>
            <span style={{
              fontSize: 14,
              fontWeight: 500,
              color: T.white,
              letterSpacing: "0.02em",
            }}>
              manageOS
            </span>
          </div>
          <button
            onClick={() => {
              setSelected(null)
              setTimeout(() => inputFocusRef.current?.focus(), 100)
            }}
            style={{
              width: "100%",
              background: T.surface,
              border: `1px solid ${T.border}`,
              borderRadius: 8,
              padding: "8px 14px",
              color: T.muted,
              cursor: "pointer",
              fontFamily: font,
              fontSize: 13,
              display: "flex",
              alignItems: "center",
              gap: 8,
              transition: "all 0.15s",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = T.elevated
              e.currentTarget.style.color = T.white
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = T.surface
              e.currentTarget.style.color = T.muted
            }}
          >
            <span style={{
              fontSize: 15,
              lineHeight: 1,
              color: T.accent,
            }}>
              +
            </span>{" "}
            New Project
          </button>
        </div>

        <div style={{
          display: "flex",
          padding: "10px 16px",
          gap: 20,
          borderBottom: `1px solid ${T.border}`,
        }}>
          <div>
            <p style={{
              fontSize: 8,
              color: T.faint,
              textTransform: "uppercase",
              letterSpacing: "0.12em",
              fontFamily: mono,
            }}>
              running
            </p>
            <p style={{
              fontSize: 15,
              fontWeight: 500,
              color: T.green,
              fontFamily: mono,
            }}>
              {running}
            </p>
          </div>
          <div>
            <p style={{
              fontSize: 8,
              color: T.faint,
              textTransform: "uppercase",
              letterSpacing: "0.12em",
              fontFamily: mono,
            }}>
              total
            </p>
            <p style={{
              fontSize: 15,
              fontWeight: 500,
              color: T.muted,
              fontFamily: mono,
            }}>
              {projects.length}
            </p>
          </div>
        </div>

        <div style={{
          flex: 1,
          overflowY: "auto",
          padding: "8px 8px",
        }}>
          {!projects.length && (
            <p style={{
              fontSize: 12,
              color: T.faint,
              textAlign: "center",
              paddingTop: 40,
              fontFamily: font,
              fontStyle: "italic",
              lineHeight: 1.7,
            }}>
              No projects yet.
              <br />
              Click New Project to start.
            </p>
          )}
          {projects.map((p) => (
            <SidebarItem
              key={p.id}
              project={p}
              selected={selected === p.id}
              onClick={() => setSelected(p.id)}
            />
          ))}
        </div>
      </aside>

      <main style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        overflow: "hidden",
      }}>
        {proj ? (
          <>
            <div style={{ flex: 1, overflowY: "auto" }}>
              <ProjectDetail key={proj.id} proj={proj} />
            </div>
            <DeployBar onDeploy={handleDeploy} inputRef={inputFocusRef} />
          </>
        ) : (
          <>
            <div style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              overflow: "auto",
            }}>
              <EmptyState onFocus={() => inputFocusRef.current?.focus()} />
            </div>
            <DeployBar onDeploy={handleDeploy} inputRef={inputFocusRef} />
          </>
        )}
      </main>
    </div>
  )}