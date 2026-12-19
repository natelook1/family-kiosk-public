import { Hono } from 'hono'
import { compress } from 'hono/compress'
import { serve } from '@hono/node-server'
import Database from 'better-sqlite3'
import { randomUUID as uuidv4 } from 'node:crypto'
import { S3Client, DeleteObjectCommand, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { AccessToken, RoomServiceClient, WebhookReceiver } from 'livekit-server-sdk'
import fs from 'fs'
import crypto from 'crypto'
import zlib from 'zlib'
import webpush from 'web-push'
import { initAlerts, markSynced, registerAlertRoutes, startAlertChecker } from './alerts'
import { initCallTelemetry, registerCallTelemetryRoutes, recordCallEvent } from './callTelemetry'
import { forgetContact, forgetPatient, GROUP_MIN_APP, groupPeople, initFamilyGroup, joinNames, leaveRingingGroup, pruneFamilyGroup, registerFamilyGroupRoutes } from './familyGroup'
import { inc, normalizeRoute, observeRequest, recordTabletLogs, startMetricsServer } from './metrics'

// ============================================================
// Config
// ============================================================
function readSecret(secretName: string, envFallback?: string): string {
  try {
    return fs.readFileSync(`/run/secrets/${secretName}`, 'utf8').trim()
  } catch {
    return (envFallback ? process.env[envFallback] : undefined) || ''
  }
}

// Server-side keys only; neither ships in a browser bundle any more (2026-12-14).
// ADMIN_KEY: scripts (APK publish, tests) on /webhook/admin/* and tablet routes. People use
// the admin UI with their Authentik login. KIOSK_KEY: only lets /tablet-enroll mint a
// device token; tablets use their own tokens. The old shared family_api_key is gone.
const ADMIN_KEY         = readSecret('family_admin_key',    'ADMIN_API_KEY')
const KIOSK_KEY         = readSecret('family_kiosk_key',    'KIOSK_API_KEY')
const LIVEKIT_API_KEY   = readSecret('livekit_api_key',     'LIVEKIT_API_KEY')
const LIVEKIT_API_SECRET= readSecret('livekit_api_secret',  'LIVEKIT_API_SECRET')
const FCM_SERVICE_ACCOUNT  = readSecret('fcm_service_account',  'FCM_SERVICE_ACCOUNT')
const VAPID_PUBLIC_KEY     = readSecret('vapid_public_key',     'VAPID_PUBLIC_KEY')
const VAPID_PRIVATE_KEY    = readSecret('vapid_private_key',    'VAPID_PRIVATE_KEY')
const LIVEKIT_WS_URL       = process.env.LIVEKIT_WS_URL || ''
// Test copies (family-next on the cloud VM) run on a copy of the real DB, which holds the
// family's real FCM tokens, push subscriptions and alert channels. OUTBOUND_DISABLED=1 turns
// every push, alert email/Discord and the alert scheduler into a logged no-op.
export const OUTBOUND_DISABLED = process.env.OUTBOUND_DISABLED === '1'
if (OUTBOUND_DISABLED) {
  console.warn('[test] OUTBOUND_DISABLED=1: no FCM, Web Push, alert mail or Discord will be sent')
  ;(webpush as any).sendNotification = async () => { console.log('[test] web push suppressed'); return { statusCode: 201 } }
}

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails('mailto:admin@example.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)
}
const PORT              = parseInt(process.env.PORT || '3000')
const DB_PATH           = process.env.DB_PATH || '/data/family-kiosk.db'

// ============================================================
// Database — synchronous, no connection pool, no network
// ============================================================
const db = new Database(DB_PATH)

// Per-patient call rate limit: prevent spamming the kiosk (45s cooldown)
const callRateLimit = new Map<string, number>()
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
// Truncate the WAL back to <= 64 MB after each checkpoint (it had grown to 400 MB and never shrank)
db.pragma('journal_size_limit = 67108864')

db.exec(`
  CREATE TABLE IF NOT EXISTS device_logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id  TEXT    NOT NULL,
    logged_at  INTEGER NOT NULL,
    level      TEXT    NOT NULL,
    tag        TEXT    NOT NULL,
    message    TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_device_logs_logged_at ON device_logs (logged_at);
  CREATE INDEX IF NOT EXISTS idx_device_logs_device_id ON device_logs (device_id);

  CREATE TABLE IF NOT EXISTS patients (
    patient_id  TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'active',
    device_id   TEXT,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS contacts (
    contact_id        TEXT PRIMARY KEY,
    patient_id        TEXT NOT NULL REFERENCES patients(patient_id),
    name              TEXT NOT NULL,
    whatsapp_number   TEXT NOT NULL,
    profile_photo_url TEXT NOT NULL DEFAULT '',
    sort_order        INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS photos (
    photo_id   TEXT PRIMARY KEY,
    patient_id TEXT NOT NULL REFERENCES patients(patient_id),
    url        TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS pending_uploads (
    photo_id   TEXT PRIMARY KEY,
    patient_id TEXT NOT NULL,
    s3_key     TEXT NOT NULL,
    public_url TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tablet_commands (
    device_id TEXT PRIMARY KEY,
    command   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS call_requests (
    request_id TEXT    PRIMARY KEY,
    patient_id TEXT    NOT NULL,
    contact_id TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    dismissed  INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS incoming_calls (
    call_id    TEXT    PRIMARY KEY,
    patient_id TEXT    NOT NULL,
    contact_id TEXT    NOT NULL,
    room_name  TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    answered   INTEGER NOT NULL DEFAULT 0,
    declined   INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS kiosk_settings (
    patient_id       TEXT    PRIMARY KEY,
    slide_interval   INTEGER NOT NULL DEFAULT 8,
    resume_delay     INTEGER NOT NULL DEFAULT 3,
    night_start      INTEGER NOT NULL DEFAULT 21,
    night_end        INTEGER NOT NULL DEFAULT 7,
    night_brightness INTEGER NOT NULL DEFAULT 25,
    night_enabled    INTEGER NOT NULL DEFAULT 1,
    ken_burns        INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS family_devices (
    device_id     TEXT    PRIMARY KEY,
    contact_id    TEXT    NOT NULL REFERENCES contacts(contact_id) ON DELETE CASCADE,
    fcm_token     TEXT    NOT NULL,
    platform      TEXT    NOT NULL DEFAULT 'android',
    registered_at INTEGER NOT NULL,
    app_version   INTEGER
  );

  CREATE TABLE IF NOT EXISTS pairing_tokens (
    token      TEXT    PRIMARY KEY,
    contact_id TEXT    NOT NULL REFERENCES contacts(contact_id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS active_rooms (
    room_name  TEXT    PRIMARY KEY,
    patient_id TEXT    NOT NULL,
    started_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS room_invites (
    room_name  TEXT    NOT NULL,
    contact_id TEXT    NOT NULL,
    PRIMARY KEY (room_name, contact_id)
  );

  CREATE TABLE IF NOT EXISTS apk_releases (
    version     INTEGER PRIMARY KEY,
    url         TEXT NOT NULL,
    sha256      TEXT NOT NULL,
    released_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS family_apk_releases (
    version     INTEGER PRIMARY KEY,
    url         TEXT NOT NULL,
    sha256      TEXT NOT NULL,
    released_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS device_storage (
    device_id          TEXT    PRIMARY KEY,
    cache_bytes        INTEGER NOT NULL DEFAULT 0,
    free_bytes         INTEGER NOT NULL DEFAULT 0,
    cached_photo_count INTEGER NOT NULL DEFAULT 0,
    battery_level      INTEGER NOT NULL DEFAULT -1,
    battery_charging   INTEGER NOT NULL DEFAULT 0,
    lock_task_active   INTEGER NOT NULL DEFAULT 0,
    uptime_ms          INTEGER NOT NULL DEFAULT 0,
    wifi_ssid          TEXT    NOT NULL DEFAULT '',
    wifi_signal        INTEGER NOT NULL DEFAULT -1,
    wifi_connected     INTEGER NOT NULL DEFAULT 0,
    reported_at        INTEGER NOT NULL DEFAULT 0
  );
`)

// Safe migrations — no-op if column already exists
try { db.exec(`ALTER TABLE photos          ADD COLUMN caption           TEXT NOT NULL DEFAULT ''`)  } catch {}
try { db.exec(`ALTER TABLE contacts        ADD COLUMN call_type         TEXT NOT NULL DEFAULT 'video'`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN push_subscription TEXT`) } catch {}
try { db.exec(`ALTER TABLE call_requests   ADD COLUMN room_name         TEXT`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN ken_burns         INTEGER NOT NULL DEFAULT 1`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN unlock_pin        TEXT    NOT NULL DEFAULT '1234'`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN restart_hour      INTEGER NOT NULL DEFAULT -1`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN device_token TEXT`) } catch {}
// confirmed=0: room created by family but Livekit hasn't started it yet (5-min provisional TTL)
// confirmed=1: Livekit room_started fired — real call in progress (4-hour TTL)
try { db.exec(`ALTER TABLE active_rooms    ADD COLUMN confirmed         INTEGER NOT NULL DEFAULT 0`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN ringtone           TEXT    NOT NULL DEFAULT 'digital'`) } catch {}
try { db.exec(`ALTER TABLE photos          ADD COLUMN thumbnail_url     TEXT    NOT NULL DEFAULT ''`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN wifi_available    TEXT    NOT NULL DEFAULT '[]'`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN wifi_known        TEXT    NOT NULL DEFAULT '[]'`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN total_bytes       INTEGER NOT NULL DEFAULT 0`) } catch {}
// New kiosk settings
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN ring_volume       INTEGER NOT NULL DEFAULT 80`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN screen_timeout_ms INTEGER NOT NULL DEFAULT 60000`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN timezone          TEXT    NOT NULL DEFAULT ''`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN font_scale        REAL    NOT NULL DEFAULT 1.0`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN orientation       TEXT    NOT NULL DEFAULT 'landscape'`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN bt_device_address TEXT    NOT NULL DEFAULT ''`) } catch {}
// New device health fields
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN device_manufacturer TEXT NOT NULL DEFAULT ''`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN device_model        TEXT NOT NULL DEFAULT ''`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN android_version     TEXT NOT NULL DEFAULT ''`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN android_sdk         INTEGER NOT NULL DEFAULT 0`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN timezone_str        TEXT NOT NULL DEFAULT ''`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN volume_ring         INTEGER NOT NULL DEFAULT -1`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN bt_connected        INTEGER NOT NULL DEFAULT 0`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN bt_device_name      TEXT NOT NULL DEFAULT ''`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN bt_devices          TEXT NOT NULL DEFAULT '[]'`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN ringtones           TEXT NOT NULL DEFAULT '[]'`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN font_scale          REAL NOT NULL DEFAULT 1.0`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN orientation         TEXT NOT NULL DEFAULT 'landscape'`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN apk_version         INTEGER NOT NULL DEFAULT 0`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN ram_total_bytes      INTEGER NOT NULL DEFAULT 0`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN ram_used_bytes       INTEGER NOT NULL DEFAULT 0`) } catch {}
try { db.exec(`ALTER TABLE device_storage  ADD COLUMN ram_low_memory       INTEGER NOT NULL DEFAULT 0`) } catch {}
try { db.exec(`ALTER TABLE patients        ADD COLUMN profile_photo_url   TEXT    NOT NULL DEFAULT ''`) } catch {}
try { db.exec(`ALTER TABLE contacts        ADD COLUMN color               TEXT    NOT NULL DEFAULT ''`) } catch {}
try { db.exec(`ALTER TABLE kiosk_settings  ADD COLUMN accessibility_mode  INTEGER NOT NULL DEFAULT 0`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN app_version          INTEGER`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN last_seen_at         INTEGER`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN last_user_agent      TEXT`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN last_push_at         INTEGER`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN last_push_result     TEXT`) } catch {}
// Missed family→tablet calls: 1 once the patient has seen/answered/declined it or called that person back.
// Rows from before this column existed count as seen, so the tablet doesn't show old calls.
try { db.exec(`ALTER TABLE incoming_calls  ADD COLUMN missed_seen          INTEGER NOT NULL DEFAULT 0`); db.exec(`UPDATE incoming_calls SET missed_seen = 1`) } catch {}
// Last OTA step the phone reported (family APK v29+): downloading, ready (waiting for the user's tap), installed, failed
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN update_status        TEXT`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN update_version       INTEGER`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN update_status_at     INTEGER`) } catch {}
try { db.exec(`ALTER TABLE family_devices  ADD COLUMN update_detail        TEXT`) } catch {}

initFamilyGroup(db)

console.log(`[db] opened ${DB_PATH}`)

// ---- Housekeeping: stale rows, log retention, WAL size, one-time reclaim of free pages ----
const DEBUG_LOG_TTL_MS = 24 * 60 * 60 * 1000
function housekeeping() {
  const now = Date.now()
  const r = {
    pendingUploads: db.prepare(`DELETE FROM pending_uploads WHERE created_at < ?`).run(now - 24 * 3600e3).changes,
    staleRooms:     db.prepare(`DELETE FROM active_rooms WHERE (confirmed = 0 AND started_at < ?) OR started_at < ?`).run(now - 3600e3, now - 6 * 3600e3).changes,
    orphanInvites:  db.prepare(`DELETE FROM room_invites WHERE room_name NOT IN (SELECT room_name FROM active_rooms)`).run().changes,
    junkStorage:    db.prepare(`DELETE FROM device_storage WHERE device_id NOT IN (SELECT device_id FROM patients WHERE device_id IS NOT NULL)`).run().changes,
    waitingRoom:    pruneFamilyGroup(db),
    oldLogs:        db.prepare(`DELETE FROM device_logs WHERE logged_at < ?`).run(now - 7 * 24 * 3600e3).changes,
    debugLogs:      db.prepare(`DELETE FROM device_logs WHERE level IN ('D','V') AND logged_at < ?`).run(now - DEBUG_LOG_TTL_MS).changes,
    testLogs:       db.prepare(`DELETE FROM device_logs WHERE tag = 'FloodTest'`).run().changes,
  }
  db.pragma('wal_checkpoint(TRUNCATE)')
  console.log('[housekeeping]', JSON.stringify(r))
}
housekeeping()
{
  const pages = db.pragma('page_count', { simple: true }) as number
  const free  = db.pragma('freelist_count', { simple: true }) as number
  if (pages > 2560 && free / pages > 0.5) {   // > 10 MB file and more than half empty
    const t = Date.now()
    db.exec('VACUUM')
    db.pragma('wal_checkpoint(TRUNCATE)')
    console.log(`[db] VACUUM reclaimed ${((free * 4096) / 1e6).toFixed(0)} MB in ${Date.now() - t} ms`)
  }
}
setInterval(housekeeping, 60 * 60 * 1000).unref()

// ============================================================
// R2 / S3-compatible client
// ============================================================
const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || ''
const R2_BUCKET     = process.env.R2_BUCKET_NAME || ''
const R2_PUBLIC_URL = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '')

