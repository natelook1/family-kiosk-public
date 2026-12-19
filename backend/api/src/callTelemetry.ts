// Call telemetry: a durable per-call trace that survives container restarts.
// Two sources write call_events:
//   - LiveKit webhooks (server's view: joins, leaves, tracks published)
//   - the kiosk tablet (its own view: connection type, packet loss, bitrate, quality, errors)
// The admin UI reads it back per patient.
import type { Hono } from 'hono'
import type Database from 'better-sqlite3'

type DB = Database.Database

const RETAIN_MS = 30 * 24 * 3600e3
const MAX_EVENTS_PER_POST = 50

export function initCallTelemetry(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS call_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      room_name   TEXT    NOT NULL,
      at          INTEGER NOT NULL,
      source      TEXT    NOT NULL,           -- 'livekit' | 'kiosk'
      kind        TEXT    NOT NULL,           -- e.g. participant_joined, stats, quality, reconnecting, error, degrade
      participant TEXT,
      data        TEXT                        -- JSON
    );
    CREATE INDEX IF NOT EXISTS idx_call_events_room ON call_events(room_name, at);
    CREATE INDEX IF NOT EXISTS idx_call_events_at   ON call_events(at);
  `)
  const prune = () => db.prepare(`DELETE FROM call_events WHERE at < ?`).run(Date.now() - RETAIN_MS)
  prune()
  setInterval(prune, 6 * 3600e3).unref()
}

export function recordCallEvent(db: DB, room: string, source: string, kind: string, participant: string | null, data?: unknown, at = Date.now()) {
  db.prepare(`INSERT INTO call_events (room_name, at, source, kind, participant, data) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(room, at, source, kind, participant, data === undefined ? null : JSON.stringify(data))
}

// The patient id is embedded in the room name: call-<patientId>-<contactId>-<ts>
const ROOM_RE = /^call-[0-9a-f-]{36}-/

export function registerCallTelemetryRoutes(app: Hono, db: DB) {
  // Tablet → server. Kiosk key (enforced by the /webhook/* middleware).
  app.post('/webhook/tablet/call-telemetry', async (c) => {
    const b = await c.req.json().catch(() => null) as { roomName?: string; events?: { at?: number; kind?: string; data?: unknown }[] } | null
    if (!b?.roomName || !ROOM_RE.test(b.roomName) || !Array.isArray(b.events)) return c.json({ error: 'bad body' }, 400)
    const now = Date.now()
    const ins = db.transaction(() => {
      for (const e of b.events!.slice(0, MAX_EVENTS_PER_POST)) {
        if (!e?.kind || typeof e.kind !== 'string') continue
        const at = Number(e.at) > now - 24 * 3600e3 && Number(e.at) <= now + 60e3 ? Number(e.at) : now
        const data = e.data === undefined ? null : JSON.stringify(e.data).slice(0, 4000)
        db.prepare(`INSERT INTO call_events (room_name, at, source, kind, participant, data) VALUES (?, ?, 'kiosk', ?, 'patient', ?)`)
          .run(b.roomName, at, e.kind.slice(0, 40), data)
      }
    })
    ins()
    return c.json({ ok: true })
  })

  // Admin: recent calls for a patient with their event trace.
  app.get('/webhook/admin/patients/:patientId/calls', (c) => {
    const id = c.req.param('patientId')
    const limit = Math.min(20, Math.max(1, Number(c.req.query('limit') || 10)))
    const rooms = db.prepare(`
      SELECT room_name, MIN(at) AS started, MAX(at) AS ended, COUNT(*) AS n
      FROM call_events WHERE room_name LIKE ? GROUP BY room_name ORDER BY started DESC LIMIT ?
    `).all(`call-${id}-%`, limit) as { room_name: string; started: number; ended: number; n: number }[]
    const evq = db.prepare(`SELECT at, source, kind, participant, data FROM call_events WHERE room_name = ? ORDER BY at`)
    const calls = rooms.map(r => {
      const events = (evq.all(r.room_name) as { at: number; source: string; kind: string; participant: string | null; data: string | null }[])
        .map(e => ({ ...e, data: e.data ? JSON.parse(e.data) : null }))
      const stats = events.filter(e => e.kind === 'stats').map(e => e.data as Record<string, number | string | null>)
      const num = (k: string) => stats.map(s => Number(s?.[k])).filter(Number.isFinite)
      const max = (a: number[]) => a.length ? Math.max(...a) : null
      const avg = (a: number[]) => a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null
      const last = stats[stats.length - 1] || null
      return {
        roomName: r.room_name,
        started: r.started,
        ended: r.ended,
        summary: {
          connection: last ? `${last.candidateType ?? '?'}/${last.protocol ?? '?'}` : null,
          avgSendKbps: avg(num('sendKbps')),
          avgRecvKbps: avg(num('recvKbps')),
          maxRttMs: max(num('rttMs')),
          maxSendLossPct: max(num('sendLossPct')),
          maxRecvLossPct: max(num('recvLossPct')),
          poorQualitySamples: events.filter(e => e.kind === 'quality' && (e.data as { quality?: string })?.quality === 'poor').length,
          reconnects: events.filter(e => e.kind === 'reconnecting').length,
          degraded: events.some(e => e.kind === 'degrade'),
          errors: events.filter(e => e.kind === 'error').length,
        },
        events,
      }
    })
    return c.json({ calls })
  })
}
