require("dotenv").config()
const express = require("express")
const cors    = require("cors")
const fs      = require("fs")
const path    = require("path")
const { runManager } = require("./manager")
const db      = require("./database")
const { v4: uuid } = require("uuid")

const app = express()
app.use(cors())
app.use(express.json())

// ─────────────────────────────────────────
// SSE
// ─────────────────────────────────────────

const projectStreams = new Map()

function broadcast(projectId, event, data) {
  const streams = projectStreams.get(projectId) || []
  const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  streams.forEach(res => { try { res.write(message) } catch (_) {} })
}

app.get("/api/projects/:id/stream", (req, res) => {
  const { id } = req.params
  res.setHeader("Content-Type",  "text/event-stream")
  res.setHeader("Cache-Control", "no-cache")
  res.setHeader("Connection",    "keep-alive")
  res.flushHeaders()

  if (!projectStreams.has(id)) projectStreams.set(id, [])
  projectStreams.get(id).push(res)

  const project = db.getProject(id)
  if (project) res.write(`event: snapshot\ndata: ${JSON.stringify(project)}\n\n`)

  req.on("close", () => {
    const streams = projectStreams.get(id) || []
    projectStreams.set(id, streams.filter(s => s !== res))
  })
})

// ─────────────────────────────────────────
// PATH REGISTRY
// ─────────────────────────────────────────

const projectPaths = new Map()

function getOutputFolder(projectId) {
  const paths = projectPaths.get(projectId)
  if (paths?.outputPath) return path.resolve(paths.outputPath)
  const project = db.getProject(projectId)
  const slug = project?.goal
    ? project.goal.replace(/[^a-z0-9]/gi, "_").replace(/_+/g, "_").substring(0, 50)
    : projectId
  return path.join(__dirname, "outputs", slug)
}

// Returns exact paths as-is (files stay as files, dirs stay as dirs)
function getSourcePaths(projectId) {
  const paths = projectPaths.get(projectId)
  if (!paths?.inputPaths || !paths.inputPaths.length) return []
  return paths.inputPaths.map(p => {
    const abs = path.resolve(p)
    try { fs.statSync(abs); return abs } catch { return null }
  }).filter(Boolean)
}

// ─────────────────────────────────────────
// fileRefs VALIDATION
// ─────────────────────────────────────────

// All source files are read-only — only serial number matters
function sanitizeFileRef(entry) {
  if (entry == null) return null

  if (typeof entry === "number" && Number.isFinite(entry) && entry > 0) {
    return Math.floor(entry)
  }

  if (typeof entry === "string") {
    const m = entry.trim().match(/^(\d+)/i)
    if (m) {
      const serial = parseInt(m[1], 10)
      if (serial > 0) return serial
    }
    return null
  }

  if (typeof entry === "object") {
    const serial = typeof entry.serial === "number" ? entry.serial : parseInt(entry.serial, 10)
    if (Number.isFinite(serial) && serial > 0) return Math.floor(serial)
  }

  return null
}

// ─────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────

