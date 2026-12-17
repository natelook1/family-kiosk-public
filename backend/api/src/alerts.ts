// Tablet alerts: per-patient offline / low-battery notifications to Discord and/or email.
// A checker runs every minute against device_storage (the tablet's 15 s health report).
import type { Hono } from 'hono'
import type Database from 'better-sqlite3'
import nodemailer from 'nodemailer'
import fs from 'fs'

type DB = Database.Database
type Kind = 'offline' | 'battery'

const CHECK_MS      = 60_000
const REMIND_MS     = 12 * 60 * 60 * 1000 // repeat a still-firing alert every 12 h
const DEFAULT_TZ    = 'America/Vancouver'
const DISCORD_RE    = /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/
const EMAIL_RE      = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/

function readSecret(path?: string): string {
  if (!path) return ''
  try { return fs.readFileSync(path, 'utf8').trim() } catch { return '' }
}

const SMTP = {
  host: process.env.SMTP_HOST || '',
  port: Number(process.env.SMTP_PORT || 587),
  user: process.env.SMTP_USER || '',
  pass: process.env.SMTP_PASS || readSecret(process.env.SMTP_PASS_FILE),
  from: process.env.SMTP_FROM || process.env.SMTP_USER || '',
}
export const emailAvailable = () => !!(SMTP.host && SMTP.user && SMTP.pass)
const mailer = emailAvailable()
  ? nodemailer.createTransport({ host: SMTP.host, port: SMTP.port, secure: SMTP.port === 465, auth: { user: SMTP.user, pass: SMTP.pass } })
  : null

interface Config {
  enabled: boolean
  discordWebhook: string
  emailTo: string[]
  offlineMinutes: number
  batteryPct: number
  notifyRecovery: boolean
}

export function initAlerts(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS patient_alerts (
      patient_id       TEXT    PRIMARY KEY,
      enabled          INTEGER NOT NULL DEFAULT 0,
      discord_webhook  TEXT    NOT NULL DEFAULT '',
      email_to         TEXT    NOT NULL DEFAULT '',
      offline_minutes  INTEGER NOT NULL DEFAULT 30,
      battery_pct      INTEGER NOT NULL DEFAULT 20,
      notify_recovery  INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS alert_state (
      patient_id   TEXT    NOT NULL,
      kind         TEXT    NOT NULL,
      since        INTEGER NOT NULL,
      notified_at  INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (patient_id, kind)
    );
    CREATE TABLE IF NOT EXISTS tablet_last_sync (
      device_id     TEXT    PRIMARY KEY,
      last_sync_at  INTEGER NOT NULL
    );
  `)
}

// The sync poll is a second liveness signal. A tablet that is still syncing is online
// even if its storage-report heartbeat has stalled (seen 2026-11-19: 9 min report gap, sync fine).
export function markSynced(db: DB, deviceId: string) {
  db.prepare(`INSERT INTO tablet_last_sync (device_id, last_sync_at) VALUES (?, ?)
              ON CONFLICT(device_id) DO UPDATE SET last_sync_at = excluded.last_sync_at`).run(deviceId, Date.now())
}

function readConfig(db: DB, patientId: string): Config {
  const r = db.prepare(`SELECT * FROM patient_alerts WHERE patient_id = ?`).get(patientId) as Record<string, unknown> | undefined
  return {
    enabled:        (r?.enabled as number) === 1,
    discordWebhook: (r?.discord_webhook as string) ?? '',
    emailTo:        String(r?.email_to ?? '').split(',').map(s => s.trim()).filter(Boolean),
    offlineMinutes: (r?.offline_minutes as number) ?? 30,
    batteryPct:     (r?.battery_pct as number) ?? 20,
    notifyRecovery: ((r?.notify_recovery ?? 1) as number) === 1,
  }
}

function patientTz(db: DB, patientId: string): string {
  const r = db.prepare(`SELECT timezone FROM kiosk_settings WHERE patient_id = ?`).get(patientId) as { timezone?: string } | undefined
  return r?.timezone || DEFAULT_TZ
}

export function fmtWhen(ms: number, tz: string): string {
  const d = new Date(ms)
  try {
    return d.toLocaleString('en-CA', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
  } catch {
    return d.toISOString()
  }
}

function fmtAgo(ms: number): string {
  const m = Math.round(ms / 60000)
  if (m < 60) return `${m} min`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h`
  return `${Math.round(h / 24)} days`
}

async function sendDiscord(url: string, text: string) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text }) })
  if (!res.ok) throw new Error(`Discord HTTP ${res.status}`)
}