const s3 = new S3Client({
  region: 'auto',
  endpoint: R2_ACCOUNT_ID ? `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : undefined,
  credentials: {
    accessKeyId:     readSecret('r2_access_key_id',     'R2_ACCESS_KEY_ID'),
    secretAccessKey: readSecret('r2_secret_access_key', 'R2_SECRET_ACCESS_KEY'),
  },
})

// ============================================================
// App
// ============================================================
const ALLOWED_ORIGINS = [
  'https://family.example.com',
  'https://family-kiosk.example.com',
  'https://admin.example.com',
  'https://family-call.example.com',
  'https://kiosk-pages.example.com',
  'https://admin-pages.example.com',
]

const app = new Hono<any>()

// Request logger
app.use('*', async (c, next) => {
  const start = Date.now()
  await next()
  const ms = Date.now() - start
  observeRequest(c.req.method, normalizeRoute(c.req.path, c.res.status), c.res.status, ms / 1000)
  console.log(`[req] ${c.req.method} ${c.req.path} ${c.res.status} ${ms}ms`)
})

// CORS
function applyCors(c: any) {
  const origin = c.req.header('origin') || ''
  if (ALLOWED_ORIGINS.includes(origin)) {
    c.header('Access-Control-Allow-Origin', origin)
    c.header('Vary', 'Origin')
  }
  c.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS,HEAD')
  c.header('Access-Control-Allow-Headers', 'Content-Type,Authorization,x-api-key,x-device-id,x-device-token')
  c.header('Access-Control-Max-Age', '86400')
}

// gzip JSON responses (tablet sync was 255 KB uncompressed every ~90 s). Hono skips binary types.
app.use('*', compress())

app.use('*', async (c, next) => {
  applyCors(c)
  if (c.req.method === 'OPTIONS') return c.body(null, 204)
  await next()
})

// Ensure CORS headers survive unhandled errors
app.onError((err, c) => {
  applyCors(c)
  console.error('[unhandled]', err)
  return c.json({ error: 'Internal server error' }, 500)
})

// Health — no auth, keeps Cloudflare Tunnel connection warm
app.get('/health', (c) => c.json({ ok: true }))

// Auth
function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false
  const ha = crypto.createHash('sha256').update(a).digest()
  const hb = crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(ha, hb)
}
function keyIn(key: string | undefined, ...allowed: string[]): boolean {
  if (!key) return false
  let ok = false
  for (const k of allowed) if (safeEqual(key, k)) ok = true
  return ok
}
const isAdminKey = (key?: string) => keyIn(key, ADMIN_KEY)
// Admin key is also accepted on tablet routes (admin UI uses a few of them for testing)
const isKioskKey = (key?: string) => keyIn(key, KIOSK_KEY, ADMIN_KEY)

// Admin UI auth: Authentik OIDC (below). The admin UI calls the API through its own
// Pages Function with Authorization: Bearer <access token>; no API key in a browser.
// The admin key stays for scripts (APK publish, tests).
// Admin roles. site: everything. patient: only the patients in patient_ids, and only
// the routes in PATIENT_ADMIN_ROUTES. API-key callers (scripts) count as site.
db.exec(`CREATE TABLE IF NOT EXISTS admins (
  email       TEXT PRIMARY KEY COLLATE NOCASE,
  role        TEXT NOT NULL CHECK (role IN ('site','patient')),
  patient_ids TEXT NOT NULL DEFAULT '[]',
  name        TEXT,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER
)`)
for (const email of (process.env.SITE_ADMIN_EMAILS || 'admin@example.com').split(',').map(e => e.trim()).filter(Boolean))
  db.prepare(`INSERT OR IGNORE INTO admins (email, role, created_at) VALUES (?, 'site', ?)`).run(email, Date.now())
// Which contact this admin is, so the contacts list can mark them.
try { db.exec(`ALTER TABLE admins ADD COLUMN contact_id TEXT`) } catch {}
type Admin = { email: string; role: 'site' | 'patient'; patients: string[] }
function adminFor(email: string): Admin | null {
  const row = db.prepare(`SELECT email, role, patient_ids FROM admins WHERE email = ?`).get(email) as any
  if (!row) return null
  db.prepare(`UPDATE admins SET last_seen = ? WHERE email = ?`).run(Date.now(), row.email)
  let patients: string[] = []
  try { patients = JSON.parse(row.patient_ids) } catch {}
  return { email: row.email, role: row.role, patients }
}

// Authentik OIDC (admin UI sign-in). The admin UI does an
// authorization-code + PKCE login against the "Family kiosk admin" provider and sends
// Authorization: Bearer <access token>. We check signature (JWKS, cached), issuer,
// audience (client id) and expiry, then map the email to the admins table as before.
// Membership of Family-Kiosk-Admin is enforced by the Authentik application binding.
const OIDC_ISSUER    = (process.env.OIDC_ISSUER || '').replace(/\/?$/, '/')   // https://auth.example.com/application/o/family-kiosk-admin/
const OIDC_CLIENT_ID = process.env.OIDC_CLIENT_ID || ''
let oidcKeys: { at: number; keys: Record<string, crypto.KeyObject> } = { at: 0, keys: {} }
async function oidcKey(kid: string): Promise<crypto.KeyObject | undefined> {
  // Refetch hourly, or on an unknown kid (key rotation), but not more than once a minute.
  if ((!oidcKeys.keys[kid] && Date.now() - oidcKeys.at > 60_000) || Date.now() - oidcKeys.at > 3600_000) {
    try {
      const res = await fetch(`${OIDC_ISSUER}jwks/`)
      const { keys } = await res.json() as { keys: any[] }
      oidcKeys = { at: Date.now(), keys: Object.fromEntries(keys.filter(k => k.kid).map(k => [k.kid, crypto.createPublicKey({ key: k, format: 'jwk' })])) }
    } catch (e: any) { console.error('[oidc] jwks fetch failed:', e.message) }
  }
  return oidcKeys.keys[kid]
}
async function verifyOidcJwt(jwt?: string): Promise<string | null> {
  if (!jwt || !OIDC_CLIENT_ID || OIDC_ISSUER === '/') return null
  const parts = jwt.split('.')
  if (parts.length !== 3) return null
  try {
    const header  = JSON.parse(Buffer.from(parts[0], 'base64url').toString())
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
    const algs: Record<string, string> = { RS256: 'RSA-SHA256', ES256: 'SHA256' }
    if (!algs[header.alg]) return null
    const key = await oidcKey(header.kid)
    if (!key) return null
    const ok = crypto.verify(algs[header.alg], Buffer.from(`${parts[0]}.${parts[1]}`),
      header.alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, Buffer.from(parts[2], 'base64url'))
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
    const now = Date.now() / 1000
    if (!ok || !aud.includes(OIDC_CLIENT_ID) || payload.iss !== OIDC_ISSUER || !(payload.exp > now) || (payload.nbf && payload.nbf > now + 60)) return null
    return typeof payload.email === 'string' && payload.email ? payload.email : null
  } catch { return null }
}

// Routes a patient admin may use (method + path pattern). Everything else is site-only:
// creating/deleting patients, APK releases, raw device logs, tablet commands (restart,
// Wi-Fi), LiveKit rooms, thumbnail migration, admin management.
const PATIENT_ADMIN_ROUTES: [string, RegExp][] = [
  ['GET',    /^\/webhook\/admin\/patients\/(list|get)$/],
  ['PUT',    /^\/webhook\/admin\/patients\/update$/],
  ['POST',   /^\/webhook\/admin\/patients\/upload-avatar-url$/],
  ['GET',    /^\/webhook\/admin\/contacts\/list$/],
  ['POST',   /^\/webhook\/admin\/contacts\/(create|upload-photo-url)$/],
  ['PUT',    /^\/webhook\/admin\/contacts\/(update|order)$/],
  ['DELETE', /^\/webhook\/admin\/contacts\/delete$/],
  ['GET',    /^\/webhook\/admin\/contacts\/[^/]+\/devices$/],
  ['DELETE', /^\/webhook\/admin\/contacts\/[^/]+\/devices\/[^/]+$/],
  ['POST',   /^\/webhook\/admin\/contacts\/[^/]+\/pairing-token$/],
  ['GET',    /^\/webhook\/admin\/photos\/list$/],
  ['POST',   /^\/webhook\/admin\/photos\/(upload-url|confirm)$/],
  ['PUT',    /^\/webhook\/admin\/photos\/(order|caption)$/],
  ['DELETE', /^\/webhook\/admin\/photos\/delete$/],
  ['POST',   /^\/webhook\/admin\/tablet\/[^/]+\/wake$/],
  ['GET',    /^\/webhook\/admin\/tablet\/[^/]+\/storage$/],
  ['POST',   /^\/webhook\/admin\/patients\/[^/]+\/call-request$/],
  ['DELETE', /^\/webhook\/admin\/call-request\/[^/]+$/],
  ['GET',    /^\/webhook\/admin\/patients\/[^/]+\/(settings|calls|alerts|family-devices)$/],
  ['PUT',    /^\/webhook\/admin\/patients\/[^/]+\/(settings|alerts)$/],
  ['GET',    /^\/webhook\/admin\/me$/],
]
// Every patient a request touches, from any id it carries (path, query or JSON body,
// including id arrays such as a reorder list). Unknown ids resolve to '?' and fail.
async function patientsTouched(c: any): Promise<Set<string>> {
  const out = new Set<string>()
  const ids: Record<string, string[]> = { patientId: [], contactId: [], photoId: [], deviceId: [], requestId: [] }
  const add = (k: string, v: unknown) => { if (typeof v === 'string' && v && ids[k]) ids[k].push(v) }
  const parts = c.req.path.split('/')
  const after = (seg: string) => { const i = parts.indexOf(seg); return i >= 0 ? parts[i + 1] : undefined }
  if (!['list', 'get', 'update', 'upload-avatar-url'].includes(after('patients') || '')) add('patientId', after('patients'))
  if (!['list', 'create', 'update', 'delete', 'order', 'upload-photo-url'].includes(after('contacts') || '')) add('contactId', after('contacts'))
  add('deviceId', after('tablet')); add('requestId', after('call-request'))
  for (const k of Object.keys(ids)) add(k, c.req.query(k))
  if ((c.req.header('content-type') || '').includes('application/json')) {
    const body = await c.req.json().catch(() => ({}))
    for (const k of Object.keys(ids)) add(k, body?.[k])
    for (const [k, v] of Object.entries(body || {})) if (Array.isArray(v)) for (const x of v) {
      const id = typeof x === 'string' ? x : (x?.contactId || x?.photoId)
      if (typeof id !== 'string') continue
      if (db.prepare(`SELECT 1 FROM contacts WHERE contact_id = ?`).get(id)) add('contactId', id)
      else if (db.prepare(`SELECT 1 FROM photos WHERE photo_id = ?`).get(id)) add('photoId', id)
      else if (/contact|photo|order/i.test(k)) out.add('?')
    }
  }
  const one = (sql: string, id: string) => ((db.prepare(sql).get(id) as any)?.patient_id as string) || '?'
  ids.patientId.forEach(id => out.add(id))
  ids.contactId.forEach(id => out.add(one(`SELECT patient_id FROM contacts WHERE contact_id = ?`, id)))
  ids.photoId.forEach(id => out.add(one(`SELECT patient_id FROM photos WHERE photo_id = ?`, id)))
  ids.deviceId.forEach(id => out.add(one(`SELECT patient_id FROM patients WHERE device_id = ?`, id)))
  ids.requestId.forEach(id => out.add(one(`SELECT patient_id FROM call_requests WHERE request_id = ?`, id)))
  return out
}
async function patientAdminCheck(c: any, admin: Admin): Promise<string | null> {
  const path = c.req.path, method = c.req.method
  if (!PATIENT_ADMIN_ROUTES.some(([m, re]) => m === method && re.test(path))) return 'Only the site admin can do that'
  if (path === '/webhook/admin/patients/list' || path === '/webhook/admin/me') return null // filtered in the handler
  const touched = await patientsTouched(c)
  if (touched.size === 0) return 'Request names no patient'
  for (const p of touched) if (!admin.patients.includes(p)) return 'Not one of your patients'
  return null
}

// ── Kiosk device tokens ─────────────────────────────────────────────
// Each tablet gets its own token (stored hashed) instead of the shared kiosk key that used
// to ship in the public kiosk bundle. A token only works for its own device and that
// device's patient. Tokens come from POST /tablet-enroll: with a one-time enrollment code
// from the admin UI (new or reset tablets), or, during the cutover, with the shared key.
db.exec(`CREATE TABLE IF NOT EXISTS kiosk_tokens (
  device_id  TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER
);
CREATE TABLE IF NOT EXISTS kiosk_enroll_codes (
  code       TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
)`)
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const kioskSeen = new Map<string, number>()
function deviceForToken(token?: string): string | null {
  if (!token || token.length < 40) return null
  const row = db.prepare(`SELECT device_id FROM kiosk_tokens WHERE token_hash = ?`).get(sha256(token)) as { device_id: string } | undefined
  if (!row) return null
  if (Date.now() - (kioskSeen.get(row.device_id) || 0) > 60_000) {
    kioskSeen.set(row.device_id, Date.now())
    db.prepare(`UPDATE kiosk_tokens SET last_seen = ? WHERE device_id = ?`).run(Date.now(), row.device_id)
  }
  return row.device_id
}
// Is this request within the device's own scope? Path device ids must be its own; any
// patient, call, call request or contact it names must belong to its patient.
async function kioskScopeOk(c: any, deviceId: string): Promise<boolean> {
  const patient = (db.prepare(`SELECT patient_id FROM patients WHERE device_id = ?`).get(deviceId) as any)?.patient_id as string | undefined
  const parts = c.req.path.split('/')
  const after = (seg: string) => { const i = parts.indexOf(seg); return i >= 0 ? parts[i + 1] : undefined }
  const pathDevice = after('tablet')
  if (pathDevice && !['register', 'call-telemetry', 'dismiss-call-request'].includes(pathDevice) && pathDevice !== deviceId) return false
  const q = (k: string) => c.req.query(k)
  if (q('deviceId') && q('deviceId') !== deviceId) return false
  const pats: string[] = []
  const add = (sql: string, id?: string) => { if (id) pats.push(((db.prepare(sql).get(id) as any)?.patient_id) || '?') }
  if (after('patient')) pats.push(after('patient')!)
  add(`SELECT patient_id FROM incoming_calls WHERE call_id = ?`, after('incoming-call'))
  const dismissId = after('dismiss-call-request')
  if (dismissId?.startsWith('missed:')) add(`SELECT patient_id FROM contacts WHERE contact_id = ?`, dismissId.slice(7))
  else add(`SELECT patient_id FROM call_requests WHERE request_id = ?`, dismissId)
  if ((c.req.header('content-type') || '').includes('application/json')) {
    const b = await c.req.json().catch(() => ({})) as any
    if (b?.deviceId && b.deviceId !== deviceId) return false
    if (typeof b?.patientId === 'string') pats.push(b.patientId)
    add(`SELECT patient_id FROM contacts WHERE contact_id = ?`, typeof b?.contactId === 'string' ? b.contactId : undefined)
  }
  if (pats.length && (!patient || pats.some(p => p !== patient))) return false
  return true
}
// Kiosk routes: the shared kiosk key (cutover only) or a device token within its scope.
async function kioskAuthOk(c: any): Promise<boolean> {
  const key = c.req.header('x-api-key')
  if (isKioskKey(key)) { inc('family_kiosk_auth_total', { kind: 'shared_key' }); return true }
  const dev = deviceForToken(key)
  if (!dev) return false
  if (!(await kioskScopeOk(c, dev))) { console.warn(`[kiosk-auth] ${dev} out of scope: ${c.req.method} ${c.req.path}`); inc('family_auth_failures_total', { scope: 'kiosk_scope' }); return false }
  inc('family_kiosk_auth_total', { kind: 'device_token' })
  return true
}

const enrollFails = new Map<string, number[]>()
app.post('/tablet-enroll', async (c) => {
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'local'
  const recent = (enrollFails.get(ip) || []).filter(t => Date.now() - t < 15 * 60_000)
  if (recent.length >= 10) return c.json({ error: 'Too many attempts, try again later' }, 429)
  const b = await c.req.json().catch(() => ({})) as any
  const deviceId = typeof b.deviceId === 'string' ? b.deviceId.trim() : ''
  if (!/^[\w.-]{3,64}$/.test(deviceId)) return c.json({ error: 'deviceId required' }, 400)
  let ok = isKioskKey(c.req.header('x-api-key'))
  if (!ok && typeof b.code === 'string') {
    const code = b.code.replace(/\D/g, '')
    const row = db.prepare(`SELECT code FROM kiosk_enroll_codes WHERE code = ? AND expires_at > ?`).get(code, Date.now())
    if (row) { db.prepare(`DELETE FROM kiosk_enroll_codes WHERE code = ?`).run(code); ok = true }
  }
  if (!ok) { recent.push(Date.now()); enrollFails.set(ip, recent); inc('family_auth_failures_total', { scope: 'kiosk_enroll' }); return c.json({ error: 'Invalid or expired code' }, 401) }
  const token = crypto.randomBytes(32).toString('hex')
  db.prepare(`INSERT INTO kiosk_tokens (device_id, token_hash, created_at) VALUES (?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at`).run(deviceId, sha256(token), Date.now())
  console.log(`[kiosk-auth] token issued for ${deviceId} (${b.code ? 'enrollment code' : 'shared key'})`)
  return c.json({ token })
})

app.use('/webhook/*', async (c, next) => {
  const key = c.req.header('x-api-key')
  const isAdmin = c.req.path.startsWith('/webhook/admin/')
  const bearer = c.req.header('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]
  if (!key && bearer && isAdmin) {
    const who = await verifyOidcJwt(bearer)
    if (!who) { inc('family_auth_failures_total', { scope: 'admin_oidc' }); return c.json({ error: 'Unauthorized' }, 401) }
    const admin = adminFor(who)
    if (!admin) {
      console.warn(`[admin] signed in but not an admin: ${who}`)
      inc('family_auth_failures_total', { scope: 'admin_unknown' })
      return c.json({ error: `${who} is not an admin here. Ask a site admin to add you.` }, 403)
    }
    c.set('admin', admin)
    if (admin.role !== 'site') {
      const denied = await patientAdminCheck(c, admin)
      if (denied) { console.warn(`[admin] ${admin.email} denied ${c.req.method} ${c.req.path}: ${denied}`); return c.json({ error: denied }, 403) }
    }
    return next()
  }
  if (isAdmin && isAdminKey(key)) c.set('admin', { email: 'api-key', role: 'site', patients: [] } as Admin)
  const ok  = isAdmin ? isAdminKey(key) : await kioskAuthOk(c)
  if (!ok) { inc('family_auth_failures_total', { scope: c.req.path.startsWith('/webhook/admin/') ? 'admin' : 'kiosk' }); return c.json({ error: 'Unauthorized' }, 401) }
  await next()
})

const requireKioskKey = async (c: any, next: any) => {
  if (!(await kioskAuthOk(c))) { inc('family_auth_failures_total', { scope: 'kiosk' }); return c.json({ error: 'Unauthorized' }, 401) }
  await next()
}
app.use('/kiosk/patient/*',       requireKioskKey)
app.use('/kiosk/incoming-call/*', requireKioskKey)
app.use('/call/kiosk-join',       requireKioskKey)
app.use('/tablet/*',              requireKioskKey)

// Family devices: record when each phone last reached the API (any authorised /family/device/* call).
// Written at most once a minute per device to keep it off the hot path.
const familySeenWritten = new Map<string, number>()
app.use('/family/device/:deviceId/*', async (c, next) => {
  await next()
  if (c.res.status >= 400) return
  const id = c.req.param('deviceId'), now = Date.now()
  if (now - (familySeenWritten.get(id) ?? 0) < 60_000) return
  familySeenWritten.set(id, now)
  try {
    db.prepare(`UPDATE family_devices SET last_seen_at = ?, last_user_agent = ? WHERE device_id = ?`)
      .run(now, (c.req.header('user-agent') || '').slice(0, 300), id)
  } catch (e) { console.error('[family] last-seen update failed', e) }
})

// R2 keys we are willing to delete; anything else is refused
function r2KeyFromUrl(url: string, allowedPrefixes: string[]): string | null {
  if (!url || !url.startsWith(`${R2_PUBLIC_URL}/`)) return null
  const key = url.slice(R2_PUBLIC_URL.length + 1)
  if (key.includes('..') || !allowedPrefixes.some(p => key.startsWith(p))) return null
  return key
}

function verifyDeviceToken(deviceId: string, token: string | null | undefined): boolean {
  const ok = checkDeviceToken(deviceId, token)
  if (!ok) inc('family_auth_failures_total', { scope: 'device' })
  return ok
}
// Remember each phone's latest push outcome so the admin UI and the tablet know who can be reached.
function pushResultFrom(err: unknown): string {
  const msg = String((err as Error)?.message ?? err)
  return /UNREGISTERED|NOT_FOUND|404/.test(msg) ? 'app removed or reinstalled (token dead)'
    : /INVALID_ARGUMENT|400/.test(msg) ? 'invalid push token'
    : msg.slice(0, 120)
}
function recordPushResult(deviceId: string, result: string) {
  try { db.prepare(`UPDATE family_devices SET last_push_at = ?, last_push_result = ? WHERE device_id = ?`).run(Date.now(), result, deviceId) } catch {}
}
const DEAD_PUSH_SQL = `(COALESCE(last_push_result, '') LIKE '%token dead%' OR COALESCE(last_push_result, '') = 'invalid push token')`

function checkDeviceToken(deviceId: string, token: string | null | undefined): boolean {
  if (!token) return false
  const row = db.prepare(`SELECT device_token FROM family_devices WHERE device_id = ?`).get(deviceId) as { device_token: string | null } | undefined
  if (!row?.device_token) return false
  try {
    const a = Buffer.from(token)
    const b = Buffer.from(row.device_token)
    if (a.length !== b.length) return false
    return crypto.timingSafeEqual(a, b)
  } catch { return false }
}

// ============================================================
// PATIENTS
// ============================================================

app.get('/webhook/admin/patients/list', (c) => {
  const patients = db.prepare(`
    SELECT p.patient_id AS patientId, p.name, p.status, NULLIF(p.device_id, '') AS deviceId, p.created_at AS createdAt,
           NULLIF(p.profile_photo_url, '') AS profilePhotoUrl,
           (SELECT COUNT(*) FROM contacts WHERE patient_id = p.patient_id) AS contactCount,
           (SELECT COUNT(*) FROM photos WHERE patient_id = p.patient_id) AS photoCount,
           IFNULL(ds.cached_photo_count, 0) AS cachedPhotoCount
    FROM patients p
    LEFT JOIN device_storage ds ON ds.device_id = p.device_id
  `).all() as any[]
  const admin = c.get('admin') as Admin | undefined
  if (admin && admin.role !== 'site') return c.json({ patients: patients.filter(p => admin.patients.includes(p.patientId)) })
  return c.json({ patients })
})

// Admin management (site admins only; patient admins never reach these routes).
app.get('/webhook/admin/admins', (c) => {
  const rows = db.prepare(`SELECT email, role, patient_ids AS patientIds, name, contact_id AS contactId, created_at AS createdAt, last_seen AS lastSeen FROM admins ORDER BY role DESC, email`).all() as any[]
  return c.json({ admins: rows.map(r => ({ ...r, patientIds: JSON.parse(r.patientIds || '[]') })) })
})
app.put('/webhook/admin/admins', async (c) => {
  const b = await c.req.json().catch(() => ({} as any))
  const email = String(b.email || '').trim().toLowerCase()
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return c.json({ error: 'valid email required' }, 400)
  if (!['site', 'patient'].includes(b.role)) return c.json({ error: "role must be 'site' or 'patient'" }, 400)
  const ids: string[] = Array.isArray(b.patientIds) ? b.patientIds.filter((x: unknown) => typeof x === 'string') : []
  for (const id of ids) if (!db.prepare(`SELECT 1 FROM patients WHERE patient_id = ?`).get(id)) return c.json({ error: `unknown patient ${id}` }, 400)
  const contactId = typeof b.contactId === 'string' && b.contactId ? b.contactId : null
  if (contactId && !db.prepare(`SELECT 1 FROM contacts WHERE contact_id = ?`).get(contactId)) return c.json({ error: 'unknown contact' }, 400)
  const me = c.get('admin') as Admin | undefined
  if (me?.email === email && b.role !== 'site') return c.json({ error: "You can't demote yourself" }, 400)
  db.prepare(`INSERT INTO admins (email, role, patient_ids, name, contact_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(email) DO UPDATE SET role = excluded.role, patient_ids = excluded.patient_ids, name = COALESCE(excluded.name, admins.name), contact_id = excluded.contact_id`)
    .run(email, b.role, JSON.stringify(ids), b.name || null, contactId, Date.now())
  console.log(`[admin] ${me?.email} set ${email} = ${b.role} ${JSON.stringify(ids)}`)
  return c.json({ success: true })
})
app.delete('/webhook/admin/admins', (c) => {
  const email = (c.req.query('email') || '').toLowerCase()
  const me = c.get('admin') as Admin | undefined
  if (me?.email?.toLowerCase() === email) return c.json({ error: "You can't remove yourself" }, 400)
  const r = db.prepare(`DELETE FROM admins WHERE email = ?`).run(email)
  console.log(`[admin] ${me?.email} removed ${email}`)
  return c.json({ success: r.changes > 0 })
})

// One-time code to enroll a new or reset tablet (site admins). Valid 30 minutes.
app.post('/webhook/admin/kiosk-enroll-code', (c) => {
  db.prepare(`DELETE FROM kiosk_enroll_codes WHERE expires_at < ?`).run(Date.now())
  const code = String(crypto.randomInt(0, 100_000_000)).padStart(8, '0')
  const expiresAt = Date.now() + 30 * 60_000
  db.prepare(`INSERT INTO kiosk_enroll_codes (code, expires_at) VALUES (?, ?)`).run(code, expiresAt)
  return c.json({ code, expiresAt })
})
app.get('/webhook/admin/kiosk-tokens', (c) => c.json({ tokens: db.prepare(`SELECT device_id AS deviceId, created_at AS createdAt, last_seen AS lastSeen FROM kiosk_tokens`).all() }))

// Who is signed in, for the admin UI to show/hide site-only parts.
app.get('/webhook/admin/me', (c) => {
  const a = c.get('admin') as Admin | undefined
  return c.json({ email: a?.email || null, role: a?.role || 'site', patients: a?.patients || [] })
})

app.post('/webhook/admin/patients/create', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const name = body.name as string | undefined
  if (!name) return c.json({ success: false, error: 'name is required' }, 400)

  const patientId = uuidv4()
  const createdAt = new Date().toISOString()
  db.prepare(`INSERT INTO patients (patient_id, name, status, created_at) VALUES (?, ?, 'active', ?)`).run(patientId, name, createdAt)
  return c.json({ patientId, name, status: 'active', createdAt })
})

// Family calls nobody answered, one card per person, shown with the call-back requests (tablet sync
// and admin). A call counts once the caller gave up (declined = 1 is set by the caller's cancel) or it
// stopped ringing (90 s).
function missedCallCards(patientId: string): Record<string, unknown>[] {
  return db.prepare(`
    SELECT 'missed:' || ic.contact_id AS requestId, ic.contact_id AS contactId, c.name,
           NULLIF(c.profile_photo_url, '') AS profilePhotoUrl,
           MAX(ic.created_at) AS createdAt, COUNT(*) AS missedCount, 1 AS missed
    FROM incoming_calls ic
    JOIN contacts c ON c.contact_id = ic.contact_id
    WHERE ic.patient_id = ? AND ic.answered = 0 AND ic.missed_seen = 0 AND ic.call_id NOT LIKE 'wake-%'
      AND ic.created_at > ? AND (ic.declined = 1 OR ic.created_at < ?)
    GROUP BY ic.contact_id ORDER BY createdAt
  `).all(patientId, Date.now() - 7 * 86_400_000, Date.now() - 90_000) as Record<string, unknown>[]
}

app.get('/webhook/admin/patients/get', (c) => {
  const patientId = c.req.query('patientId')
  if (!patientId) return c.json({ success: false, error: 'patientId required' }, 400)

  const p = db.prepare(`
    SELECT p.patient_id AS patientId, p.name, p.status, NULLIF(p.device_id, '') AS deviceId, p.created_at AS createdAt,
           NULLIF(p.profile_photo_url, '') AS profilePhotoUrl,
           IFNULL(ds.cached_photo_count, 0) AS cachedPhotoCount
    FROM patients p
    LEFT JOIN device_storage ds ON ds.device_id = p.device_id
    WHERE p.patient_id = ?
  `).get(patientId) as Record<string, unknown> | undefined
  if (!p) return c.json({ patientId: null })

  const contacts = db.prepare(`
    SELECT c.contact_id AS contactId, c.patient_id AS patientId, c.name,
           NULLIF(c.profile_photo_url, '') AS profilePhotoUrl,
           c.call_type AS callType, NULLIF(c.color, '') AS color,
           c.sort_order AS "order",
           COUNT(fd.device_id) AS deviceCount,
           (SELECT a.role FROM admins a WHERE a.contact_id = c.contact_id LIMIT 1) AS adminRole
    FROM contacts c
    LEFT JOIN family_devices fd ON fd.contact_id = c.contact_id
    WHERE c.patient_id = ? GROUP BY c.contact_id ORDER BY c.sort_order
  `).all(patientId)

  const photos = db.prepare(`
    SELECT photo_id AS photoId, url, NULLIF(thumbnail_url, '') AS thumbnailUrl,
           NULLIF(caption, '') AS caption, sort_order AS "order"
    FROM photos WHERE patient_id = ? ORDER BY sort_order
  `).all(patientId)

  const callRequests = db.prepare(`
    SELECT cr.request_id AS requestId, cr.contact_id AS contactId, c.name,
           NULLIF(c.profile_photo_url, '') AS profilePhotoUrl,
           cr.created_at AS createdAt, cr.room_name AS roomName
    FROM call_requests cr
    JOIN contacts c ON c.contact_id = cr.contact_id
    WHERE cr.patient_id = ? AND cr.dismissed = 0
    ORDER BY cr.created_at
  `).all(patientId) as Record<string, unknown>[]

  callRequests.push(...missedCallCards(patientId))

  const settingsRow = db.prepare(`SELECT * FROM kiosk_settings WHERE patient_id = ?`).get(patientId) as Record<string, unknown> | undefined
  const settings = {
    slideInterval:   (settingsRow?.slide_interval   ?? 8)  as number,
    resumeDelay:     (settingsRow?.resume_delay      ?? 3)  as number,
    nightStart:      (settingsRow?.night_start       ?? 21) as number,
    nightEnd:        (settingsRow?.night_end         ?? 7)  as number,
    nightBrightness: (settingsRow?.night_brightness  ?? 25) as number,
    nightEnabled:    ((settingsRow?.night_enabled    ?? 1) as number) === 1,
    kenBurns:        ((settingsRow?.ken_burns        ?? 1) as number) === 1,
  }

  return c.json({ ...p, contacts, photos, callRequests, settings })
})

app.put('/webhook/admin/patients/update', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const patientId = body.patientId as string | undefined
  if (!patientId) return c.json({ success: false, error: 'patientId required' }, 400)

  if (!db.prepare(`SELECT patient_id FROM patients WHERE patient_id = ?`).get(patientId))
    return c.json({ success: false, error: 'Patient not found' }, 404)

  if (body.name)     db.prepare(`UPDATE patients SET name      = ? WHERE patient_id = ?`).run(body.name, patientId)
  if (body.status)   db.prepare(`UPDATE patients SET status    = ? WHERE patient_id = ?`).run(body.status, patientId)
  if (body.deviceId !== undefined) db.prepare(`UPDATE patients SET device_id = ? WHERE patient_id = ?`).run(body.deviceId || null, patientId)
  if (body.profilePhotoUrl !== undefined) db.prepare(`UPDATE patients SET profile_photo_url = ? WHERE patient_id = ?`).run(body.profilePhotoUrl || '', patientId)

  const updated = db.prepare(`
    SELECT patient_id AS patientId, name, status, NULLIF(device_id, '') AS deviceId, created_at AS createdAt,
           NULLIF(profile_photo_url, '') AS profilePhotoUrl
    FROM patients WHERE patient_id = ?
  `).get(patientId)
  return c.json(updated)
})

app.delete('/webhook/admin/patients/delete', (c) => {
  const patientId = c.req.query('patientId')
  if (!patientId) return c.json({ success: false, error: 'patientId required' }, 400)

  if (!db.prepare(`SELECT patient_id FROM patients WHERE patient_id = ?`).get(patientId))
    return c.json({ success: false, error: 'Patient not found' }, 404)

  db.transaction(() => {
    forgetPatient(db, patientId)
    db.prepare(`DELETE FROM call_requests   WHERE patient_id = ?`).run(patientId)
    db.prepare(`DELETE FROM kiosk_settings  WHERE patient_id = ?`).run(patientId)
    db.prepare(`DELETE FROM contacts        WHERE patient_id = ?`).run(patientId)
    db.prepare(`DELETE FROM photos          WHERE patient_id = ?`).run(patientId)
    db.prepare(`DELETE FROM pending_uploads WHERE patient_id = ?`).run(patientId)
    db.prepare(`DELETE FROM active_rooms    WHERE patient_id = ?`).run(patientId)
    db.prepare(`DELETE FROM patients        WHERE patient_id = ?`).run(patientId)
  })()

  return c.json({ success: true })
})

// ============================================================
// CONTACTS
// ============================================================

app.get('/webhook/admin/contacts/list', (c) => {
  const patientId = c.req.query('patientId')
  if (!patientId) return c.json({ success: false, error: 'patientId required' }, 400)

  const contacts = db.prepare(`
    SELECT c.contact_id AS contactId, c.patient_id AS patientId, c.name,
           NULLIF(c.profile_photo_url, '') AS profilePhotoUrl,
           c.call_type AS callType, NULLIF(c.color, '') AS color,
           c.sort_order AS "order",
           COUNT(fd.device_id) AS deviceCount,
           (SELECT a.role FROM admins a WHERE a.contact_id = c.contact_id LIMIT 1) AS adminRole
    FROM contacts c
    LEFT JOIN family_devices fd ON fd.contact_id = c.contact_id
    WHERE c.patient_id = ? GROUP BY c.contact_id ORDER BY c.sort_order
  `).all(patientId)
  return c.json({ contacts })
})

app.post('/webhook/admin/contacts/create', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const patientId      = (c.req.query('patientId') || body.patientId) as string | undefined
  const name           = body.name           as string | undefined
  const profilePhotoUrl= (body.profilePhotoUrl as string | undefined) || ''

  if (!patientId || !name)
    return c.json({ success: false, error: 'patientId and name are required' }, 400)

  if (!db.prepare(`SELECT patient_id FROM patients WHERE patient_id = ?`).get(patientId))
    return c.json({ success: false, error: 'Patient not found' }, 404)

  const count = (db.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE patient_id = ?`).get(patientId) as { n: number }).n
  if (count >= 10) return c.json({ success: false, error: 'Maximum 10 contacts allowed' }, 400)

  const contactId = uuidv4()
  db.prepare(`
    INSERT INTO contacts (contact_id, patient_id, name, whatsapp_number, profile_photo_url, sort_order)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(contactId, patientId, name, '', profilePhotoUrl, count)

  return c.json({ contactId, name, profilePhotoUrl: profilePhotoUrl || null, order: count })
})

app.put('/webhook/admin/contacts/update', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const contactId = body.contactId as string | undefined
  if (!contactId) return c.json({ success: false, error: 'contactId required' }, 400)

  if (!db.prepare(`SELECT contact_id FROM contacts WHERE contact_id = ?`).get(contactId))
    return c.json({ success: false, error: 'Contact not found' }, 404)

  if (body.name)                          db.prepare(`UPDATE contacts SET name              = ? WHERE contact_id = ?`).run(body.name,           contactId)
  if (body.whatsappNumber)                db.prepare(`UPDATE contacts SET whatsapp_number   = ? WHERE contact_id = ?`).run(body.whatsappNumber,  contactId)
  if (body.callType)                      db.prepare(`UPDATE contacts SET call_type         = ? WHERE contact_id = ?`).run(body.callType,        contactId)
  if (body.profilePhotoUrl !== undefined) db.prepare(`UPDATE contacts SET profile_photo_url = ? WHERE contact_id = ?`).run(body.profilePhotoUrl || '', contactId)
  if (body.color !== undefined)           db.prepare(`UPDATE contacts SET color             = ? WHERE contact_id = ?`).run(body.color || '',      contactId)

  const updated = db.prepare(`
    SELECT c.contact_id AS contactId, c.patient_id AS patientId, c.name,
           NULLIF(c.profile_photo_url, '') AS profilePhotoUrl,
           c.call_type AS callType, NULLIF(c.color, '') AS color,
           c.sort_order AS "order",
           COUNT(fd.device_id) AS deviceCount,
           (SELECT a.role FROM admins a WHERE a.contact_id = c.contact_id LIMIT 1) AS adminRole
    FROM contacts c
    LEFT JOIN family_devices fd ON fd.contact_id = c.contact_id
    WHERE c.contact_id = ? GROUP BY c.contact_id
  `).get(contactId)
  return c.json(updated)
})

app.delete('/webhook/admin/contacts/delete', (c) => {
  const contactId = c.req.query('contactId')
  if (!contactId) return c.json({ success: false, error: 'contactId required' }, 400)

  const ct = db.prepare(`SELECT patient_id FROM contacts WHERE contact_id = ?`).get(contactId) as { patient_id: string } | undefined
  if (!ct) return c.json({ success: false, error: 'Contact not found' }, 404)

  db.prepare(`DELETE FROM contacts WHERE contact_id = ?`).run(contactId)
  forgetContact(db, contactId)

  // Re-sequence sort_order
  const remaining = db.prepare(`SELECT contact_id FROM contacts WHERE patient_id = ? ORDER BY sort_order`).all(ct.patient_id) as { contact_id: string }[]
  const reorder   = db.prepare(`UPDATE contacts SET sort_order = ? WHERE contact_id = ?`)
  db.transaction(() => { remaining.forEach((r, i) => reorder.run(i, r.contact_id)) })()

  return c.json({ success: true })
})

app.put('/webhook/admin/contacts/order', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const patientId  = body.patientId  as string | undefined
  const contactIds = body.contactIds as string[] | undefined
  if (!patientId || !Array.isArray(contactIds))
    return c.json({ success: false, error: 'patientId and contactIds[] required' }, 400)

  const reorder = db.prepare(`UPDATE contacts SET sort_order = ? WHERE contact_id = ? AND patient_id = ?`)
  db.transaction(() => { contactIds.forEach((cid, i) => reorder.run(i, cid, patientId)) })()

  return c.json({ success: true })
})

app.post('/webhook/admin/contacts/upload-photo-url', async (c) => {
  const body        = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const contentType = (body.contentType as string) || 'image/jpeg'
  const filename    = (body.filename    as string) || 'photo.jpg'

  if (!R2_BUCKET) return c.json({ error: 'R2 not configured' }, 503)

  const ext       = (filename.split('.').pop() || 'jpg').toLowerCase()
  const key       = `photos/contact-${uuidv4()}.${ext}`
  const cmd       = new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: contentType })
  const uploadUrl = await getSignedUrl(s3, cmd, { expiresIn: 3600 })
  const publicUrl = `${R2_PUBLIC_URL}/${key}`

  return c.json({ uploadUrl, publicUrl })
})

app.post('/webhook/admin/patients/upload-avatar-url', async (c) => {
  const body        = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const contentType = (body.contentType as string) || 'image/jpeg'
  const filename    = (body.filename    as string) || 'photo.jpg'

  if (!R2_BUCKET) return c.json({ error: 'R2 not configured' }, 503)

  const ext       = (filename.split('.').pop() || 'jpg').toLowerCase()
  const key       = `photos/patient-avatar-${uuidv4()}.${ext}`
  const cmd       = new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: contentType })
  const uploadUrl = await getSignedUrl(s3, cmd, { expiresIn: 3600 })
  const publicUrl = `${R2_PUBLIC_URL}/${key}`

  return c.json({ uploadUrl, publicUrl })
})

// ============================================================
// PHOTOS
// ============================================================

app.get('/webhook/admin/photos/list', (c) => {
  const patientId = c.req.query('patientId')
  if (!patientId) return c.json({ success: false, error: 'patientId required' }, 400)

  const photos = db.prepare(`
    SELECT photo_id AS photoId, url, NULLIF(thumbnail_url, '') AS thumbnailUrl,
           NULLIF(caption, '') AS caption, sort_order AS "order"
    FROM photos WHERE patient_id = ? ORDER BY sort_order
  `).all(patientId)
  return c.json({ photos })
})

app.post('/webhook/admin/photos/upload-url', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const patientId   = body.patientId   as string | undefined
  const contentType = (body.contentType as string | undefined) || 'image/webp'
  if (!patientId) return c.json({ success: false, error: 'patientId required' }, 400)
  if (!R2_BUCKET) return c.json({ error: 'R2 not configured' }, 503)

  const photoId        = uuidv4()
  const key            = `patients/${patientId}/${photoId}/photo.webp`
  const thumbKey       = `patients/${patientId}/${photoId}/thumb.webp`
  const publicUrl      = `${R2_PUBLIC_URL}/${key}`
  const thumbPublicUrl = `${R2_PUBLIC_URL}/${thumbKey}`

  db.prepare(`INSERT INTO pending_uploads (photo_id, patient_id, s3_key, public_url, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(photoId, patientId, key, publicUrl, Date.now())

  const [uploadUrl, thumbUploadUrl] = await Promise.all([
    getSignedUrl(s3, new PutObjectCommand({ Bucket: R2_BUCKET, Key: key,      ContentType: contentType }),   { expiresIn: 3600 }),
    getSignedUrl(s3, new PutObjectCommand({ Bucket: R2_BUCKET, Key: thumbKey, ContentType: 'image/webp' }), { expiresIn: 3600 }),
  ])

  return c.json({ photoId, uploadUrl, publicUrl, thumbUploadUrl, thumbPublicUrl })
})

app.post('/webhook/admin/photos/confirm', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const patientId = body.patientId as string | undefined
  const photoId   = body.photoId   as string | undefined
  if (!patientId || !photoId) return c.json({ success: false, error: 'patientId and photoId required' }, 400)

  const pending  = db.prepare(`SELECT public_url FROM pending_uploads WHERE photo_id = ?`).get(photoId) as { public_url: string } | undefined
  // URLs are always server-derived; client-supplied url/thumbnailUrl are ignored so they can't
  // point later deletes/fetches at arbitrary R2 keys or hosts.
  const url      = pending?.public_url || `${R2_PUBLIC_URL}/patients/${patientId}/${photoId}/photo.webp`
  if (pending) db.prepare(`DELETE FROM pending_uploads WHERE photo_id = ?`).run(photoId)

  const thumbUrl = `${R2_PUBLIC_URL}/patients/${patientId}/${photoId}/thumb.webp`
  const order    = (db.prepare(`SELECT COUNT(*) AS n FROM photos WHERE patient_id = ?`).get(patientId) as { n: number }).n
  db.prepare(`INSERT INTO photos (photo_id, patient_id, url, thumbnail_url, sort_order) VALUES (?, ?, ?, ?, ?)`)
    .run(photoId, patientId, url, thumbUrl, order)

  return c.json({ photoId, url, thumbnailUrl: thumbUrl, order })
})

app.delete('/webhook/admin/photos/delete', async (c) => {
  const photoId = c.req.query('photoId')
  if (!photoId) return c.json({ success: false, error: 'photoId required' }, 400)

  const ph = db.prepare(`SELECT patient_id, url, thumbnail_url FROM photos WHERE photo_id = ?`).get(photoId) as { patient_id: string; url: string; thumbnail_url: string } | undefined
  if (!ph) return c.json({ success: false, error: 'Photo not found' }, 404)

  if (R2_BUCKET) {
    const keys = [ph.url, ph.thumbnail_url]
      .map(u => r2KeyFromUrl(u, [`patients/${ph.patient_id}/`]))
      .filter((k): k is string => !!k)
    for (const key of keys) {
      try { await s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key })) }
      catch (err) { console.error('[r2] delete error:', err) }
    }
  }

  db.prepare(`DELETE FROM photos WHERE photo_id = ?`).run(photoId)

  const remaining = db.prepare(`SELECT photo_id FROM photos WHERE patient_id = ? ORDER BY sort_order`).all(ph.patient_id) as { photo_id: string }[]
  const reorder   = db.prepare(`UPDATE photos SET sort_order = ? WHERE photo_id = ?`)
  db.transaction(() => { remaining.forEach((r, i) => reorder.run(i, r.photo_id)) })()

  return c.json({ success: true })
})