app.post("/api/manager/run", async (req, res) => {
  const { goal, tasks = [], companyContext = {}, outputPath } = req.body

  if (!goal) return res.status(400).json({ error: "Goal is required" })
  if (!tasks.length) return res.status(400).json({ error: "At least one task is required" })

  const cleanTasks = tasks
    .map(t => {
      // ─ Concatenation task ─
      if (t && t.type === "concatenate") {
        const taskRefs = Array.isArray(t.taskRefs)
          ? t.taskRefs.filter(r => typeof r === "number" && r > 0 && Number.isFinite(r))
          : []
        if (!taskRefs.length) return null
        return {
          type:       "concatenate",
          title:      (t.title || `Concatenate [${taskRefs.join(",")}] → ${(t.outputName || "merged").trim()}`).trim(),
          taskRefs,
          outputName: (t.outputName || "concatenated").trim(),
          runAfter:   !!t.runAfter,
          deps:       [],
          fileRefs:   [],
          filename:   (t.filename || "").trim() || null, 
        }
      }

      // ─ Regular task ─
      if (typeof t === "string") return { title: t.trim(), deps: [], fileRefs: [] }
      return {
        title:    (t.title || "").trim(),
        deps:     Array.isArray(t.deps)
                    ? t.deps.filter(d => typeof d === "number" && d > 0)
                    : [],
        fileRefs: Array.isArray(t.fileRefs)
                    ? t.fileRefs.map(sanitizeFileRef).filter(Boolean)
                    : [],
        filename: (t.filename || "").trim() || null,
      }
    })
    .filter(t => t && t.title && t.title.length > 0)

  const hasRegular = cleanTasks.some(t => t.type !== "concatenate")
  if (!cleanTasks.length) return res.status(400).json({ error: "Tasks cannot all be empty" })
  if (!hasRegular) return res.status(400).json({ error: "At least one regular (non-concat) task is required" })

  const inputPaths = req.body.inputPaths || []
  const inputPath  = req.body.inputPath || companyContext.inputPath || null
  if (inputPath && !inputPaths.includes(inputPath)) {
    inputPaths.unshift(inputPath)
  }

  const projectId = uuid()

  projectPaths.set(projectId, {
    inputPaths: inputPaths.map(p => path.resolve(p)),
    outputPath: outputPath ? path.resolve(outputPath) : null,
  })

  db.createProject(projectId, goal)
  res.json({
    projectId,
    message:     "Project started",
    totalTasks:  cleanTasks.length,
    concatTasks: cleanTasks.filter(t => t.type === "concatenate").length,
  })

  runManager({
    goal,
    tasks:          cleanTasks,
    companyContext,
    existingId:     projectId,
    outputPath:     outputPath || null,
    inputPaths,
    inputPath:      inputPath || null,
    emit: (event, data) => broadcast(projectId, event, data),
  }).catch(err => {
    broadcast(projectId, "error", { message: err.message })
    console.error("Manager failed:", err.message)
  })
})

// ─────────────────────────────────────────
// PROJECT ROUTES
// ─────────────────────────────────────────

app.get("/api/projects", (req, res) => {
  try { res.json(db.getAllProjects()) } catch { res.json([]) }
})

app.get("/api/projects/:id", (req, res) => {
  const project = db.getProject(req.params.id)
  if (!project) return res.status(404).json({ error: "Not found" })
  res.json(project)
})

app.get("/api/projects/:id/files", (req, res) => {
  const { id } = req.params
  const outputFolder = getOutputFolder(id)
  const sourcePaths  = getSourcePaths(id)

  const collect = (fileOrFolder, tag) => {
    if (!fileOrFolder || !fs.existsSync(fileOrFolder)) return []
    try {
      const stat = fs.statSync(fileOrFolder)
      if (stat.isFile()) {
        const name = path.basename(fileOrFolder)
        return [{ name, source: tag, url: `/api/projects/${id}/files/${encodeURIComponent(name)}` }]
      }
      return fs.readdirSync(fileOrFolder, { withFileTypes: true })
        .filter(d => d.isFile())
        .map(d => ({ name: d.name, source: tag, url: `/api/projects/${id}/files/${encodeURIComponent(d.name)}` }))
    } catch { return [] }
  }

  const outputFiles    = collect(outputFolder, "output")
  const allSourceFiles = []

  for (const sp of sourcePaths) {
    if (path.resolve(sp).startsWith(path.resolve(outputFolder))) continue
    const files = collect(sp, "source").filter(
      f => !outputFiles.find(o => o.name === f.name) &&
           !allSourceFiles.find(a => a.name === f.name)
    )
    allSourceFiles.push(...files)
  }

  res.json([...outputFiles, ...allSourceFiles])
})

app.get("/api/projects/:id/files/:filename", (req, res) => {
  const { id, filename } = req.params
  const decoded      = decodeURIComponent(filename)
  const outputFolder = getOutputFolder(id)
  const sourcePaths  = getSourcePaths(id)

  const outFile = path.join(outputFolder, decoded)
  if (outFile.startsWith(path.resolve(outputFolder)) && fs.existsSync(outFile)) {
    return res.download(outFile)
  }

  for (const sp of sourcePaths) {
    const abs = path.resolve(sp)
    try {
      const stat = fs.statSync(abs)
      if (stat.isFile()) {
        if (path.basename(abs) === decoded) return res.download(abs)
      } else {
        const candidate = path.join(abs, decoded)
        if (candidate.startsWith(abs) && fs.existsSync(candidate)) {
          return res.download(candidate)
        }
      }
    } catch { continue }
  }

  res.status(404).json({ error: "File not found" })
})

const PORT = process.env.PORT || 3001
app.listen(PORT, () => {
  console.log(`✅ Backend on http://localhost:${PORT}`)
})