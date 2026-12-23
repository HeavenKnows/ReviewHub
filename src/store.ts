import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { Review, Snapshot, Task, check, now, uid } from './model'

function home() {
  if (process.env.REVIEWHUB_HOME) return path.resolve(process.env.REVIEWHUB_HOME)
  const user = os.homedir()
  if (process.platform === 'darwin') return path.join(user, 'Library/Application Support/ReviewHub')
  if (process.platform === 'win32')
    return path.join(process.env.LOCALAPPDATA || path.join(user, 'AppData/Local'), 'ReviewHub')
  return path.join(process.env.XDG_DATA_HOME || path.join(user, '.local/share'), 'reviewhub')
}
const migrations = [
  `
 CREATE TABLE meta(host TEXT PRIMARY KEY);
 CREATE TABLE blobs(hash TEXT PRIMARY KEY, content TEXT NOT NULL);
 CREATE TABLE snapshots(id TEXT PRIMARY KEY, data TEXT NOT NULL);
 CREATE TABLE reviews(id TEXT PRIMARY KEY, worktree TEXT NOT NULL, current TEXT REFERENCES snapshots(id), data TEXT NOT NULL);
 CREATE TABLE tasks(id TEXT PRIMARY KEY, review TEXT REFERENCES reviews(id) ON DELETE CASCADE, worktree TEXT NOT NULL,
 state TEXT NOT NULL, request TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(review,request));
 CREATE UNIQUE INDEX single_writer ON tasks(worktree) WHERE state IN ('running','interrupted');
 CREATE INDEX review_queue ON tasks(review,state);
`,
]
export class Store {
  db: DatabaseSync
  home = home()
  host: string
  constructor() {
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 })
    const file = path.join(this.home, 'state.db')
    this.db = new DatabaseSync(file)
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600)
    this.db.exec('PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL')
    this.host = this.tx(() => {
      const v = Number(this.db.prepare('PRAGMA user_version').get()!.user_version)
      check(v <= migrations.length, 'Upgrade ReviewHub')
      for (let i = v; i < migrations.length; i++) {
        this.db.exec(migrations[i])
        this.db.exec('PRAGMA user_version=' + (i + 1))
      }
      if (!v) this.db.prepare('INSERT INTO meta VALUES(?)').run(uid())
      return String(this.db.prepare('SELECT host FROM meta').get()!.host)
    })
  }
  tx<T>(fn: () => T): T {
    this.written.clear()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  private insertBlob?: ReturnType<DatabaseSync['prepare']>
  private written = new Set<string>()
  put = (h: string, text: string) => {
    if (this.written.has(h)) return
    this.insertBlob ??= this.db.prepare('INSERT OR IGNORE INTO blobs VALUES(?,?)')
    this.insertBlob.run(h, text)
    this.written.add(h)
  }
  blob = (h: string) => {
    const row = this.db.prepare('SELECT content FROM blobs WHERE hash=?').get(h)
    check(row, 'Content unavailable')
    return String(row.content)
  }
  saveSnapshot(s: Snapshot) {
    this.db.prepare('INSERT INTO snapshots VALUES(?,?)').run(s.id, JSON.stringify(s))
    return s.id
  }
  read<T>(table: 'reviews' | 'tasks' | 'snapshots', id: string): T {
    const row = this.db.prepare('SELECT data FROM ' + table + ' WHERE id=?').get(id)
    check(row, 'Unknown ' + table + ' ID')
    return JSON.parse(String(row.data))
  }
  snap(id: string) {
    const s = this.read<Snapshot>('snapshots', id)
    Object.setPrototypeOf(s.files, null)
    return s
  }
  // Snapshot IDs are immutable. Retain only the latest comparison pair, never live file data.
  // Callers that need to edit a snapshot must continue to use snap().
  private recent = new Map<string, Snapshot>()
  protected cachedSnapshot(id: string) {
    const hit = this.recent.get(id)
    if (hit) return hit
    const snapshot = this.snap(id)
    if (this.recent.size === 2) this.recent.delete(this.recent.keys().next().value!)
    this.recent.set(id, snapshot)
    return snapshot
  }
  review(id: string) {
    const r = this.read<Review>('reviews', id)
    Object.setPrototypeOf(r.reviewed, null)
    return r
  }
  save(r: Review) {
    r.updatedAt = now()
    this.db
      .prepare(
        'INSERT INTO reviews VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET current=excluded.current,data=excluded.data',
      )
      .run(r.id, r.worktreeId, r.current, JSON.stringify(r))
  }
  task(id: string) {
    return this.read<Task>('tasks', id)
  }
  tasks(review?: string): Task[] {
    return this.db
      .prepare('SELECT data FROM tasks ' + (review ? 'WHERE review=? ' : '') + 'ORDER BY rowid')
      .all(...(review ? [review] : []))
      .map((row) => JSON.parse(String(row.data)))
  }
  event(t: Task, type = t.state as string) {
    t.events.push({ at: now(), type })
    this.db
      .prepare(
        'INSERT INTO tasks VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,data=excluded.data',
      )
      .run(t.id, t.reviewId, t.payload.worktreeId, t.state, t.key, JSON.stringify(t))
  }
}