app.put('/webhook/admin/photos/order', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const patientId = body.patientId as string | undefined
  const photoIds  = body.photoIds  as string[] | undefined
  if (!patientId || !Array.isArray(photoIds))
    return c.json({ success: false, error: 'patientId and photoIds[] required' }, 400)

  const reorder = db.prepare(`UPDATE photos SET sort_order = ? WHERE photo_id = ? AND patient_id = ?`)
  db.transaction(() => { photoIds.forEach((pid, i) => reorder.run(i, pid, patientId)) })()

  return c.json({ success: true })
})

app.put('/webhook/admin/photos/caption', async (c) => {
  const body    = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const photoId = body.photoId as string | undefined
  const caption = (body.caption as string | undefined) ?? ''
  if (!photoId) return c.json({ error: 'photoId required' }, 400)

  const result = db.prepare(`UPDATE photos SET caption = ? WHERE photo_id = ?`).run(caption, photoId)
  if (result.changes === 0) return c.json({ error: 'Photo not found' }, 404)
  return c.json({ photoId, caption: caption || null })
})

// One-shot migration: creates thumbnails for every photo that doesn't have one yet.
// Downloads the original from its public URL, resizes to 600px WebP, uploads to R2.
app.post('/webhook/admin/photos/migrate-thumbnails', async (c) => {
  if (!R2_BUCKET) return c.json({ error: 'R2 not configured' }, 503)

  const photos = db.prepare(`
    SELECT photo_id AS photoId, patient_id AS patientId, url
    FROM photos WHERE thumbnail_url = '' ORDER BY sort_order
  `).all() as { photoId: string; patientId: string; url: string }[]

  if (photos.length === 0) return c.json({ total: 0, ok: 0, failed: 0, results: [] })

  const { default: sharp } = await import('sharp')
  const results: { photoId: string; ok: boolean; thumbUrl?: string; error?: string }[] = []

  for (const photo of photos) {
    try {
      if (!r2KeyFromUrl(photo.url, ['patients/'])) throw new Error('photo url is not on the R2 public host')
      const resp = await fetch(photo.url)
      if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${photo.url}`)
      const buf = Buffer.from(await resp.arrayBuffer())

      const thumbBuf = await sharp(buf)
        .resize(600, 600, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 75 })
        .toBuffer()

      const thumbKey = `patients/${photo.patientId}/${photo.photoId}/thumb.webp`
      const thumbUrl = `${R2_PUBLIC_URL}/${thumbKey}`

      await s3.send(new PutObjectCommand({
        Bucket:      R2_BUCKET,
        Key:         thumbKey,
        Body:        thumbBuf,
        ContentType: 'image/webp',
      }))

      db.prepare(`UPDATE photos SET thumbnail_url = ? WHERE photo_id = ?`).run(thumbUrl, photo.photoId)
      results.push({ photoId: photo.photoId, ok: true, thumbUrl })
    } catch (err) {
      results.push({ photoId: photo.photoId, ok: false, error: String(err) })
    }
  }

  const ok     = results.filter(r => r.ok).length
  const failed = results.filter(r => !r.ok).length
  return c.json({ total: photos.length, ok, failed, results })
})

// ============================================================
// TABLET
// ============================================================

app.post('/webhook/tablet/register', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const deviceId = body.deviceId as string | undefined
  if (!deviceId) return c.json({ success: false, error: 'deviceId required' }, 400)
  // Registration just acknowledges the device ID; pairing to a patient happens via admin UI
  return c.json({ success: true })
})

app.get('/webhook/tablet/:deviceId/sync', (c) => {
  const deviceId = c.req.param('deviceId')

  const p = db.prepare(`
    SELECT patient_id AS patientId, name, status
    FROM patients WHERE device_id = ?
  `).get(deviceId) as { patientId: string; name: string; status: string } | undefined
  if (!p) return c.json({ success: false, error: 'Device not paired' }, 404)
  markSynced(db, deviceId)

  const contacts = db.prepare(`
    SELECT contact_id AS contactId, name, whatsapp_number AS whatsappNumber,
           call_type AS callType, NULLIF(profile_photo_url, '') AS profilePhotoUrl,
           NULLIF(color, '') AS color, sort_order AS "order",
           -- 'yes' = at least one phone that can ring, 'stale' = paired but every phone's push is dead, 'none' = no app paired
           CASE
             WHEN NOT EXISTS (SELECT 1 FROM family_devices fd WHERE fd.contact_id = contacts.contact_id) THEN 'none'
             WHEN EXISTS (SELECT 1 FROM family_devices fd WHERE fd.contact_id = contacts.contact_id
                          AND (COALESCE(fd.fcm_token, '') != '' OR fd.push_subscription IS NOT NULL)
                          AND NOT ${DEAD_PUSH_SQL.replace(/last_push_result/g, 'fd.last_push_result')}) THEN 'yes'
             ELSE 'stale'
           END AS reachable
    FROM contacts WHERE patient_id = ? ORDER BY sort_order
  `).all(p.patientId)

  const photos = db.prepare(`
    SELECT photo_id AS photoId, url, NULLIF(thumbnail_url, '') AS thumbnailUrl,
           NULLIF(caption, '') AS caption, sort_order AS "order"
    FROM photos WHERE patient_id = ? ORDER BY sort_order
  `).all(p.patientId)

  const callRequests = db.prepare(`
    SELECT cr.request_id AS requestId, cr.contact_id AS contactId, c.name,
           NULLIF(c.profile_photo_url, '') AS profilePhotoUrl,
           cr.created_at AS createdAt
    FROM call_requests cr
    JOIN contacts c ON c.contact_id = cr.contact_id
    WHERE cr.patient_id = ? AND cr.dismissed = 0
    ORDER BY cr.created_at
  `).all(p.patientId) as Record<string, unknown>[]
  callRequests.push(...missedCallCards(p.patientId))

  const settingsRow = db.prepare(`SELECT * FROM kiosk_settings WHERE patient_id = ?`).get(p.patientId) as Record<string, unknown> | undefined
  const settings = {
    slideInterval:     (settingsRow?.slide_interval      ?? 8)  as number,
    resumeDelay:       (settingsRow?.resume_delay         ?? 3)  as number,
    nightStart:        (settingsRow?.night_start          ?? 21) as number,
    nightEnd:          (settingsRow?.night_end            ?? 7)  as number,
    nightBrightness:   (settingsRow?.night_brightness     ?? 25) as number,
    nightEnabled:      ((settingsRow?.night_enabled       ?? 1) as number) === 1,
    kenBurns:          ((settingsRow?.ken_burns           ?? 1) as number) === 1,
    unlockPin:         (settingsRow?.unlock_pin           ?? '1234') as string,
    restartHour:       (settingsRow?.restart_hour         ?? -1)  as number,
    ringtone:          (settingsRow?.ringtone             ?? 'digital') as string,
    ringVolume:        (settingsRow?.ring_volume          ?? 80)  as number,
    screenTimeoutMs:   (settingsRow?.screen_timeout_ms    ?? 60000) as number,
    timezone:          (settingsRow?.timezone             ?? '') as string,
    fontScale:         (settingsRow?.font_scale           ?? 1.0) as number,
    orientation:       (settingsRow?.orientation          ?? 'landscape') as string,
    btDeviceAddress:   (settingsRow?.bt_device_address    ?? '') as string,
    accessibilityMode: ((settingsRow?.accessibility_mode  ?? 0) as number) === 1,
  }

  // Consume any pending one-shot command (delete-on-read); parse JSON if structured
  const cmdRow = db.prepare(`SELECT command FROM tablet_commands WHERE device_id = ?`).get(deviceId) as { command: string } | undefined
  if (cmdRow) db.prepare(`DELETE FROM tablet_commands WHERE device_id = ?`).run(deviceId)
  let command: unknown = cmdRow?.command ?? null
  if (command && typeof command === 'string') {
    try { command = JSON.parse(command) } catch {}
  }

  return c.json({ ...p, contacts, photos, callRequests, settings, command })
})

// Send a one-shot command to a tablet.
// Legacy string commands: "reload" | "reset"
// Structured object commands: { type: "restart" } | { type: "set-brightness", level: 0.7 }
//   | { type: "wifi-add", ssid, password, security } | { type: "clear-cache" }
app.post('/webhook/admin/tablet/:deviceId/command', async (c) => {
  const deviceId = c.req.param('deviceId')
  const body     = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const rawCmd   = body.command

  if (rawCmd === undefined) return c.json({ error: 'command required' }, 400)

  const stored = typeof rawCmd === 'string' ? rawCmd : JSON.stringify(rawCmd)

  db.prepare(`
    INSERT INTO tablet_commands (device_id, command) VALUES (?, ?)
    ON CONFLICT(device_id) DO UPDATE SET command = excluded.command
  `).run(deviceId, stored)

  return c.json({ queued: true, deviceId, command: rawCmd })
})

// Admin: wake a crashed tablet by spoofing an incoming call
app.post('/webhook/admin/tablet/:deviceId/wake', async (c) => {
  const deviceId = c.req.param('deviceId')
  const p = db.prepare(`SELECT patient_id FROM patients WHERE device_id = ?`).get(deviceId) as { patient_id: string } | undefined
  if (!p) return c.json({ error: 'Device not paired to a patient' }, 404)

  // Find any contact to attach the fake call to (so the tablet's INNER JOIN succeeds)
  const contact = db.prepare(`SELECT contact_id FROM contacts WHERE patient_id = ? LIMIT 1`).get(p.patient_id) as { contact_id: string } | undefined
  if (!contact) return c.json({ error: 'Patient has no contacts to spoof a call from' }, 400)

  const callId = `wake-${Date.now()}`
  db.prepare(`
    INSERT INTO incoming_calls (call_id, patient_id, contact_id, room_name, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(callId, p.patient_id, contact.contact_id, 'dummy-room', Date.now())

  return c.json({ success: true, callId, message: "Tablet screen will wake up within 3 seconds" })
})

// ============================================================
// CALL REQUESTS
// ============================================================

// Admin: queue a "call me back" request from a specific contact
app.post('/webhook/admin/patients/:patientId/call-request', async (c) => {
  const patientId = c.req.param('patientId')
  const body      = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const contactId = body.contactId as string | undefined
  if (!contactId) return c.json({ error: 'contactId required' }, 400)

  if (!db.prepare(`SELECT patient_id FROM patients WHERE patient_id = ?`).get(patientId))
    return c.json({ error: 'Patient not found' }, 404)
  if (!db.prepare(`SELECT contact_id FROM contacts WHERE contact_id = ? AND patient_id = ?`).get(contactId, patientId))
    return c.json({ error: 'Contact not found for this patient' }, 404)

  const requestId = uuidv4()
  const now       = Date.now()
  db.prepare(`INSERT INTO call_requests (request_id, patient_id, contact_id, created_at) VALUES (?, ?, ?, ?)`)
    .run(requestId, patientId, contactId, now)

  return c.json({ requestId, contactId, createdAt: now })
})

// Admin: cancel a pending call request
app.delete('/webhook/admin/call-request/:requestId', (c) => {
  const requestId = c.req.param('requestId')
  const result = db.prepare(`UPDATE call_requests SET dismissed = 1 WHERE request_id = ? AND dismissed = 0`).run(requestId)
  if (result.changes === 0) return c.json({ error: 'Request not found or already dismissed' }, 404)
  return c.json({ success: true })
})

// Tablet: dismiss a call request (patient tapped "Maybe later" or called)
app.post('/webhook/tablet/dismiss-call-request/:requestId', (c) => {
  const requestId = c.req.param('requestId')
  if (requestId.startsWith('missed:')) {
    db.prepare(`UPDATE incoming_calls SET missed_seen = 1 WHERE contact_id = ? AND missed_seen = 0`).run(requestId.slice(7))
    return c.json({ success: true })
  }
  db.prepare(`UPDATE call_requests SET dismissed = 1 WHERE request_id = ?`).run(requestId)
  return c.json({ success: true })
})

initAlerts(db)
registerAlertRoutes(app, db)
initCallTelemetry(db)
registerCallTelemetryRoutes(app, db)

function familyJoinUrl(roomName: string, contactName: string, patientName: string): string {
  return `${process.env.FAMILY_APP_URL || 'https://family-call.example.com'}?room=${roomName}&contact=${encodeURIComponent(contactName)}&patient=${encodeURIComponent(patientName)}&caller=1`
}
registerFamilyGroupRoutes(app, db, {
  verifyDeviceToken,
  sendPush: async (token, payload) => { if (FCM_SERVICE_ACCOUNT) await sendFcmNotification(token, payload) },
  recordPush: (deviceId, err) => recordPushResult(deviceId, err === undefined ? 'delivered' : pushResultFrom(err)),
  joinUrl: familyJoinUrl,
  countCall: () => inc('family_calls_total', { from: 'family' }),
})

// ============================================================
// KIOSK SETTINGS
// ============================================================

// Admin: get settings for a patient (returns defaults if not set)
app.get('/webhook/admin/patients/:patientId/settings', (c) => {
  const patientId  = c.req.param('patientId')
  if (!db.prepare(`SELECT patient_id FROM patients WHERE patient_id = ?`).get(patientId))
    return c.json({ error: 'Patient not found' }, 404)
  const settingsRow = db.prepare(`SELECT * FROM kiosk_settings WHERE patient_id = ?`).get(patientId) as Record<string, unknown> | undefined
  return c.json({
    slideInterval:     (settingsRow?.slide_interval      ?? 8)  as number,
    resumeDelay:       (settingsRow?.resume_delay         ?? 3)  as number,
    nightStart:        (settingsRow?.night_start          ?? 21) as number,
    nightEnd:          (settingsRow?.night_end            ?? 7)  as number,
    nightBrightness:   (settingsRow?.night_brightness     ?? 25) as number,
    nightEnabled:      ((settingsRow?.night_enabled       ?? 1) as number) === 1,
    kenBurns:          ((settingsRow?.ken_burns           ?? 1) as number) === 1,
    unlockPin:         (settingsRow?.unlock_pin           ?? '1234') as string,
    restartHour:       (settingsRow?.restart_hour         ?? -1)  as number,
    ringtone:          (settingsRow?.ringtone             ?? 'digital') as string,
    ringVolume:        (settingsRow?.ring_volume          ?? 80)  as number,
    screenTimeoutMs:   (settingsRow?.screen_timeout_ms    ?? 60000) as number,
    timezone:          (settingsRow?.timezone             ?? '') as string,
    fontScale:         (settingsRow?.font_scale           ?? 1.0) as number,
    orientation:       (settingsRow?.orientation          ?? 'landscape') as string,
    btDeviceAddress:   (settingsRow?.bt_device_address    ?? '') as string,
    accessibilityMode: ((settingsRow?.accessibility_mode  ?? 0) as number) === 1,
  })
})

// Admin: update settings for a patient
app.put('/webhook/admin/patients/:patientId/settings', async (c) => {
  const patientId = c.req.param('patientId')
  const body      = await c.req.json().catch(() => ({} as Record<string, unknown>))

  if (!db.prepare(`SELECT patient_id FROM patients WHERE patient_id = ?`).get(patientId))
    return c.json({ error: 'Patient not found' }, 404)

  const ringtone = (() => {
    const v = body.ringtone as string
    if (!v) return 'digital'
    if (['digital', 'classic', 'gentle'].includes(v)) return v
    if (/^(content|file):\/\//.test(v)) return v
    return 'digital'
  })()
  const orientation = ['landscape', 'portrait', 'auto'].includes(body.orientation as string)
    ? body.orientation : 'landscape'
  const fontScale   = Math.min(2.0, Math.max(0.8, Number(body.fontScale ?? 1.0) || 1.0))
  const ringVolume  = Math.min(100, Math.max(0, Number(body.ringVolume ?? 80) | 0))

  db.prepare(`
    INSERT INTO kiosk_settings (
      patient_id, slide_interval, resume_delay, night_start, night_end, night_brightness,
      night_enabled, ken_burns, unlock_pin, restart_hour, ringtone,
      ring_volume, screen_timeout_ms, timezone, font_scale, orientation, bt_device_address,
      accessibility_mode
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(patient_id) DO UPDATE SET
      slide_interval     = excluded.slide_interval,
      resume_delay       = excluded.resume_delay,
      night_start        = excluded.night_start,
      night_end          = excluded.night_end,
      night_brightness   = excluded.night_brightness,
      night_enabled      = excluded.night_enabled,
      ken_burns          = excluded.ken_burns,
      unlock_pin         = excluded.unlock_pin,
      restart_hour       = excluded.restart_hour,
      ringtone           = excluded.ringtone,
      ring_volume        = excluded.ring_volume,
      screen_timeout_ms  = excluded.screen_timeout_ms,
      timezone           = excluded.timezone,
      font_scale         = excluded.font_scale,
      orientation        = excluded.orientation,
      bt_device_address  = excluded.bt_device_address,
      accessibility_mode = excluded.accessibility_mode
  `).run(
    patientId,
    body.slideInterval      ?? 8,
    body.resumeDelay        ?? 3,
    body.nightStart         ?? 21,
    body.nightEnd           ?? 7,
    body.nightBrightness    ?? 25,
    body.nightEnabled       === false ? 0 : 1,
    body.kenBurns           === false ? 0 : 1,
    String(body.unlockPin   ?? '1234'),
    body.restartHour        ?? -1,
    ringtone,
    ringVolume,
    body.screenTimeoutMs    ?? 60000,
    String(body.timezone    ?? ''),
    fontScale,
    orientation,
    String(body.btDeviceAddress ?? ''),
    body.accessibilityMode  === true ? 1 : 0,
  )

  const settingsRow = db.prepare(`SELECT * FROM kiosk_settings WHERE patient_id = ?`).get(patientId) as Record<string, unknown>
  return c.json({
    slideInterval:     settingsRow.slide_interval     as number,
    resumeDelay:       settingsRow.resume_delay        as number,
    nightStart:        settingsRow.night_start         as number,
    nightEnd:          settingsRow.night_end           as number,
    nightBrightness:   settingsRow.night_brightness    as number,
    nightEnabled:      (settingsRow.night_enabled      as number) === 1,
    kenBurns:          (settingsRow.ken_burns          as number) === 1,
    unlockPin:         settingsRow.unlock_pin          as string,
    restartHour:       settingsRow.restart_hour        as number,
    ringtone:          settingsRow.ringtone            as string,
    ringVolume:        settingsRow.ring_volume         as number,
    screenTimeoutMs:   settingsRow.screen_timeout_ms   as number,
    timezone:          settingsRow.timezone            as string,
    fontScale:         settingsRow.font_scale          as number,
    orientation:       settingsRow.orientation         as string,
    btDeviceAddress:   settingsRow.bt_device_address   as string,
    accessibilityMode: (settingsRow.accessibility_mode as number) === 1,
  })
})

// ============================================================
// LIVEKIT CALLING
// ============================================================

function makeLivekitToken(roomName: string, identity: string, isPublisher: boolean, displayName: string) {
  const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
    identity,
    name: displayName,
    ttl: 3600, // 1 hour
  })
  at.addGrant({
    roomJoin:     true,
    room:         roomName,
    canPublish:   isPublisher,
    canSubscribe: true,
  })
  return at.toJwt()
}

// Kiosk: the patient taps a contact — create room, return kiosk token, notify family
app.post('/webhook/call/initiate', async (c) => {
  const body      = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const patientId = body.patientId as string
  const contactId = body.contactId as string

  if (!patientId || !contactId)
    return c.json({ error: 'patientId and contactId are required' }, 400)

  // Rate limit: one outgoing call per patient per 45 seconds
  const lastCall = callRateLimit.get(patientId) ?? 0
  if (Date.now() - lastCall < 45_000)
    return c.json({ error: 'Please wait before calling again' }, 429)
  callRateLimit.set(patientId, Date.now())

  const patient = db.prepare(`SELECT * FROM patients WHERE patient_id = ?`).get(patientId) as Record<string, string> | undefined
  const contact = db.prepare(`SELECT * FROM contacts WHERE contact_id = ? AND patient_id = ?`).get(contactId, patientId) as Record<string, string> | undefined

  if (!patient) return c.json({ error: 'Patient not found' }, 404)
  if (!contact) return c.json({ error: 'Contact not found' }, 404)

  db.prepare(`UPDATE incoming_calls SET missed_seen = 1 WHERE patient_id = ? AND contact_id = ? AND missed_seen = 0`).run(patientId, contactId)
  const roomName   = `call-${patientId}-${contactId}-${Date.now()}`
  inc('family_calls_total', { from: 'kiosk' })
  const kioskToken = await makeLivekitToken(roomName, `patient-${patientId}`, true, patient.name)

  db.prepare(`INSERT OR REPLACE INTO active_rooms (room_name, patient_id, started_at) VALUES (?, ?, ?)`)
    .run(roomName, patientId, Date.now())

  db.prepare(`INSERT OR IGNORE INTO room_invites (room_name, contact_id) VALUES (?, ?)`).run(roomName, contactId)

  // Notify all registered family devices for this contact
  const devices = db.prepare(`SELECT * FROM family_devices WHERE contact_id = ?`).all(contactId) as { device_id: string; device_token: string | null; fcm_token: string; platform: string; push_subscription: string | null }[]
  const baseJoinUrl = `${process.env.FAMILY_APP_URL || 'https://family-call.example.com'}?room=${roomName}&contact=${encodeURIComponent(contact.name)}&patient=${encodeURIComponent(patient.name)}`

  for (const device of devices) {
    if (device.platform === 'android' && FCM_SERVICE_ACCOUNT) {
      const joinUrl = `${baseJoinUrl}`
      void sendFcmNotification(device.fcm_token, {
        title: `${patient.name} wants to call`,
        body:  'Tap to answer',
        data:  { roomName, joinUrl, patientName: patient.name, contactName: contact.name },
      }).then(() => recordPushResult(device.device_id, 'delivered'))
        .catch(err => { console.error('[fcm] send failed:', err); recordPushResult(device.device_id, pushResultFrom(err)) })
    }
    if (device.platform === 'web' && device.push_subscription && VAPID_PUBLIC_KEY) {
      // deviceId only: the long-lived device token must not travel in a URL (history, logs)
      const joinUrl = `${baseJoinUrl}&deviceId=${encodeURIComponent(device.device_id)}`
      webpush.sendNotification(
        JSON.parse(device.push_subscription),
        JSON.stringify({ title: `${patient.name} wants to call`, body: 'Tap to answer', url: joinUrl })
      ).then(() => inc('family_push_total', { channel: 'webpush', result: 'ok' }))
       .catch(err => { inc('family_push_total', { channel: 'webpush', result: 'error' }); console.error('[webpush] send failed:', err) })
    }
  }

  return c.json({ roomName, token: await kioskToken, wsUrl: LIVEKIT_WS_URL })
})

// Phones that understand the call_cancelled push. Family APKs below v30 don't know the type and
// would ring again as if it were a new call, so they never get it.
const CALL_CANCELLED_MIN_APP = 30
function cancelPushDevices(contactId: string) {
  return db.prepare(`SELECT device_id, fcm_token FROM family_devices WHERE contact_id = ? AND platform = 'android' AND app_version >= ?`)
    .all(contactId, CALL_CANCELLED_MIN_APP) as { device_id: string; fcm_token: string }[]
}
function wasDeclined(roomName: string): boolean {
  return !!db.prepare(`SELECT 1 FROM call_events WHERE room_name = ? AND source = 'server' AND kind = 'declined'`).get(roomName)
}

// Kiosk: the patient's call rang out or they hung up before anyone answered. Stop the phones ringing
// and leave them a missed-call notification (family APK v30+; older ones keep their 60 s ring).
app.post('/webhook/call/unanswered', async (c) => {
  const body      = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const patientId = body.patientId as string
  const contactId = body.contactId as string
  const roomName  = body.roomName  as string
  if (!patientId || !contactId || !roomName?.startsWith(`call-${patientId}-${contactId}-`))
    return c.json({ error: 'patientId, contactId and matching roomName required' }, 400)
  const patient = db.prepare(`SELECT name FROM patients WHERE patient_id = ?`).get(patientId) as { name: string } | undefined
  if (!patient) return c.json({ error: 'Patient not found' }, 404)

  // Family tapped Decline: the server already ended the call, and it is not a missed call.
  if (wasDeclined(roomName)) return c.json({ success: true, declined: true, notified: 0 })

  inc('family_call_outcomes_total', { outcome: 'unanswered', by: 'kiosk' })
  const devices = cancelPushDevices(contactId)
  if (FCM_SERVICE_ACCOUNT) for (const d of devices) {
    if (!d.fcm_token) continue
    void sendFcmNotification(d.fcm_token, {
      title: `Missed call from ${patient.name}`, body: 'Tap to call back',
      data:  { type: 'call_cancelled', roomName, patientName: patient.name, missed: '1', at: String(Date.now()) },
    }).catch(err => console.error('[fcm] call_cancelled failed:', err))
  }
  try { await new RoomServiceClient(LIVEKIT_WS_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET).deleteRoom(roomName) } catch { /* already gone */ }
  db.prepare(`DELETE FROM active_rooms WHERE room_name = ?`).run(roomName)
  db.prepare(`DELETE FROM room_invites WHERE room_name = ?`).run(roomName)
  return c.json({ success: true, notified: devices.length })
})

// Kiosk: Invite another contact to an ongoing call
app.post('/webhook/call/invite', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const patientId = body.patientId as string
  const contactId = body.contactId as string
  const roomName  = body.roomName  as string

  if (!patientId || !contactId || !roomName) return c.json({ error: 'patientId, contactId, and roomName required' }, 400)

  const patient = db.prepare(`SELECT * FROM patients WHERE patient_id = ?`).get(patientId) as Record<string, string> | undefined
  const contact = db.prepare(`SELECT * FROM contacts WHERE contact_id = ? AND patient_id = ?`).get(contactId, patientId) as Record<string, string> | undefined
  if (!patient || !contact) return c.json({ error: 'Patient or Contact not found' }, 404)

  db.prepare(`INSERT OR IGNORE INTO room_invites (room_name, contact_id) VALUES (?, ?)`).run(roomName, contactId)

  const devices = db.prepare(`SELECT * FROM family_devices WHERE contact_id = ?`).all(contactId) as { device_id: string; device_token: string | null; fcm_token: string; platform: string; push_subscription: string | null }[]
  const baseJoinUrl = `${process.env.FAMILY_APP_URL || 'https://family-call.example.com'}?room=${roomName}&contact=${encodeURIComponent(contact.name)}&patient=${encodeURIComponent(patient.name)}`

  for (const device of devices) {
    if (device.platform === 'android' && FCM_SERVICE_ACCOUNT) {
      void sendFcmNotification(device.fcm_token, {
        title: `${patient.name} added you to a call`,
        body:  'Tap to join them',
        data:  { roomName, joinUrl: baseJoinUrl, patientName: patient.name, contactName: contact.name },
      }).catch(err => console.error('[fcm] send failed:', err))
    }
    if (device.platform === 'web' && device.push_subscription && VAPID_PUBLIC_KEY) {
      const joinUrl = `${baseJoinUrl}&deviceId=${encodeURIComponent(device.device_id)}`
      webpush.sendNotification(JSON.parse(device.push_subscription), JSON.stringify({ title: `${patient.name} added you to a call`, body: 'Tap to join them', url: joinUrl })).then(() => inc('family_push_total', { channel: 'webpush', result: 'ok' }))
       .catch(err => { inc('family_push_total', { channel: 'webpush', result: 'error' }); console.error('[webpush] send failed:', err) })
    }
  }
  return c.json({ success: true })
})

// Family app / PWA: get a token to join an existing room
app.post('/call/join', async (c) => {
  const body        = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const roomName    = body.roomName   as string
  const deviceId    = body.deviceId   as string
  const familyName  = body.familyName as string | undefined
  const deviceToken = c.req.header('x-device-token')

  if (!roomName || !deviceId)
    return c.json({ error: 'roomName and deviceId are required' }, 400)

  if (!verifyDeviceToken(deviceId, deviceToken))
    return c.json({ error: 'Unauthorized' }, 401)

  const device  = db.prepare(`SELECT fd.*, c.name AS contact_name FROM family_devices fd JOIN contacts c ON c.contact_id = fd.contact_id WHERE fd.device_id = ?`).get(deviceId) as Record<string, string> | undefined
  if (!device) return c.json({ error: 'Device not registered' }, 404)

  // Only rooms this device's contact was invited to (kiosk call, family call, or invite)
  const invited = db.prepare(`SELECT 1 FROM room_invites WHERE room_name = ? AND contact_id = ?`).get(roomName, device.contact_id)
  if (!invited) return c.json({ error: 'Not invited to this call' }, 403)

  const display = familyName || device?.contact_name || 'Family'
  const token   = await makeLivekitToken(roomName, `family-${deviceId}`, true, display)

  return c.json({ token, wsUrl: LIVEKIT_WS_URL })
})

// Kiosk: join an existing room created by family (no API key required)
app.post('/call/kiosk-join', async (c) => {
  const body      = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const roomName  = body.roomName  as string
  const patientId = body.patientId as string

  if (!roomName || !patientId)
    return c.json({ error: 'roomName and patientId are required' }, 400)

  const patient = db.prepare(`SELECT name FROM patients WHERE patient_id = ?`).get(patientId) as { name: string } | undefined
  if (!patient) return c.json({ error: 'Patient not found' }, 404)

  const token = await makeLivekitToken(roomName, `patient-${patientId}`, true, patient.name)
  return c.json({ token, wsUrl: LIVEKIT_WS_URL })
})

// Kiosk: poll for incoming calls from family.
// Long-poll (opt-in, 2026-11-22): with ?wait=N (1-25 s) the request is held while the answer is
// the same as what the client already has (?have=<callId>, empty = no call), and returns the
// moment it changes: a new call, or the ringing call cancelled. After N seconds it answers anyway.
// Clients that don't send wait (older APKs) get the old immediate answer. The pending-call check is a local SQLite query,
// so re-checking it every 500 ms while held costs nothing on the network.
const LONG_POLL_MAX_S = 25
app.get('/kiosk/patient/:patientId/incoming-call', async (c) => {
  const patientId = c.req.param('patientId')
  const deviceId  = c.req.query('deviceId')

  // deviceId is required — reject unauthenticated polls
  if (!deviceId) return c.json(null)
  const registered = db.prepare(`SELECT patient_id FROM patients WHERE device_id = ?`).get(deviceId) as { patient_id: string } | undefined
  if (!registered || registered.patient_id !== patientId) return c.json(null)

  const findCall = () => db.prepare(`
    SELECT ic.call_id AS callId, ic.contact_id AS contactId, ic.room_name AS roomName, c.name AS contactName,
           NULLIF(c.profile_photo_url, '') AS profilePhotoUrl, ic.group_ids AS groupIds
    FROM incoming_calls ic
    JOIN contacts c ON c.contact_id = ic.contact_id
    WHERE ic.patient_id = ? AND ic.answered = 0 AND ic.declined = 0 AND ic.created_at > ?
    ORDER BY ic.created_at
    LIMIT 1
  `).get(patientId, Date.now() - 90_000) // ignore calls older than 90s

  let call = findCall() as { callId: string } | undefined
  const wait = Math.min(LONG_POLL_MAX_S, Math.max(0, Number(c.req.query('wait')) || 0))
  const have = c.req.query('have') || ''
  const same = () => (call?.callId || '') === have
  if (wait > 0 && same()) {
    const deadline = Date.now() + wait * 1000
    const signal = c.req.raw.signal
    while (same() && Date.now() < deadline && !signal?.aborted) {
      await new Promise((r) => setTimeout(r, 500))
      call = findCall() as { callId: string } | undefined
    }
  }
  if (!call) return c.json(null)
  // A call from the waiting room also lists everyone who is calling.
  const { groupIds, ...ring } = call as { callId: string; groupIds?: string | null }
  const people = groupPeople(db, groupIds)
  return c.json(people.length > 1 ? { ...ring, people } : ring)
})

app.post('/kiosk/incoming-call/:callId/answer', (c) => {
  const r = db.prepare(`UPDATE incoming_calls SET answered = 1, missed_seen = 1 WHERE call_id = ? AND answered = 0`).run(c.req.param('callId'))
  if (r.changes) inc('family_call_outcomes_total', { outcome: 'answered', by: 'kiosk' })
  return c.json({ success: true })
})

app.post('/kiosk/incoming-call/:callId/decline', async (c) => {
  const callId = c.req.param('callId')
  const r = db.prepare(`UPDATE incoming_calls SET declined = 1, missed_seen = 1 WHERE call_id = ? AND declined = 0`).run(callId)
  if (r.changes) inc('family_call_outcomes_total', { outcome: 'declined', by: 'kiosk' })
  const row = db.prepare(`SELECT room_name FROM incoming_calls WHERE call_id = ?`).get(callId) as { room_name: string } | undefined
  if (row?.room_name) {
    try {
      const svc = new RoomServiceClient(LIVEKIT_WS_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET)
      await svc.deleteRoom(row.room_name)
    } catch { /* room may already be gone */ }
    db.prepare(`DELETE FROM active_rooms WHERE room_name = ?`).run(row.room_name)
    db.prepare(`DELETE FROM room_invites WHERE room_name = ?`).run(row.room_name)
  }
  return c.json({ success: true })
})

// Family APK: initiate a call to the patient
app.post('/family/device/:deviceId/call', async (c) => {
  const deviceId = c.req.param('deviceId')
  if (!verifyDeviceToken(deviceId, c.req.header('x-device-token')))
    return c.json({ error: 'Unauthorized' }, 401)
  const device   = db.prepare(`
    SELECT fd.contact_id, c.name AS contactName, c.patient_id, p.name AS patientName
    FROM family_devices fd
    JOIN contacts c ON c.contact_id = fd.contact_id
    JOIN patients p ON p.patient_id = c.patient_id
    WHERE fd.device_id = ?
  `).get(deviceId) as { contact_id: string; contactName: string; patient_id: string; patientName: string } | undefined

  if (!device) return c.json({ error: 'Device not registered' }, 404)

  // Busy check: reject if the kiosk is already in a confirmed active call
  const stale4h = Date.now() - 4 * 60 * 60 * 1000
  const busy = db.prepare(`
    SELECT 1 FROM active_rooms WHERE patient_id = ? AND confirmed = 1 AND started_at > ? LIMIT 1
  `).get(device.patient_id, stale4h)
  if (busy) return c.json({ busy: true }, 409)

  const roomName = `call-${device.patient_id}-${device.contact_id}-${Date.now()}`
  inc('family_calls_total', { from: 'family' })
  const token    = await makeLivekitToken(roomName, `family-${deviceId}`, true, device.contactName)
  const callId   = uuidv4()

  db.prepare(`INSERT INTO incoming_calls (call_id, patient_id, contact_id, room_name, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(callId, device.patient_id, device.contact_id, roomName, Date.now())

  db.prepare(`INSERT OR REPLACE INTO active_rooms (room_name, patient_id, started_at) VALUES (?, ?, ?)`)
    .run(roomName, device.patient_id, Date.now())

  // Family initiator gets an invite so they can rejoin if they drop out
  db.prepare(`INSERT OR IGNORE INTO room_invites (room_name, contact_id) VALUES (?, ?)`).run(roomName, device.contact_id)

  const joinUrl = `${process.env.FAMILY_APP_URL || 'https://family-call.example.com'}?room=${roomName}&contact=${encodeURIComponent(device.contactName)}&patient=${encodeURIComponent(device.patientName)}&caller=1`

  return c.json({ roomName, token, wsUrl: LIVEKIT_WS_URL, joinUrl, patientName: device.patientName, callId })
})

// Livekit webhook — clears active room when call ends
app.post('/webhooks/livekit', async (c) => {
  const body       = await c.req.text()
  const authHeader = c.req.header('Authorization') ?? ''
  try {
    const receiver = new WebhookReceiver(LIVEKIT_API_KEY, LIVEKIT_API_SECRET)
    const event    = await receiver.receive(body, authHeader)
    if (event.room?.name?.startsWith('call-')) {
      try {
        const p = event.participant, t = event.track
        recordCallEvent(db, event.room.name, 'livekit', event.event, p?.identity ?? null,
          t ? { track: t.type === 0 ? 'audio' : t.type === 1 ? 'video' : t.type, source: t.source, muted: t.muted, simulcast: t.simulcast }
            : p ? { name: p.name } : undefined,
          Number(event.createdAt) > 0 ? Number(event.createdAt) * 1000 : Date.now())
      } catch (e) { console.error('[call-events] livekit record failed', e) }
    }
    if (event.event === 'room_started' && event.room?.name) {
      // Livekit confirmed the room is live — mark confirmed and refresh TTL
      db.prepare(`UPDATE active_rooms SET confirmed = 1, started_at = ? WHERE room_name = ?`).run(Date.now(), event.room.name)
    }
    if (event.event === 'participant_left' && event.room?.name) {
      // If the patient leaves, end the call for everyone to prevent ghost calls
      if (event.participant?.identity?.startsWith('patient-')) {
        db.prepare(`DELETE FROM active_rooms WHERE room_name = ?`).run(event.room.name)
        db.prepare(`DELETE FROM room_invites WHERE room_name = ?`).run(event.room.name)
      }
    }
    if (event.event === 'room_finished' && event.room?.name) {
      db.prepare(`DELETE FROM active_rooms WHERE room_name = ?`).run(event.room.name)
      db.prepare(`DELETE FROM room_invites WHERE room_name = ?`).run(event.room.name)
    }
  } catch {
    return c.json({ error: 'invalid signature' }, 401)
  }
  return c.json({ ok: true })
})

// Admin: force-confirm an active room (test/debug only — requires API key)
app.post('/webhook/admin/rooms/:roomName/confirm', (c) => {
  const roomName = c.req.param('roomName')
  const result   = db.prepare(`UPDATE active_rooms SET confirmed = 1, started_at = ? WHERE room_name = ?`).run(Date.now(), roomName)
  if (result.changes === 0) return c.json({ error: 'Room not found' }, 404)
  return c.json({ ok: true })
})

// Admin: delete an active room (test/debug only — requires API key)
app.delete('/webhook/admin/rooms/:roomName', (c) => {
  const roomName = c.req.param('roomName')
  db.prepare(`DELETE FROM active_rooms  WHERE room_name = ?`).run(roomName)
  db.prepare(`DELETE FROM room_invites  WHERE room_name = ?`).run(roomName)
  return c.json({ ok: true })
})

// Who called whom and how long it lasted, from the LiveKit join/leave events in call_events
// (kept ~30 days). The caller joins first: patient-* means the tablet called a family phone.
function callSummary(roomName: string): { direction: 'to_family' | 'to_patient' | null; connectedAt: number | null; endedAt: number | null } {
  const joins = db.prepare(`SELECT participant, MIN(at) AS at FROM call_events
    WHERE room_name = ? AND source = 'livekit' AND kind = 'participant_joined' AND participant IS NOT NULL
    GROUP BY participant ORDER BY at`).all(roomName) as { participant: string; at: number }[]
  const direction = !joins.length ? null : joins[0].participant.startsWith('patient-') ? 'to_family' : 'to_patient'
  const kinds = joins.map(j => j.participant.split('-')[0])
  const otherIdx = kinds.findIndex(k => k !== kinds[0])
  const connectedAt = otherIdx > 0 ? joins[otherIdx].at : null
  const end = db.prepare(`SELECT MAX(at) AS at FROM call_events WHERE room_name = ? AND source = 'livekit'
    AND kind IN ('participant_left', 'room_finished')`).get(roomName) as { at: number | null }
  return { direction, connectedAt, endedAt: connectedAt && end?.at && end.at > connectedAt ? end.at : null }
}

// Family APK: check if patient is currently on a call
app.get('/family/device/:deviceId/patient-status', (c) => {
  const deviceId = c.req.param('deviceId')
  if (!verifyDeviceToken(deviceId, c.req.header('x-device-token')))
    return c.json({ error: 'Unauthorized' }, 401)
  const device = db.prepare(`
    SELECT c.contact_id, c.name AS contactName, c.patient_id, p.name AS patientName,
           NULLIF(p.profile_photo_url, '') AS patientPhotoUrl,
           p.device_id AS kioskDeviceId
    FROM family_devices fd
    JOIN contacts c ON c.contact_id = fd.contact_id
    JOIN patients p ON p.patient_id = c.patient_id
    WHERE fd.device_id = ?
  `).get(deviceId) as { contact_id: string; contactName: string; patient_id: string; patientName: string; patientPhotoUrl: string | null; kioskDeviceId: string } | undefined
  if (!device) return c.json({ inCall: false })
  const stale4h  = Date.now() - 4 * 60 * 60 * 1000
  const stale5m  = Date.now() - 5 * 60 * 1000
  const active = db.prepare(`
    SELECT ar.room_name, ar.started_at, EXISTS(SELECT 1 FROM room_invites ri WHERE ri.room_name = ar.room_name AND ri.contact_id = ?) AS is_invited,
           (SELECT co.name FROM incoming_calls ic JOIN contacts co ON co.contact_id = ic.contact_id WHERE ic.room_name = ar.room_name LIMIT 1) AS call_with,
           (SELECT ic.group_ids FROM incoming_calls ic WHERE ic.room_name = ar.room_name LIMIT 1) AS group_ids
    FROM active_rooms ar
    WHERE patient_id = ?
      AND ((confirmed = 1 AND started_at > ?) OR (confirmed = 0 AND started_at > ?))
    ORDER BY started_at DESC LIMIT 1
  `).get(device.contact_id, device.patient_id, stale4h, stale5m) as { room_name: string, started_at: number, is_invited: number, call_with: string | null, group_ids: string | null } | undefined
  // Pull kiosk last-seen from the storage-report heartbeat
  const heartbeat = db.prepare(`SELECT reported_at FROM device_storage WHERE device_id = ?`)
    .get(device.kioskDeviceId) as { reported_at: number } | undefined
  const photoUrl   = device.patientPhotoUrl ?? null
  const lastSeenAt = heartbeat?.reported_at ?? null
  const base       = { patientName: device.patientName, patientPhotoUrl: photoUrl, lastSeenAt }
  if (active) {
    const live = { callWith: joinNames(groupPeople(db, active.group_ids).map(p => p.name)) || active.call_with, callStartedAt: callSummary(active.room_name).connectedAt ?? active.started_at }
    if (active.is_invited === 1) return c.json({ ...base, ...live, inCall: true, joinUrl: `${process.env.FAMILY_APP_URL || 'https://family-call.example.com'}?room=${active.room_name}&contact=${encodeURIComponent(device.contactName)}&patient=${encodeURIComponent(device.patientName)}&caller=1` })
    return c.json({ ...base, ...live, inCall: true })
  }
  return c.json({ ...base, inCall: false })
})

// Family: recent call history (last 20 calls involving this device's patient)
app.get('/family/device/:deviceId/call-history', (c) => {
  const deviceId = c.req.param('deviceId')
  if (!verifyDeviceToken(deviceId, c.req.header('x-device-token')))
    return c.json({ error: 'Unauthorized' }, 401)
  const device = db.prepare(`
    SELECT c.patient_id, c.contact_id, fd.app_version
    FROM family_devices fd
    JOIN contacts c ON c.contact_id = fd.contact_id
    WHERE fd.device_id = ?
  `).get(deviceId) as { patient_id: string; contact_id: string; app_version: number | null } | undefined
  if (!device) return c.json({ calls: [] })
  const calls = db.prepare(`
    SELECT ic.call_id    AS callId,
           ic.created_at AS startedAt,
           ic.answered,
           ic.declined,
           ic.cancelled,
           ic.group_ids  AS groupIds,
           ic.room_name  AS roomName,
           (ic.contact_id = ?) AS isMe,
           co.name       AS contactName
    FROM incoming_calls ic
    JOIN contacts co ON co.contact_id = ic.contact_id
    WHERE ic.patient_id = ?
      AND ic.room_name != 'dummy-room'
    ORDER BY ic.created_at DESC
    LIMIT 20
  `).all(device.contact_id, device.patient_id) as { callId: string; startedAt: number; answered: number; declined: number; cancelled: number; groupIds: string | null; roomName: string; isMe: number; contactName: string }[]
  const list = calls.map(({ roomName, groupIds, ...call }) => {
    const s = callSummary(roomName), group = groupPeople(db, groupIds)
    return { ...call, isMe: group.some(p => p.contactId === device.contact_id) ? 1 : call.isMe, group: group.map(p => p.name),
      direction: s.direction, durationSec: s.connectedAt && s.endedAt ? Math.round((s.endedAt - s.connectedAt) / 1000) : null }
  })
  if ((device.app_version ?? 0) < GROUP_MIN_APP) return c.json({ calls: list })

  // Calls the patient started have no incoming_calls row; they are known from the call events.
  // Room names are call-<patientId>-<contactId>-<ms>, so this range is exactly this patient's calls.
  const rooms = db.prepare(`
    SELECT room_name AS roomName, MIN(at) AS startedAt FROM call_events
    WHERE room_name >= ? AND room_name < ? AND source = 'livekit'
      AND room_name NOT IN (SELECT room_name FROM incoming_calls WHERE patient_id = ?)
    GROUP BY room_name ORDER BY startedAt DESC LIMIT 20
  `).all(`call-${device.patient_id}-`, `call-${device.patient_id}.`, device.patient_id) as { roomName: string; startedAt: number }[]
  for (const r of rooms) {
    const contactId = r.roomName.slice(`call-${device.patient_id}-`.length).replace(/-\d+$/, '')
    const contact = db.prepare(`SELECT name FROM contacts WHERE contact_id = ?`).get(contactId) as { name: string } | undefined
    const s = callSummary(r.roomName)
    if (!contact || s.direction !== 'to_family') continue
    const isDeclined = wasDeclined(r.roomName)
    list.push({ callId: r.roomName, startedAt: r.startedAt, answered: s.connectedAt ? 1 : 0, declined: isDeclined ? 1 : 0, cancelled: 0,
      isMe: contactId === device.contact_id ? 1 : 0, contactName: contact.name, group: [], direction: 'to_family',
      durationSec: s.connectedAt && s.endedAt ? Math.round((s.endedAt - s.connectedAt) / 1000) : null })
  }
  return c.json({ calls: list.sort((a, b) => b.startedAt - a.startedAt).slice(0, 20) })
})

// Family PWA: decline an incoming call from the notification action (SW posts here)
app.post('/family/device/:deviceId/call/decline', async (c) => {
  const deviceId = c.req.param('deviceId')
  if (!verifyDeviceToken(deviceId, c.req.header('x-device-token')))
    return c.json({ error: 'Unauthorized' }, 401)

  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const roomName = body.roomName as string | undefined
  if (!roomName) return c.json({ error: 'roomName required' }, 400)

  const own = db.prepare(`
    SELECT c.patient_id FROM family_devices fd JOIN contacts c ON c.contact_id = fd.contact_id WHERE fd.device_id = ?
  `).get(deviceId) as { patient_id: string } | undefined
  if (!own) return c.json({ error: 'Device not registered' }, 404)

  const call = db.prepare(`SELECT call_id FROM incoming_calls WHERE room_name = ? AND patient_id = ? AND declined = 0 AND answered = 0`).get(roomName, own.patient_id) as { call_id: string } | undefined
  if (!call) {
    // Not a family-started call: maybe the patient's own call, ringing on this phone. End it so the
    // tablet stops ringing. Skipped once someone from the family has joined, and for people added to
    // a running call (the room name holds the contact the patient called).
    const me = db.prepare(`SELECT contact_id FROM family_devices WHERE device_id = ?`).get(deviceId) as { contact_id: string }
    const ringing = roomName.startsWith(`call-${own.patient_id}-${me.contact_id}-`)
      && db.prepare(`SELECT 1 FROM room_invites WHERE room_name = ? AND contact_id = ?`).get(roomName, me.contact_id)
      && !db.prepare(`SELECT 1 FROM incoming_calls WHERE room_name = ?`).get(roomName)
      && !db.prepare(`SELECT 1 FROM call_events WHERE room_name = ? AND kind = 'participant_joined' AND participant LIKE 'family-%'`).get(roomName)
    if (!ringing) return c.json({ success: true }) // already handled

    // Recorded before the room goes: the tablet reports "unanswered" as soon as it is disconnected.
    recordCallEvent(db, roomName, 'server', 'declined', `family-${deviceId}`)
    inc('family_call_outcomes_total', { outcome: 'declined', by: 'family' })
    callRateLimit.delete(own.patient_id) // the patient may call someone else straight away
    const patient = db.prepare(`SELECT name FROM patients WHERE patient_id = ?`).get(own.patient_id) as { name: string }
    if (FCM_SERVICE_ACCOUNT) for (const d of cancelPushDevices(me.contact_id)) {
      if (!d.fcm_token || d.device_id === deviceId) continue // this person's other phones stop ringing too
      void sendFcmNotification(d.fcm_token, { title: 'Call declined', body: '', data: { type: 'call_cancelled', roomName, patientName: patient.name, missed: '0' } })
        .catch(err => console.error('[fcm] call_cancelled failed:', err))
    }
    try { await new RoomServiceClient(LIVEKIT_WS_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET).deleteRoom(roomName) } catch { /* already gone */ }
    db.prepare(`DELETE FROM active_rooms WHERE room_name = ?`).run(roomName)
    db.prepare(`DELETE FROM room_invites WHERE room_name = ?`).run(roomName)
    return c.json({ success: true })
  }

  // One person leaving a group call must not stop the ring for the others.
  const leaver = db.prepare(`SELECT contact_id FROM family_devices WHERE device_id = ?`).get(deviceId) as { contact_id: string }
  if (leaveRingingGroup(db, roomName, leaver.contact_id)) return c.json({ success: true, stillRinging: true })

  db.prepare(`UPDATE incoming_calls SET declined = 1, cancelled = 1 WHERE call_id = ?`).run(call.call_id)
  inc('family_call_outcomes_total', { outcome: 'declined', by: 'family' })
  try {
    const svc = new RoomServiceClient(LIVEKIT_WS_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET)
    await svc.deleteRoom(roomName)
  } catch { /* room may already be gone */ }
  db.prepare(`DELETE FROM active_rooms WHERE room_name = ?`).run(roomName)
  db.prepare(`DELETE FROM room_invites WHERE room_name = ?`).run(roomName)

  return c.json({ success: true })
})

// Family: request a callback from the patient's kiosk
app.post('/family/device/:deviceId/callback-request', (c) => {
  const deviceId = c.req.param('deviceId')
  if (!verifyDeviceToken(deviceId, c.req.header('x-device-token')))
    return c.json({ error: 'Unauthorized' }, 401)

  const device = db.prepare(`
    SELECT fd.contact_id, c.patient_id
    FROM family_devices fd
    JOIN contacts c ON c.contact_id = fd.contact_id
    WHERE fd.device_id = ?
  `).get(deviceId) as { contact_id: string; patient_id: string } | undefined
  if (!device) return c.json({ error: 'Device not registered' }, 404)

  // Return existing pending request rather than stacking duplicates
  const existing = db.prepare(`
    SELECT request_id, created_at FROM call_requests
    WHERE patient_id = ? AND contact_id = ? AND dismissed = 0
    ORDER BY created_at DESC LIMIT 1
  `).get(device.patient_id, device.contact_id) as { request_id: string; created_at: number } | undefined
  if (existing) return c.json({ requestId: existing.request_id, createdAt: existing.created_at, existing: true })

  const requestId = uuidv4()
  const now       = Date.now()
  db.prepare(`INSERT INTO call_requests (request_id, patient_id, contact_id, created_at) VALUES (?, ?, ?, ?)`)
    .run(requestId, device.patient_id, device.contact_id, now)

  return c.json({ requestId, createdAt: now })
})

// Family: cancel a pending callback request
app.delete('/family/device/:deviceId/callback-request/:requestId', (c) => {
  const deviceId  = c.req.param('deviceId')
  const requestId = c.req.param('requestId')
  if (!verifyDeviceToken(deviceId, c.req.header('x-device-token')))
    return c.json({ error: 'Unauthorized' }, 401)

  const device = db.prepare(`
    SELECT fd.contact_id FROM family_devices fd
    JOIN contacts c ON c.contact_id = fd.contact_id
    WHERE fd.device_id = ?
  `).get(deviceId) as { contact_id: string } | undefined
  if (!device) return c.json({ error: 'Device not registered' }, 404)

  const result = db.prepare(`
    UPDATE call_requests SET dismissed = 1
    WHERE request_id = ? AND contact_id = ? AND dismissed = 0
  `).run(requestId, device.contact_id)
  if (result.changes === 0) return c.json({ error: 'Request not found or already dismissed' }, 404)
  return c.json({ success: true })
})

// ── FCM v1 helpers ─────────────────────────────────────────────

function makeFcmJwt(sa: { client_email: string; private_key: string }): string {
  const now = Math.floor(Date.now() / 1000)
  const header  = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body    = Buffer.from(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })).toString('base64url')
  const sign = crypto.createSign('RSA-SHA256')
  sign.update(`${header}.${body}`)
  return `${header}.${body}.${sign.sign(sa.private_key, 'base64url')}`
}

let fcmTokenCache: { token: string; expires: number } | null = null
async function getFcmAccessToken(sa: { client_email: string; private_key: string }): Promise<string> {
  if (fcmTokenCache && fcmTokenCache.expires > Date.now()) return fcmTokenCache.token
  const res  = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion:  makeFcmJwt(sa),
    }),
  })
  const json = await res.json() as { access_token?: string; expires_in?: number }
  if (!json.access_token) throw new Error(`FCM token request failed: HTTP ${res.status}`)
  // Google tokens last 3600 s; refresh 5 min early
  fcmTokenCache = { token: json.access_token, expires: Date.now() + ((json.expires_in ?? 3600) - 300) * 1000 }
  return json.access_token
}

async function sendFcmNotification(fcmToken: string, payload: { title: string; body: string; data: Record<string, string> }) {
  try {
    await sendFcm(fcmToken, payload)
    inc('family_push_total', { channel: 'fcm', result: 'ok' })
  } catch (err) {
    inc('family_push_total', { channel: 'fcm', result: 'error' })
    throw err
  }
}

async function sendFcm(fcmToken: string, payload: { title: string; body: string; data: Record<string, string> }) {
  if (OUTBOUND_DISABLED) { console.log(`[test] FCM suppressed: ${payload.title}`); return }
  const sa          = JSON.parse(FCM_SERVICE_ACCOUNT) as { client_email: string; private_key: string; project_id: string }
  const accessToken = await getFcmAccessToken(sa)
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({
      message: {
        token:   fcmToken,
        // Data-only message — no `notification` field. When `notification` is present,
        // the FCM SDK swallows the message in the background and never calls
        // onMessageReceived, so IncomingCallActivity and the custom ringer never fire.
        data:    { ...payload.data, title: payload.title, body: payload.body },
        android: { priority: 'high' },
      },
    }),
  })
  if (!res.ok) throw new Error(`FCM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
}

// ============================================================
// FAMILY DEVICE PAIRING
// ============================================================

// Admin: list paired devices for a contact
app.get('/webhook/admin/contacts/:contactId/devices', (c) => {
  const contactId = c.req.param('contactId')
  const devices = db.prepare(`
    SELECT device_id AS deviceId, platform, registered_at AS registeredAt, app_version AS appVersion,
           last_seen_at AS lastSeenAt, last_user_agent AS userAgent,
           (COALESCE(fcm_token, '') != '' OR push_subscription IS NOT NULL) AS canNotify
    FROM family_devices WHERE contact_id = ? ORDER BY registered_at DESC
  `).all(contactId)
  return c.json({ devices })
})

// Admin: remove a paired device
app.delete('/webhook/admin/contacts/:contactId/devices/:deviceId', (c) => {
  const { contactId, deviceId } = c.req.param()
  db.prepare(`DELETE FROM family_devices WHERE device_id = ? AND contact_id = ?`).run(deviceId, contactId)
  return c.json({ success: true })
})

// Admin: generate a pairing token for a contact (shown as QR code in admin UI)
app.post('/webhook/admin/contacts/:contactId/pairing-token', (c) => {
  const contactId = c.req.param('contactId')
  if (!db.prepare(`SELECT contact_id FROM contacts WHERE contact_id = ?`).get(contactId))
    return c.json({ error: 'Contact not found' }, 404)

  // Clean up expired tokens for this contact
  db.prepare(`DELETE FROM pairing_tokens WHERE contact_id = ? OR expires_at < ?`).run(contactId, Date.now())

  const token     = uuidv4()
  const expiresAt = Date.now() + 15 * 60 * 1000 // 15 minutes
  db.prepare(`INSERT INTO pairing_tokens (token, contact_id, expires_at) VALUES (?, ?, ?)`).run(token, contactId, expiresAt)

  return c.json({ token, expiresAt })
})

// Family APK: redeem pairing token and register device + FCM token (no API key required)
app.post('/family/pair', async (c) => {
  const body       = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const token      = body.token      as string
  const fcmToken   = body.fcmToken   as string
  const deviceId   = body.deviceId   as string
  const platform   = (body.platform  as string) || 'android'
  const appVersion = (body.appVersion as number) || null

  if (!token || !deviceId)
    return c.json({ error: 'token and deviceId are required' }, 400)

  const row = db.prepare(`SELECT * FROM pairing_tokens WHERE token = ? AND expires_at > ?`).get(token, Date.now()) as { contact_id: string } | undefined
  if (!row) return c.json({ error: 'Invalid or expired pairing token' }, 401)

  // A device ID already paired to a different contact can't be taken over by redeeming
  // someone else's pairing token. Admin removes the old pairing first if a phone changes hands.
  const existing = db.prepare(`SELECT contact_id FROM family_devices WHERE device_id = ?`).get(deviceId) as { contact_id: string } | undefined
  if (existing && existing.contact_id !== row.contact_id)
    return c.json({ error: 'Device is paired to another contact; remove it in the admin UI first' }, 409)

  const deviceToken = crypto.randomBytes(32).toString('hex')

  db.prepare(`
    INSERT INTO family_devices (device_id, contact_id, fcm_token, platform, registered_at, device_token, app_version)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET fcm_token = excluded.fcm_token, platform = excluded.platform, registered_at = excluded.registered_at, device_token = excluded.device_token, app_version = excluded.app_version, last_push_result = NULL
  `).run(deviceId, row.contact_id, fcmToken, platform, Date.now(), deviceToken, appVersion)

  // Consume the pairing token
  db.prepare(`DELETE FROM pairing_tokens WHERE token = ?`).run(token)

  const contact = db.prepare(`SELECT c.name, p.name AS patientName, NULLIF(p.profile_photo_url, '') AS patientPhotoUrl FROM contacts c JOIN patients p ON p.patient_id = c.patient_id WHERE c.contact_id = ?`).get(row.contact_id) as { name: string; patientName: string; patientPhotoUrl: string | null }
  return c.json({ success: true, contactId: row.contact_id, contactName: contact.name, patientName: contact.patientName, patientPhotoUrl: contact.patientPhotoUrl, deviceToken })
})

// Family APK: update FCM token (called on app start if token refreshed)
app.put('/family/device/:deviceId/fcm-token', async (c) => {
  const deviceId   = c.req.param('deviceId')
  if (!verifyDeviceToken(deviceId, c.req.header('x-device-token')))
    return c.json({ error: 'Unauthorized' }, 401)
  const body       = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const fcmToken   = body.fcmToken   as string
  const appVersion = (body.appVersion as number) || null

  if (!fcmToken) return c.json({ error: 'fcmToken required' }, 400)

  const result = db.prepare(`
    UPDATE family_devices SET
      -- The app re-sends its token on every start; only a genuinely new token invalidates
      -- the last push result. Clearing unconditionally reset "Working" to "Not tested".
      last_push_result = CASE WHEN fcm_token IS ? THEN last_push_result ELSE NULL END,
      fcm_token = ?, app_version = COALESCE(?, app_version)
    WHERE device_id = ?
  `).run(fcmToken, fcmToken, appVersion, deviceId)
  if (result.changes === 0) return c.json({ error: 'Device not found' }, 404)

  return c.json({ success: true })
})

// Family APK: report an OTA step so the admin UI can show who is waiting to tap Install.
const UPDATE_STATUSES = new Set(['downloading', 'ready', 'installed', 'failed'])
app.post('/family/device/:deviceId/update-status', async (c) => {
  const deviceId = c.req.param('deviceId')
  if (!verifyDeviceToken(deviceId, c.req.header('x-device-token')))
    return c.json({ error: 'Unauthorized' }, 401)
  const body       = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const status     = String(body.status ?? '')
  const version    = Number(body.version)
  const appVersion = Number(body.appVersion)
  if (!UPDATE_STATUSES.has(status) || !Number.isInteger(version) || !Number.isInteger(appVersion))
    return c.json({ error: 'status, version and appVersion required' }, 400)
  const detail = body.detail == null ? null : String(body.detail).slice(0, 200)
  db.prepare(`
    UPDATE family_devices SET update_status = ?, update_version = ?, update_status_at = ?, update_detail = ?,
      app_version = ?, last_seen_at = ?
    WHERE device_id = ?
  `).run(status, version, Date.now(), detail, appVersion, Date.now(), deviceId)
  console.log(`[family-update] ${deviceId} v${appVersion}: ${status} v${version}${detail ? ` (${detail})` : ''}`)
  return c.json({ success: true })
})

// Family PWA: save or update Web Push subscription
app.put('/family/device/:deviceId/push-subscription', async (c) => {
  const deviceId   = c.req.param('deviceId')
  if (!verifyDeviceToken(deviceId, c.req.header('x-device-token')))
    return c.json({ error: 'Unauthorized' }, 401)
  const body       = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const sub        = body.subscription

  if (!sub) return c.json({ error: 'subscription required' }, 400)

  const result = db.prepare(`UPDATE family_devices SET push_subscription = ? WHERE device_id = ?`)
    .run(JSON.stringify(sub), deviceId)
  if (result.changes === 0) return c.json({ error: 'Device not found' }, 404)

  return c.json({ success: true })
})

// ============================================================
// STORAGE REPORT (tablet → backend)
// ============================================================

app.post('/webhook/tablet/:deviceId/storage-report', async (c) => {
  const deviceId = c.req.param('deviceId')
  const body     = await c.req.json().catch(() => ({} as Record<string, unknown>))

  db.prepare(`
    INSERT INTO device_storage (
      device_id, cache_bytes, free_bytes, total_bytes, cached_photo_count,
      battery_level, battery_charging, lock_task_active, uptime_ms,
      wifi_ssid, wifi_signal, wifi_connected, wifi_available, wifi_known,
      volume_ring, bt_connected, bt_device_name, bt_devices, ringtones,
      device_manufacturer, device_model, android_version, android_sdk,
      timezone_str, font_scale, orientation, apk_version,
      ram_total_bytes, ram_used_bytes, ram_low_memory, reported_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET
      cache_bytes        = excluded.cache_bytes,
      free_bytes         = excluded.free_bytes,
      total_bytes        = excluded.total_bytes,
      cached_photo_count = excluded.cached_photo_count,
      battery_level      = excluded.battery_level,
      battery_charging   = excluded.battery_charging,
      lock_task_active   = excluded.lock_task_active,
      uptime_ms          = excluded.uptime_ms,
      wifi_ssid          = excluded.wifi_ssid,
      wifi_signal        = excluded.wifi_signal,
      wifi_connected     = excluded.wifi_connected,
      wifi_available     = excluded.wifi_available,
      wifi_known         = excluded.wifi_known,
      volume_ring        = excluded.volume_ring,
      bt_connected       = excluded.bt_connected,
      bt_device_name     = excluded.bt_device_name,
      bt_devices         = excluded.bt_devices,
      ringtones          = excluded.ringtones,
      device_manufacturer = excluded.device_manufacturer,
      device_model       = excluded.device_model,
      android_version    = excluded.android_version,
      android_sdk        = excluded.android_sdk,
      timezone_str       = excluded.timezone_str,
      font_scale         = excluded.font_scale,
      orientation        = excluded.orientation,
      apk_version        = excluded.apk_version,
      ram_total_bytes    = excluded.ram_total_bytes,
      ram_used_bytes     = excluded.ram_used_bytes,
      ram_low_memory     = excluded.ram_low_memory,
      reported_at        = excluded.reported_at
  `).run(
    deviceId,
    body.cacheBytes        ?? 0,
    body.freeBytes         ?? 0,
    body.totalBytes        ?? 0,
    body.cachedPhotoCount  ?? 0,
    body.batteryLevel      ?? -1,
    body.batteryCharging   ? 1 : 0,
    body.lockTaskActive    ? 1 : 0,
    body.uptimeMs          ?? 0,
    body.wifiSsid          ?? '',
    body.wifiSignal        ?? -1,
    body.wifiConnected     ? 1 : 0,
    JSON.stringify(Array.isArray(body.wifiAvailable) ? body.wifiAvailable : []),
    JSON.stringify(Array.isArray(body.wifiKnown)     ? body.wifiKnown     : []),
    body.volumeRing        ?? -1,
    body.btConnected       ? 1 : 0,
    body.btDeviceName      ?? '',
    JSON.stringify(Array.isArray(body.btDevices)  ? body.btDevices  : []),
    JSON.stringify(Array.isArray(body.ringtones)  ? body.ringtones  : []),
    body.deviceManufacturer ?? '',
    body.deviceModel        ?? '',
    body.androidVersion     ?? '',
    body.androidSdk         ?? 0,
    body.timezone           ?? '',
    body.fontScale          ?? 1.0,
    body.orientation        ?? 'landscape',
    body.apkVersion         ?? 0,
    body.ramTotalBytes      ?? 0,
    body.ramUsedBytes       ?? 0,
    body.ramLowMemory       ? 1 : 0,
    Date.now(),
  )

  return c.json({ ok: true })
})

// Admin: fetch device health report for a tablet
app.get('/webhook/admin/tablet/:deviceId/storage', (c) => {
  const deviceId = c.req.param('deviceId')
  const row = db.prepare(`SELECT * FROM device_storage WHERE device_id = ?`).get(deviceId) as Record<string, unknown> | undefined
  if (!row) return c.json(null)
  return c.json({
    cacheBytes:          row.cache_bytes         as number,
    freeBytes:           row.free_bytes          as number,
    totalBytes:          row.total_bytes         as number,
    cachedPhotoCount:    row.cached_photo_count  as number,
    batteryLevel:        row.battery_level       as number,
    batteryCharging:     (row.battery_charging   as number) === 1,
    lockTaskActive:      (row.lock_task_active   as number) === 1,
    uptimeMs:            row.uptime_ms           as number,
    wifiSsid:            row.wifi_ssid           as string,
    wifiSignal:          row.wifi_signal         as number,
    wifiConnected:       (row.wifi_connected     as number) === 1,
    wifiAvailable:       JSON.parse((row.wifi_available as string) || '[]'),
    wifiKnown:           JSON.parse((row.wifi_known     as string) || '[]'),
    volumeRing:          row.volume_ring         as number,
    btConnected:         (row.bt_connected       as number) === 1,
    btDeviceName:        row.bt_device_name      as string,
    btDevices:           JSON.parse((row.bt_devices  as string) || '[]'),
    ringtones:           JSON.parse((row.ringtones   as string) || '[]'),
    deviceManufacturer:  row.device_manufacturer as string,
    deviceModel:         row.device_model        as string,
    androidVersion:      row.android_version     as string,
    androidSdk:          row.android_sdk         as number,
    timezone:            row.timezone_str        as string,
    fontScale:           row.font_scale          as number,
    orientation:         row.orientation         as string,
    apkVersion:          row.apk_version         as number,
    ramTotalBytes:       row.ram_total_bytes     as number,
    ramUsedBytes:        row.ram_used_bytes      as number,
    ramLowMemory:        (row.ram_low_memory     as number) === 1,
    reportedAt:          row.reported_at         as number,
  })
})

// ============================================================
// DEVICE LOGS
// ============================================================

const LOG_TTL_MS = 7 * 24 * 60 * 60 * 1000

app.post('/tablet/:deviceId/logs', async (c) => {
  const deviceId = c.req.param('deviceId')
  const body     = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const lines    = body.lines as Array<{ loggedAt: number; level: string; tag: string; message: string }> | undefined
  if (!Array.isArray(lines) || lines.length === 0) return c.json({ ok: true, inserted: 0 })
  if (!db.prepare(`SELECT 1 FROM patients WHERE device_id = ?`).get(deviceId))
    return c.json({ error: 'Device not paired' }, 404)
  // Cap per request but still accept: a tablet back from a long outage sends one big batch,
  // and refusing it would make it retry forever. Keep the newest lines.
  const LOG_BATCH_MAX = 5000
  const received = lines.length
  if (lines.length > LOG_BATCH_MAX) lines.splice(0, lines.length - LOG_BATCH_MAX)
  recordTabletLogs(lines, received - lines.length)

  // Retention runs in housekeeping(); don't delete on every upload

  const insert = db.prepare(`INSERT INTO device_logs (device_id, logged_at, level, tag, message) VALUES (?, ?, ?, ?, ?)`)
  const insertMany = db.transaction((rows: typeof lines) => {
    for (const r of rows) {
      if (r.tag === 'KioskCache' && (r.level ?? 'D') === 'D' && /^(CACHED|HIT) /.test(r.message ?? '')) continue
      insert.run(deviceId, r.loggedAt ?? Date.now(), (r.level ?? 'I').slice(0, 1), (r.tag ?? '').slice(0, 64), (r.message ?? '').slice(0, 2048))
    }
  })
  insertMany(lines)
  return c.json({ ok: true, inserted: lines.length })
})

app.get('/webhook/admin/tablet/:deviceId/logs', (c) => {
  const deviceId   = c.req.param('deviceId')
  const limit      = Math.min(parseInt(c.req.query('limit') ?? '500'), 2000)
  const since      = parseInt(c.req.query('since') ?? '0')
  const levelParam = c.req.query('level')   // e.g. "E", "W", "I", "D", "V"
  const tagParam   = c.req.query('tag')     // exact tag match
  const textParam  = c.req.query('text')    // substring match on message

  // Level hierarchy — only return rows at or above the requested severity
  const LEVELS = ['V', 'D', 'I', 'W', 'E']
  const minIdx = levelParam ? LEVELS.indexOf(levelParam.toUpperCase()) : 0
  const allowedLevels = minIdx >= 0 ? LEVELS.slice(minIdx) : LEVELS

  const conditions: string[] = ['device_id = ?', 'logged_at > ?']
  const params: unknown[]    = [deviceId, since]

  if (allowedLevels.length < LEVELS.length) {
    conditions.push(`level IN (${allowedLevels.map(() => '?').join(',')})`)
    params.push(...allowedLevels)
  }
  if (tagParam) {
    conditions.push('tag = ?')
    params.push(tagParam)
  }
  if (textParam) {
    conditions.push('message LIKE ?')
    params.push(`%${textParam}%`)
  }

  params.push(limit)
  const logs = db.prepare(`
    SELECT id, logged_at AS loggedAt, level, tag, message
    FROM device_logs
    WHERE ${conditions.join(' AND ')}
    ORDER BY logged_at DESC LIMIT ?
  `).all(...params)
  return c.json({ logs })
})

// ============================================================
// APK RELEASES
// ============================================================

// Public — kiosk APK polls this (no auth)
app.get('/kiosk/apk/latest', (c) => {
  const row = db.prepare(`SELECT * FROM apk_releases ORDER BY version DESC LIMIT 1`).get() as Record<string, unknown> | undefined
  if (!row) return c.json({ version: 0 })
  return c.json({ version: row.version, url: row.url, sha256: row.sha256 })
})

// Public — download latest APK via presigned R2 URL (no auth, for provisioning)
app.get('/kiosk/apk/download', async (c) => {
  const row = db.prepare(`SELECT * FROM apk_releases ORDER BY version DESC LIMIT 1`).get() as Record<string, unknown> | undefined
  if (!row) return c.json({ error: 'no release' }, 404)
  if (!R2_BUCKET) return c.json({ error: 'R2 not configured' }, 503)

  const key = (row.url as string).split(`${R2_PUBLIC_URL}/`)[1] ?? `apk/family-kiosk-v${row.version}.apk`
  const cmd = new GetObjectCommand({ Bucket: R2_BUCKET, Key: key })
  const obj = await s3.send(cmd)
  if (!obj.Body) return c.json({ error: 'empty object' }, 500)

      return new Response(obj.Body as ReadableStream, {
    headers: {
      'Content-Type':        'application/vnd.android.package-archive',
      'Content-Length':      String(obj.ContentLength ?? ''),
      'Content-Disposition': `attachment; filename="family-kiosk-v${row.version}.apk"`,
      'Cache-Control':       'public, max-age=3600',
    },
  })
})


// Admin: get latest APK info (authed)
app.get('/webhook/admin/apk/latest', (c) => {
  const row = db.prepare(`SELECT * FROM apk_releases ORDER BY version DESC LIMIT 1`).get() as Record<string, unknown> | undefined
  if (!row) return c.json({ version: 0 })
  return c.json({ version: row.version, url: row.url, sha256: row.sha256, releasedAt: row.released_at })
})

// Admin: get presigned upload URL for a new APK
app.post('/webhook/admin/apk/upload-url', async (c) => {
  const body    = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const version = body.version as number | undefined
  if (!version) return c.json({ error: 'version required' }, 400)
  if (!R2_BUCKET) return c.json({ error: 'R2 not configured' }, 503)

  const key       = `apk/family-kiosk-v${version}.apk`
  const cmd       = new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: 'application/vnd.android.package-archive' })
  const uploadUrl = await getSignedUrl(s3, cmd, { expiresIn: 3600 })
  const publicUrl = `${R2_PUBLIC_URL}/${key}`

  return c.json({ uploadUrl, publicUrl })
})

// Admin: record a new APK release after upload
// ── APK release guard ─────────────────────────────────────────────────────────
// 2026-11-22 a kiosk APK was published as a family-app release by mistake. Before a release
// is recorded, read the uploaded object back from R2, check it matches the given SHA-256 and
// that its AndroidManifest declares the right application id. The two ids overlap
// (ca.looknet.familykiosk vs ca.looknet.familykiosk.family), so match the whole string as
// it sits in the binary manifest's string pool: UTF-16LE plus its null terminator.
const KIOSK_APP_ID  = 'ca.looknet.familykiosk'
const FAMILY_APP_ID = 'ca.looknet.familykiosk.family'

function zipEntry(buf: Buffer, name: string): Buffer | null {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return null
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null
    const method = buf.readUInt16LE(p + 10)
    const csize  = buf.readUInt32LE(p + 20)
    const nlen   = buf.readUInt16LE(p + 28)
    const xlen   = buf.readUInt16LE(p + 30)
    const clen   = buf.readUInt16LE(p + 32)
    const local  = buf.readUInt32LE(p + 42)
    if (buf.toString('utf8', p + 46, p + 46 + nlen) === name) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
      const data = buf.subarray(start, start + csize)
      return method === 0 ? Buffer.from(data) : method === 8 ? zlib.inflateRawSync(data) : null
    }
    p += 46 + nlen + xlen + clen
  }
  return null
}

