// Family group features (phone app v33+): the waiting room and family messages.
//   - Waiting room: the patient's contacts gather first. The tablet knows nothing about it until
//     someone presses the call button; then it gets ONE ring that carries everyone's names.
//   - Family messages: one shared chat per patient, between the contacts.
// Both live only under /family/device/*, which needs a family phone's own token. Nothing here may be
// added to a tablet route: the patient must never see the chat.
import type { Hono } from 'hono'
import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'

type DB = Database.Database
type Push = { title: string; body: string; data: Record<string, string> }
type Deps = {
  verifyDeviceToken: (deviceId: string, token: string | undefined) => boolean
  sendPush: (fcmToken: string, payload: Push) => Promise<void>
  recordPush: (deviceId: string, err?: unknown) => void
  joinUrl: (roomName: string, contactName: string, patientName: string) => string
  countCall: () => void
}

// Older phone apps would not understand these pushes, so they never get them. The pushes also carry
// no roomName: without one, an app that doesn't know the type ignores the push instead of ringing.
export const GROUP_MIN_APP = 33
const HERE_MS      = 20_000   // the app checks in every 3 s while the waiting room is on screen
const CALL_OPEN_MS = 45_000   // how long a started group call is handed to the people who were waiting
const MAX_TEXT     = 2000

