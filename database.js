const Database = require("better-sqlite3");
const db = new Database("platform.db");

// Enable WAL mode for better concurrency and reliability
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = OFF");

// Initialize Tables
db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id           TEXT PRIMARY KEY,
    goal         TEXT,
    status       TEXT DEFAULT 'running',
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    completed_at DATETIME,
    final_report TEXT
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id           TEXT PRIMARY KEY,
    project_id   TEXT,
    task_number  INTEGER,
    title        TEXT,
    status       TEXT DEFAULT 'pending',
    input        TEXT,
    output       TEXT,
    quality      TEXT,
    started_at   DATETIME,
    completed_at DATETIME
  );

  CREATE TABLE IF NOT EXISTS logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT,
    task_id    TEXT,
    event      TEXT,
    detail     TEXT,
    timestamp  DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// --- HELPER ---
function projectExists(id) {
  const row = db.prepare(`SELECT id FROM projects WHERE id = ?`).get(id);
  return !!row;
}

// --- EXPORTED FUNCTIONS ---
// NOTE: better-sqlite3 is fully synchronous — do NOT use async here.
// Wrapping in async would return Promises and break callers that expect values.

function createProject(id, goal) {
  const stmt = db.prepare(`INSERT OR REPLACE INTO projects (id, goal, status) VALUES (?, ?, 'running')`);
  stmt.run(id, goal);
  console.log(`📦 DB: Project initialized: ${id}`);
  return true;
}

function createTask(id, projectId, taskNumber, title) {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO tasks (id, project_id, task_number, title, status, started_at)
    VALUES (?, ?, ?, ?, 'pending', CURRENT_TIMESTAMP)
  `);
  stmt.run(id, projectId, taskNumber, title);
}

function updateTask(id, status, input, output, quality) {
  const stmt = db.prepare(`
    UPDATE tasks
    SET status = ?, input = ?, output = ?, quality = ?, completed_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  stmt.run(status, input, output, quality ?? null, id);
}

function logEvent(projectId, taskId, event, detail) {
  if (!projectExists(projectId)) {
    console.warn(`⚠️ logEvent: Project ${projectId} not found. Creating placeholder...`);
    db.prepare(`INSERT OR IGNORE INTO projects (id, goal) VALUES (?, 'Unknown Goal')`).run(projectId);
  }

  const stmt = db.prepare(`
    INSERT INTO logs (project_id, task_id, event, detail)
    VALUES (?, ?, ?, ?)
  `);
  stmt.run(projectId, taskId || null, event, detail);
}

function completeProject(id, report) {
  const stmt = db.prepare(`
    UPDATE projects
    SET status = 'completed', final_report = ?, completed_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  stmt.run(report, id);
}

function failProject(id) {
  const stmt = db.prepare(`UPDATE projects SET status = 'failed' WHERE id = ?`);
  stmt.run(id);
}

function getProject(id) {
  const project = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id);
  if (!project) return null;
  const tasks = db.prepare(`SELECT * FROM tasks WHERE project_id = ? ORDER BY task_number`).all(id);
  const logs  = db.prepare(`SELECT * FROM logs  WHERE project_id = ? ORDER BY timestamp`).all(id);
  return { ...project, tasks, logs };
}

function getAllProjects() {
  return db.prepare(`SELECT * FROM projects ORDER BY created_at DESC`).all();
}

module.exports = {
  createProject,
  createTask,
  updateTask,
  logEvent,
  completeProject,
  failProject,
  getProject,
  getAllProjects,
};