async function checkApkUpload(url: string, sha256: string, expectedId: string): Promise<string | null> {
  const key = r2KeyFromUrl(url, ['apk/'])
  if (!key || !R2_BUCKET) return 'cannot read the uploaded APK back from R2'
  let buf: Buffer
  try {
    const obj = await s3.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }))
    buf = Buffer.from(await obj.Body!.transformToByteArray())
  } catch (err) {
    return `could not fetch the uploaded APK from R2: ${(err as Error).message}`
  }
  const actual = crypto.createHash('sha256').update(buf).digest('hex')
  if (actual !== sha256.toLowerCase()) return `SHA-256 of the uploaded file is ${actual}, not ${sha256}`
  const manifest = zipEntry(buf, 'AndroidManifest.xml')
  if (!manifest) return 'not a valid APK (no AndroidManifest.xml)'
  const has = (id: string) => manifest.includes(Buffer.from(id + '\0', 'utf16le'))
  if (!has(expectedId)) {
    const other = expectedId === KIOSK_APP_ID ? FAMILY_APP_ID : KIOSK_APP_ID
    return has(other)
      ? `this is the ${other === KIOSK_APP_ID ? 'kiosk' : 'family'} app (${other}), not ${expectedId}. Upload it in the other section.`
      : `APK package is not ${expectedId}`
  }
  return null
}