async function sendEmail(to: string[], subject: string, text: string) {
  if (!mailer) throw new Error('Email is not configured on the server')
  await mailer.sendMail({ from: SMTP.from, to: to.join(', '), subject, text })
}

async function notify(cfg: Config, subject: string, body: string) {
  const results: Record<string, string> = {}
  if (process.env.OUTBOUND_DISABLED === '1') { console.log(`[test] alert suppressed: ${subject}`); return results }
  if (cfg.discordWebhook) {
    try { await sendDiscord(cfg.discordWebhook, `**${subject}**\n${body}`); results.discord = 'ok' }
    catch (e) { results.discord = (e as Error).message }
  }
  if (cfg.emailTo.length) {
    try { await sendEmail(cfg.emailTo, subject, body); results.email = 'ok' }
    catch (e) { results.email = (e as Error).message }
  }
  for (const [ch, r] of Object.entries(results)) if (r !== 'ok') console.error(`[alerts] ${ch} failed: ${r}`)
  return results
}

async function checkOnce(db: DB) {
  const now = Date.now()
  const rows = db.prepare(`
    SELECT p.patient_id, p.name, p.device_id,
           MAX(COALESCE(ds.reported_at, 0), COALESCE(ls.last_sync_at, 0)) AS reported_at,
           ds.battery_level, ds.battery_charging, ds.wifi_ssid
    FROM patient_alerts pa
    JOIN patients p ON p.patient_id = pa.patient_id
    LEFT JOIN device_storage ds ON ds.device_id = p.device_id
    LEFT JOIN tablet_last_sync ls ON ls.device_id = p.device_id
    WHERE pa.enabled = 1 AND p.device_id IS NOT NULL AND p.device_id != ''
  `).all() as { patient_id: string; name: string; device_id: string; reported_at: number | null; battery_level: number | null; battery_charging: number | null; wifi_ssid: string | null }[]

  for (const r of rows) {
    const cfg     = readConfig(db, r.patient_id)
    const tz      = patientTz(db, r.patient_id)
    const seen    = r.reported_at ?? 0
    const offline = !seen || now - seen > cfg.offlineMinutes * 60_000
    const lowBatt = !offline && (r.battery_level ?? -1) >= 0 && (r.battery_level as number) <= cfg.batteryPct && !r.battery_charging
    const lastSeen = seen ? `${fmtWhen(seen, tz)} (${fmtAgo(now - seen)} ago)` : 'never'

    const conds: [Kind, boolean, string, string, string][] = [
      ['offline', offline,
        `Tablet offline: ${r.name}`,
        `The tablet hasn't reported in since ${lastSeen}. Last battery reading ${r.battery_level ?? '?'}%${r.battery_charging ? ' (charging)' : ' (not charging)'}, last Wi-Fi "${r.wifi_ssid || '?'}". It may be powered off, out of battery, or off Wi-Fi.`,
        `The tablet is back online (reporting since ${fmtWhen(seen, tz)}).`],
      ['battery', lowBatt,
        `Tablet battery low: ${r.name}`,
        `Battery at ${r.battery_level}% and not charging. Please plug the tablet in.`,
        `Battery is OK again (${r.battery_level}%${r.battery_charging ? ', charging' : ''}).`],
    ]

    for (const [kind, firing, subject, body, recovery] of conds) {
      const st = db.prepare(`SELECT since, notified_at FROM alert_state WHERE patient_id = ? AND kind = ?`).get(r.patient_id, kind) as { since: number; notified_at: number } | undefined
      if (firing && !st) {
        db.prepare(`INSERT INTO alert_state (patient_id, kind, since, notified_at) VALUES (?, ?, ?, ?)`).run(r.patient_id, kind, now, now)
        await notify(cfg, subject, body)
      } else if (firing && st && now - st.notified_at > REMIND_MS) {
        db.prepare(`UPDATE alert_state SET notified_at = ? WHERE patient_id = ? AND kind = ?`).run(now, r.patient_id, kind)
        await notify(cfg, `Still: ${subject}`, body)
      } else if (!firing && st) {
        db.prepare(`DELETE FROM alert_state WHERE patient_id = ? AND kind = ?`).run(r.patient_id, kind)
        if (cfg.notifyRecovery) await notify(cfg, `Resolved: ${subject.split(':')[0]}: ${r.name}`, recovery)
      }
    }
  }
}