export function initFamilyGroup(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS waiting_room (
      device_id  TEXT    PRIMARY KEY,
      contact_id TEXT    NOT NULL,
      patient_id TEXT    NOT NULL,
      joined_at  INTEGER NOT NULL,
      last_seen  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS family_messages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id  TEXT    NOT NULL,
      contact_id  TEXT    NOT NULL,
      sender_name TEXT    NOT NULL,           -- kept so messages stay readable if the contact is removed
      client_id   TEXT    NOT NULL,           -- made by the phone; a retried send is not stored twice
      body        TEXT    NOT NULL,
      created_at  INTEGER NOT NULL,
      UNIQUE (contact_id, client_id)
    );
    CREATE INDEX IF NOT EXISTS idx_family_messages_patient ON family_messages (patient_id, id);
    CREATE TABLE IF NOT EXISTS family_message_reads (
      contact_id   TEXT    PRIMARY KEY,
      last_read_id INTEGER NOT NULL
    );
  `)
  // JSON list of contact ids when the call came from the waiting room, else NULL
  try { db.exec(`ALTER TABLE incoming_calls ADD COLUMN group_ids TEXT`) } catch {}
  // 1 = the family gave up before an answer. declined = 1 is also set then, which older apps show as "Declined".
  try { db.exec(`ALTER TABLE incoming_calls ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0`) } catch {}
}

export function pruneFamilyGroup(db: DB): number {
  return db.prepare(`DELETE FROM waiting_room WHERE last_seen < ?`).run(Date.now() - 3600e3).changes
}
export function forgetContact(db: DB, contactId: string) {
  db.prepare(`DELETE FROM waiting_room         WHERE contact_id = ?`).run(contactId)
  db.prepare(`DELETE FROM family_message_reads WHERE contact_id = ?`).run(contactId)
}
/** Call before the patient's contacts are deleted. */
export function forgetPatient(db: DB, patientId: string) {
  db.prepare(`DELETE FROM waiting_room    WHERE patient_id = ?`).run(patientId)
  db.prepare(`DELETE FROM family_messages WHERE patient_id = ?`).run(patientId)
  db.prepare(`DELETE FROM family_message_reads WHERE contact_id IN (SELECT contact_id FROM contacts WHERE patient_id = ?)`).run(patientId)
}

export type Person = { contactId: string; name: string; photoUrl: string | null }
/** Who is calling, in the family's usual order. Empty for an ordinary one-person call. */
export function groupPeople(db: DB, groupIds: string | null | undefined): Person[] {
  if (!groupIds) return []
  return db.prepare(`SELECT contact_id AS contactId, name, NULLIF(profile_photo_url, '') AS photoUrl
    FROM contacts WHERE contact_id IN (SELECT value FROM json_each(?)) ORDER BY sort_order`).all(groupIds) as Person[]
}
export function joinNames(names: string[]): string {
  return names.length < 2 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** One person leaves a group call that is still ringing. True if the ring goes on for the others. */
export function leaveRingingGroup(db: DB, roomName: string, contactId: string): boolean {
  const call = db.prepare(`SELECT created_at, group_ids FROM incoming_calls WHERE room_name = ?`).get(roomName) as { created_at: number; group_ids: string | null } | undefined
  if (!call?.group_ids) return false
  // Every phone gives up after 45 s of ringing; the first one to do so ends it for all.
  if (Date.now() - call.created_at >= 44_000) return false
  db.prepare(`DELETE FROM room_invites WHERE room_name = ? AND contact_id = ?`).run(roomName, contactId)
  return !!db.prepare(`SELECT 1 FROM room_invites WHERE room_name = ?`).get(roomName)
}

export function registerFamilyGroupRoutes(app: Hono, db: DB, d: Deps) {
  type Me = { deviceId: string; contactId: string; name: string; patientId: string; patientName: string; patientPhotoUrl: string | null }
  const me = (c: any): Me | null => {
    const deviceId = c.req.param('deviceId')
    if (!d.verifyDeviceToken(deviceId, c.req.header('x-device-token'))) return null
    return (db.prepare(`
      SELECT fd.device_id AS deviceId, c.contact_id AS contactId, c.name, c.patient_id AS patientId, p.name AS patientName,
             NULLIF(p.profile_photo_url, '') AS patientPhotoUrl
      FROM family_devices fd JOIN contacts c ON c.contact_id = fd.contact_id JOIN patients p ON p.patient_id = c.patient_id
      WHERE fd.device_id = ?`).get(deviceId) as Me | undefined) ?? null
  }
  const denied = (c: any) => c.json({ error: 'Unauthorized' }, 401)

  const push = (contactIds: string[], payload: Push): number => {
    let sent = 0
    for (const id of contactIds) {
      const phones = db.prepare(`SELECT device_id, fcm_token FROM family_devices
        WHERE contact_id = ? AND platform = 'android' AND app_version >= ? AND COALESCE(fcm_token, '') != ''`).all(id, GROUP_MIN_APP) as { device_id: string; fcm_token: string }[]
      for (const p of phones) {
        sent++
        void d.sendPush(p.fcm_token, payload).then(() => d.recordPush(p.device_id))
          .catch(err => { console.error('[fcm] family group push failed:', err); d.recordPush(p.device_id, err) })
      }
    }
    return sent
  }

  // ── Waiting room ────────────────────────────────────────────
  const busy = (patientId: string) => !!db.prepare(`SELECT 1 FROM active_rooms WHERE patient_id = ? AND confirmed = 1 AND started_at > ?`)
    .get(patientId, Date.now() - 4 * 3600e3)

  // A group call that has just started and includes this person
  const startedCall = (m: Me) => {
    const call = db.prepare(`
      SELECT ic.call_id AS callId, ic.room_name AS roomName FROM incoming_calls ic
      JOIN room_invites ri ON ri.room_name = ic.room_name AND ri.contact_id = ?
      WHERE ic.patient_id = ? AND ic.group_ids IS NOT NULL AND ic.declined = 0 AND ic.created_at > ?
      ORDER BY ic.created_at DESC LIMIT 1`).get(m.contactId, m.patientId, Date.now() - CALL_OPEN_MS) as { callId: string; roomName: string } | undefined
    return call ? { callId: call.callId, joinUrl: d.joinUrl(call.roomName, m.name, m.patientName) } : null
  }

  const here = (patientId: string) => (db.prepare(`
    SELECT w.contact_id AS id FROM waiting_room w JOIN contacts c ON c.contact_id = w.contact_id
    WHERE w.patient_id = ? AND w.last_seen > ? GROUP BY w.contact_id ORDER BY MIN(w.joined_at)`)
    .all(patientId, Date.now() - HERE_MS) as { id: string }[]).map(r => r.id)

  const roomState = (m: Me) => {
    const present = new Set(here(m.patientId))
    const people = (db.prepare(`
      SELECT c.contact_id AS contactId, c.name, NULLIF(c.profile_photo_url, '') AS photoUrl, NULLIF(c.color, '') AS color,
             EXISTS(SELECT 1 FROM family_devices fd WHERE fd.contact_id = c.contact_id AND fd.platform = 'android'
                    AND fd.app_version >= ? AND COALESCE(fd.fcm_token, '') != '') AS canInvite
      FROM contacts c WHERE c.patient_id = ? ORDER BY c.sort_order`).all(GROUP_MIN_APP, m.patientId) as any[])
      .map(p => ({ ...p, canInvite: !!p.canInvite, here: present.has(p.contactId), me: p.contactId === m.contactId }))
    return { patientName: m.patientName, patientPhotoUrl: m.patientPhotoUrl, busy: busy(m.patientId), call: startedCall(m), people }
  }

  // Enter, and stay: the app repeats this while the waiting room is on screen
  app.post('/family/device/:deviceId/waiting-room', (c) => {
    const m = me(c)
    if (!m) return denied(c)
    const now = Date.now()
    if (!startedCall(m)) db.prepare(`
      INSERT INTO waiting_room (device_id, contact_id, patient_id, joined_at, last_seen) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        joined_at = CASE WHEN last_seen > ? THEN joined_at ELSE excluded.joined_at END,
        contact_id = excluded.contact_id, patient_id = excluded.patient_id, last_seen = excluded.last_seen`)
      .run(m.deviceId, m.contactId, m.patientId, now, now, now - HERE_MS)
    return c.json(roomState(m))
  })

  app.post('/family/device/:deviceId/waiting-room/leave', (c) => {
    const m = me(c)
    if (!m) return denied(c)
    db.prepare(`DELETE FROM waiting_room WHERE device_id = ?`).run(m.deviceId)
    return c.json({ success: true })
  })

  const invitedAt = new Map<string, number>()
  app.post('/family/device/:deviceId/waiting-room/invite', async (c) => {
    const m = me(c)
    if (!m) return denied(c)
    const { contactId } = await c.req.json().catch(() => ({})) as { contactId?: string }
    const target = db.prepare(`SELECT contact_id FROM contacts WHERE contact_id = ? AND patient_id = ?`).get(contactId ?? '', m.patientId)
    if (!target || contactId === m.contactId) return c.json({ error: 'Contact not found' }, 404)
    const now = Date.now()
    for (const [k, at] of invitedAt) if (now - at > 60_000) invitedAt.delete(k)
    const key = `${m.contactId}>${contactId}`
    if (invitedAt.has(key)) return c.json({ success: true, notified: 0, already: true })
    const notified = push([contactId!], {
      title: `${m.name} is waiting to call ${m.patientName}`, body: 'Tap to join the waiting room',
      data: { type: 'waiting_room_invite', senderName: m.name, patientName: m.patientName, at: String(now) },
    })
    if (notified) invitedAt.set(key, now)
    return c.json({ success: true, notified })
  })

  // Ring the tablet once for everyone in the waiting room
  app.post('/family/device/:deviceId/waiting-room/call', (c) => {
    const m = me(c)
    if (!m) return denied(c)
    const started = startedCall(m)           // two people pressed at the same moment: same call
    if (started) return c.json(started)
    if (busy(m.patientId)) return c.json({ busy: true }, 409)
    const others = here(m.patientId).filter(id => id !== m.contactId)
    const group = [m.contactId, ...others]
    const now = Date.now(), callId = randomUUID(), roomName = `call-${m.patientId}-${m.contactId}-${now}`
    db.transaction(() => {
      db.prepare(`INSERT INTO incoming_calls (call_id, patient_id, contact_id, room_name, created_at, group_ids) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(callId, m.patientId, m.contactId, roomName, now, others.length ? JSON.stringify(group) : null)
      db.prepare(`INSERT OR REPLACE INTO active_rooms (room_name, patient_id, started_at) VALUES (?, ?, ?)`).run(roomName, m.patientId, now)
      for (const id of group) {
        db.prepare(`INSERT OR IGNORE INTO room_invites (room_name, contact_id) VALUES (?, ?)`).run(roomName, id)
        db.prepare(`DELETE FROM waiting_room WHERE contact_id = ?`).run(id)
      }
    })()
    d.countCall()
    return c.json({ callId, joinUrl: d.joinUrl(roomName, m.name, m.patientName) })
  })

  // ── Family messages ─────────────────────────────────────────
  const COLS = `m.id, m.contact_id AS contactId, COALESCE(c.name, m.sender_name) AS senderName,
    NULLIF(c.profile_photo_url, '') AS photoUrl, NULLIF(c.color, '') AS color, m.client_id AS clientId, m.body AS text, m.created_at AS at`
  const FROM = `family_messages m LEFT JOIN contacts c ON c.contact_id = m.contact_id`
  const unread = (m: Me) => (db.prepare(`SELECT COUNT(*) AS n FROM family_messages WHERE patient_id = ? AND contact_id != ?
    AND id > COALESCE((SELECT last_read_id FROM family_message_reads WHERE contact_id = ?), 0)`).get(m.patientId, m.contactId, m.contactId) as { n: number }).n
  const waitingNames = (m: Me) => here(m.patientId).filter(id => id !== m.contactId)
    .map(id => (db.prepare(`SELECT name FROM contacts WHERE contact_id = ?`).get(id) as { name: string }).name)

  // For the home screen: unread count, last message, who is in the waiting room
  app.get('/family/device/:deviceId/group', (c) => {
    const m = me(c)
    if (!m) return denied(c)
    const last = db.prepare(`SELECT ${COLS} FROM ${FROM} WHERE m.patient_id = ? ORDER BY m.id DESC LIMIT 1`).get(m.patientId) as { contactId: string } | undefined
    return c.json({ unread: unread(m), lastMessage: last ? { ...last, me: last.contactId === m.contactId } : null, waiting: waitingNames(m) })
  })

  // ?after=<id>: what is new. ?before=<id>: an older page. Neither: the latest page. Oldest first.
  app.get('/family/device/:deviceId/messages', (c) => {
    const m = me(c)
    if (!m) return denied(c)
    const num = (k: string) => { const n = Number(c.req.query(k)); return Number.isInteger(n) && n > 0 ? n : 0 }
    const after = num('after'), before = num('before'), limit = Math.min(100, num('limit') || 50)
    const rows = (after
      ? db.prepare(`SELECT ${COLS} FROM ${FROM} WHERE m.patient_id = ? AND m.id > ? ORDER BY m.id LIMIT ?`).all(m.patientId, after, limit)
      : db.prepare(`SELECT ${COLS} FROM ${FROM} WHERE m.patient_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`).all(m.patientId, before || Number.MAX_SAFE_INTEGER, limit).reverse()) as { contactId: string }[]
    const members = (db.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE patient_id = ?`).get(m.patientId) as { n: number }).n
    return c.json({ patientName: m.patientName, members, waiting: waitingNames(m), more: rows.length === limit,
      messages: rows.map(r => ({ ...r, me: r.contactId === m.contactId })) })
  })

  const sentAt = new Map<string, number[]>()
  app.post('/family/device/:deviceId/messages', async (c) => {
    const m = me(c)
    if (!m) return denied(c)
    const b = await c.req.json().catch(() => ({})) as { text?: unknown; clientId?: unknown }
    const text = typeof b.text === 'string' ? b.text.trim() : ''
    const clientId = typeof b.clientId === 'string' && b.clientId.length <= 64 ? b.clientId : ''
    if (!text || !clientId) return c.json({ error: 'text and clientId required' }, 400)
    if (text.length > MAX_TEXT) return c.json({ error: `Messages can be up to ${MAX_TEXT} characters` }, 413)
    const get = () => db.prepare(`SELECT ${COLS} FROM ${FROM} WHERE m.contact_id = ? AND m.client_id = ?`).get(m.contactId, clientId) as object | undefined
    const existing = get()
    if (existing) return c.json({ message: { ...existing, me: true } })

    const now = Date.now(), recent = (sentAt.get(m.contactId) ?? []).filter(t => now - t < 60_000)
    if (recent.length >= 30) return c.json({ error: 'Too many messages, wait a moment' }, 429)
    sentAt.set(m.contactId, [...recent, now])
    const id = db.prepare(`INSERT INTO family_messages (patient_id, contact_id, sender_name, client_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(m.patientId, m.contactId, m.name, clientId, text, now).lastInsertRowid

    const others = (db.prepare(`SELECT contact_id AS id FROM contacts WHERE patient_id = ? AND contact_id != ?`).all(m.patientId, m.contactId) as { id: string }[]).map(r => r.id)
    push(others, { title: m.name, body: text.length > 300 ? text.slice(0, 299) + '…' : text,
      data: { type: 'family_message', senderName: m.name, patientName: m.patientName, messageId: String(id), at: String(now) } })
    return c.json({ message: { ...get()!, me: true } })
  })

  app.post('/family/device/:deviceId/messages/read', async (c) => {
    const m = me(c)
    if (!m) return denied(c)
    const { lastId } = await c.req.json().catch(() => ({})) as { lastId?: number }
    const max = (db.prepare(`SELECT MAX(id) AS id FROM family_messages WHERE patient_id = ?`).get(m.patientId) as { id: number | null }).id ?? 0
    const upTo = Math.min(max, Number.isInteger(lastId) ? lastId! : 0)
    if (upTo > 0) db.prepare(`INSERT INTO family_message_reads (contact_id, last_read_id) VALUES (?, ?)
      ON CONFLICT(contact_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`).run(m.contactId, upTo)
    return c.json({ unread: unread(m) })
  })
}