app.post('/webhook/admin/apk/release', async (c) => {
  const body    = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const version = body.version as number | undefined
  const url     = body.url     as string | undefined
  const sha256  = body.sha256  as string | undefined

  if (!version || !url || !sha256) return c.json({ error: 'version, url, sha256 required' }, 400)
  if (!r2KeyFromUrl(url, ['apk/'])) return c.json({ error: 'url must be an apk/ object on the R2 public host' }, 400)
  if (!/^[0-9a-f]{64}$/i.test(sha256)) return c.json({ error: 'sha256 must be 64 hex chars' }, 400)
  const apkProblem = await checkApkUpload(url, sha256, KIOSK_APP_ID)
  if (apkProblem) return c.json({ error: `Release refused: ${apkProblem}` }, 400)

  db.prepare(`
    INSERT INTO apk_releases (version, url, sha256, released_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(version) DO UPDATE SET url = excluded.url, sha256 = excluded.sha256, released_at = excluded.released_at
  `).run(version, url, sha256, Date.now())

  return c.json({ ok: true, version })
})

// Admin: delete an APK release
app.delete('/webhook/admin/apk/release/:version', async (c) => {
  const version = parseInt(c.req.param('version'))
  if (isNaN(version)) return c.json({ error: 'invalid version' }, 400)

  const release = db.prepare(`SELECT url FROM apk_releases WHERE version = ?`).get(version) as { url: string } | undefined
  if (!release) return c.json({ error: 'Release not found' }, 404)

  // Clean up the actual APK file from R2
  const apkKey = r2KeyFromUrl(release.url, ['apk/'])
  if (R2_BUCKET && apkKey) {
    try {
      const key = apkKey
      await s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }))
    } catch (err) {
      console.error('[r2] delete apk error:', err)
    }
  }

  db.prepare(`DELETE FROM apk_releases WHERE version = ?`).run(version)
  return c.json({ success: true, version })
})