export function startAlertChecker(db: DB) {
  let running = false
  setInterval(async () => {
    if (running) return
    running = true
    try { await checkOnce(db) } catch (e) { console.error('[alerts] check failed', e) } finally { running = false }
  }, CHECK_MS)
}

export function registerAlertRoutes(app: Hono, db: DB) {
  const exists = (id: string) => !!db.prepare(`SELECT 1 FROM patients WHERE patient_id = ?`).get(id)
  const view = (id: string) => {
    const cfg = readConfig(db, id)
    const firing = db.prepare(`SELECT kind, since FROM alert_state WHERE patient_id = ?`).all(id)
    return { ...cfg, emailAvailable: emailAvailable(), firing }
  }

  app.get('/webhook/admin/patients/:patientId/alerts', (c) => {
    const id = c.req.param('patientId')
    if (!exists(id)) return c.json({ error: 'Patient not found' }, 404)
    return c.json(view(id))
  })

  app.put('/webhook/admin/patients/:patientId/alerts', async (c) => {
    const id = c.req.param('patientId')
    if (!exists(id)) return c.json({ error: 'Patient not found' }, 404)
    const b = await c.req.json().catch(() => ({} as Record<string, unknown>))
    const webhook = String(b.discordWebhook ?? '').trim()
    if (webhook && !DISCORD_RE.test(webhook)) return c.json({ error: 'Not a Discord webhook URL' }, 400)
    const emails = (Array.isArray(b.emailTo) ? b.emailTo : String(b.emailTo ?? '').split(','))
      .map((s: unknown) => String(s).trim()).filter(Boolean)
    const bad = emails.find((e: string) => !EMAIL_RE.test(e))
    if (bad) return c.json({ error: `Invalid email: ${bad}` }, 400)
    const offline = Math.min(1440, Math.max(5, Number(b.offlineMinutes ?? 30) | 0))
    const battery = Math.min(90, Math.max(5, Number(b.batteryPct ?? 20) | 0))
    db.prepare(`
      INSERT INTO patient_alerts (patient_id, enabled, discord_webhook, email_to, offline_minutes, battery_pct, notify_recovery)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(patient_id) DO UPDATE SET
        enabled = excluded.enabled, discord_webhook = excluded.discord_webhook, email_to = excluded.email_to,
        offline_minutes = excluded.offline_minutes, battery_pct = excluded.battery_pct, notify_recovery = excluded.notify_recovery
    `).run(id, b.enabled === true ? 1 : 0, webhook, emails.join(','), offline, battery, b.notifyRecovery === false ? 0 : 1)
    return c.json(view(id))
  })

  app.post('/webhook/admin/patients/:patientId/alerts/test', async (c) => {
    const id = c.req.param('patientId')
    if (!exists(id)) return c.json({ error: 'Patient not found' }, 404)
    const cfg = readConfig(db, id)
    if (!cfg.discordWebhook && !cfg.emailTo.length) return c.json({ error: 'No alert channel saved' }, 400)
    const p = db.prepare(`SELECT name FROM patients WHERE patient_id = ?`).get(id) as { name: string }
    const results = await notify(cfg, `Test alert: ${p.name}`, 'Tablet alerts are set up. You will get a message here if the tablet goes offline or its battery runs low.')
    return c.json({ results })
  })
}