// ============================================================
// FAMILY APK RELEASES
// ============================================================

// Public — family app polls this (no auth)
app.get('/family/apk/latest', (c) => {
  const row = db.prepare(`SELECT * FROM family_apk_releases ORDER BY version DESC LIMIT 1`).get() as Record<string, unknown> | undefined
  if (!row) return c.json({ version: 0 })
  return c.json({ version: row.version, url: row.url, sha256: row.sha256 })
})

// Public — redirect to a presigned R2 URL so the client downloads directly from R2,
// bypassing the Cloudflare Tunnel (which kills long-lived streaming responses).
app.get('/family/apk/download', async (c) => {
  const row = db.prepare(`SELECT * FROM family_apk_releases ORDER BY version DESC LIMIT 1`).get() as Record<string, unknown> | undefined
  if (!row) return c.json({ error: 'no release' }, 404)
  if (!R2_BUCKET) return c.json({ error: 'R2 not configured' }, 503)

  const key = (row.url as string).split(`${R2_PUBLIC_URL}/`)[1] ?? `apk/family-app-v${row.version}.apk`
  const presignedUrl = await getSignedUrl(s3, new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }), { expiresIn: 3600 })
  return c.redirect(presignedUrl, 302)
})

// Admin: get latest family APK info (authed)
app.get('/webhook/admin/family-apk/latest', (c) => {
  const row = db.prepare(`SELECT * FROM family_apk_releases ORDER BY version DESC LIMIT 1`).get() as Record<string, unknown> | undefined
  if (!row) return c.json({ version: 0 })
  return c.json({ version: row.version, url: row.url, sha256: row.sha256, releasedAt: row.released_at })
})

// Admin: get presigned upload URL for a new family APK
app.post('/webhook/admin/family-apk/upload-url', async (c) => {
  const body    = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const version = body.version as number | undefined
  if (!version) return c.json({ error: 'version required' }, 400)
  if (!R2_BUCKET) return c.json({ error: 'R2 not configured' }, 503)

  const key       = `apk/family-app-v${version}.apk`
  const cmd       = new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: 'application/vnd.android.package-archive' })
  const uploadUrl = await getSignedUrl(s3, cmd, { expiresIn: 3600 })
  const publicUrl = `${R2_PUBLIC_URL}/${key}`

  return c.json({ uploadUrl, publicUrl })
})

// Admin: record a new family APK release after upload
app.post('/webhook/admin/family-apk/release', async (c) => {
  const body    = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const version = body.version as number | undefined
  const url     = body.url     as string | undefined
  const sha256  = body.sha256  as string | undefined

  if (!version || !url || !sha256) return c.json({ error: 'version, url, sha256 required' }, 400)
  if (!r2KeyFromUrl(url, ['apk/'])) return c.json({ error: 'url must be an apk/ object on the R2 public host' }, 400)
  if (!/^[0-9a-f]{64}$/i.test(sha256)) return c.json({ error: 'sha256 must be 64 hex chars' }, 400)
  const apkProblem = await checkApkUpload(url, sha256, FAMILY_APP_ID)
  if (apkProblem) return c.json({ error: `Release refused: ${apkProblem}` }, 400)

  db.prepare(`
    INSERT INTO family_apk_releases (version, url, sha256, released_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(version) DO UPDATE SET url = excluded.url, sha256 = excluded.sha256, released_at = excluded.released_at
  `).run(version, url, sha256, Date.now())

  return c.json({ ok: true, version })
})

// Admin: push an FCM update_check message to all paired Android family devices
// Admin: every paired family phone for a patient, for the Updates tab
app.get('/webhook/admin/patients/:patientId/family-devices', (c) => {
  const devices = db.prepare(`
    SELECT fd.device_id AS deviceId, c.name AS contactName, fd.platform, fd.app_version AS appVersion,
           fd.registered_at AS registeredAt, fd.last_seen_at AS lastSeenAt, fd.last_user_agent AS userAgent,
           (COALESCE(fd.fcm_token, '') != '' OR fd.push_subscription IS NOT NULL) AS canNotify,
           fd.last_push_at AS lastPushAt, fd.last_push_result AS lastPushResult,
           fd.update_status AS updateStatus, fd.update_version AS updateVersion,
           fd.update_status_at AS updateStatusAt, fd.update_detail AS updateDetail
    FROM family_devices fd JOIN contacts c ON c.contact_id = fd.contact_id
    WHERE c.patient_id = ? ORDER BY c.name
  `).all(c.req.param('patientId'))
  return c.json({ devices })
})

app.post('/webhook/admin/family-apk/push-update', async (c) => {
  if (!FCM_SERVICE_ACCOUNT) return c.json({ error: 'FCM not configured' }, 503)

  const devices = db.prepare(`SELECT device_id, fcm_token FROM family_devices WHERE platform = 'android'`).all() as { device_id: string; fcm_token: string }[]
  if (devices.length === 0) return c.json({ sent: 0, failed: 0 })

  let sent = 0, failed = 0
  await Promise.all(devices.map(async (d) => {
    let result = 'delivered'
    try {
      if (!d.fcm_token) throw new Error('no push token')
      await sendFcmNotification(d.fcm_token, { title: '', body: '', data: { type: 'update_check' } })
      sent++
    } catch (err) {
      console.error(`[fcm] update_check failed for ${d.device_id}:`, err)
      result = pushResultFrom(err)
      failed++
    }
    recordPushResult(d.device_id, result)
  }))

  return c.json({ sent, failed })
})

// Admin: delete a family APK release
app.delete('/webhook/admin/family-apk/release/:version', async (c) => {
  const version = parseInt(c.req.param('version'))
  if (isNaN(version)) return c.json({ error: 'invalid version' }, 400)

  const release = db.prepare(`SELECT url FROM family_apk_releases WHERE version = ?`).get(version) as { url: string } | undefined
  if (!release) return c.json({ error: 'Release not found' }, 404)

  const apkKey = r2KeyFromUrl(release.url, ['apk/'])
  if (R2_BUCKET && apkKey) {
    try {
      const key = apkKey
      await s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }))
    } catch (err) {
      console.error('[r2] delete family apk error:', err)
    }
  }

  db.prepare(`DELETE FROM family_apk_releases WHERE version = ?`).run(version)
  return c.json({ success: true, version })
})

// ============================================================
// START
// ============================================================
serve({ fetch: app.fetch, port: PORT }, () => {
  if (!OUTBOUND_DISABLED) startAlertChecker(db)
  startMetricsServer(db, DB_PATH)
  console.log(`[api] listening on :${PORT}`)
})
