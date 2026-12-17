// Prometheus metrics, no dependencies. Served on a separate port (METRICS_PORT, default 9464)
// that is only reachable on the swarm overlay; Traefik routes family.looknet.ca to :3000 only.
import http from 'http'
import fs from 'fs'
import crypto from 'crypto'
import zlib from 'zlib'
import type Database from 'better-sqlite3'

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

type Labels = Record<string, string>
const key = (l: Labels) => Object.keys(l).sort().map(k => `${k}="${String(l[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')

const counters = new Map<string, { help: string; values: Map<string, number> }>()
const hist = { count: new Map<string, number>(), sum: new Map<string, number>(), buckets: new Map<string, number[]>() }

function counter(name: string, help: string) {
  if (!counters.has(name)) counters.set(name, { help, values: new Map() })
}
counter('family_calls_total',         'Calls started, by who started them (kiosk|family)')
counter('family_call_outcomes_total', 'Incoming calls to the kiosk, by outcome (answered|declined)')
counter('family_push_total',          'Push notifications sent, by channel (fcm|webpush) and result (ok|error)')
counter('family_auth_failures_total', 'Requests rejected for a bad or missing key/token, by scope')
counter('family_kiosk_auth_total', 'Kiosk requests accepted, by credential kind (shared_key during the cutover, device_token after)')
counter('family_tablet_log_lines_total', 'Tablet log lines received, by level (tag kept only for W/E)')
counter('family_tablet_log_dropped_total', 'Tablet log lines dropped by the per-request cap')
counter('family_tablet_events_total', 'Notable tablet events parsed from its logs')

// Patterns worth graphing on their own. Order matters: first match wins.
const EVENTS: [string, RegExp][] = [
  ['network_error',    /network error|Unable to resolve host|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|timeout/i],
  ['page_load_failed', /Main frame load failed/i],
  ['slow_response',    /slow response/i],
  ['update_failed',    /update check failed|Version check failed|SHA-256 mismatch/i],
  ['crash',            /FATAL|uncaught|crash/i],
  ['cache_miss',       /^MISS /],
]
export function recordTabletLogs(lines: { level?: string; tag?: string; message?: string }[], dropped: number) {
  if (dropped > 0) inc('family_tablet_log_dropped_total', {}, dropped)
  for (const l of lines) {
    const level = (l.level ?? 'I').slice(0, 1).toUpperCase()
    const tag   = (level === 'W' || level === 'E') ? (l.tag ?? '').slice(0, 40) : ''
    inc('family_tablet_log_lines_total', tag ? { level, tag } : { level })
    const msg = l.message ?? ''
    if (msg.startsWith('	at ') || msg.startsWith('at ')) continue   // stack-trace continuation lines
    for (const [name, re] of EVENTS) if (re.test(msg)) { inc('family_tablet_events_total', { event: name }); break }
  }
}

export function inc(name: string, labels: Labels = {}, by = 1) {
  const c = counters.get(name); if (!c) return
  const k = key(labels)
  c.values.set(k, (c.values.get(k) ?? 0) + by)
}

// Collapse ids so the route label stays low-cardinality
export function normalizeRoute(path: string, status: number): string {
  if (status === 404 && !/^\/(webhook|kiosk|family|call|tablet|webhooks)\//.test(path)) return 'other'
  return path
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/call-[^/]+/g, '/:room')
    .replace(/\/(wake-)?\d{6,}/g, '/:n')
    .replace(/\/[0-9a-f]{16,}/gi, '/:id')
}

export function observeRequest(method: string, route: string, status: number, seconds: number) {
  const k = key({ method, route, status: String(status) })
  hist.count.set(k, (hist.count.get(k) ?? 0) + 1)
  hist.sum.set(k, (hist.sum.get(k) ?? 0) + seconds)
  const b = hist.buckets.get(k) ?? BUCKETS.map(() => 0)
  BUCKETS.forEach((le, i) => { if (seconds <= le) b[i]++ })
  hist.buckets.set(k, b)
}

function render(db: Database.Database, dbPath: string): string {
  const out: string[] = []
  const line = (name: string, labels: Labels, v: number) =>
    out.push(`${name}${Object.keys(labels).length ? `{${key(labels)}}` : ''} ${Number.isFinite(v) ? v : 0}`)
  const head = (name: string, type: string, help: string) => { out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`) }

  head('family_http_request_duration_seconds', 'histogram', 'API request latency by route')
  for (const [k, cnt] of hist.count) {
    const b = hist.buckets.get(k)!
    BUCKETS.forEach((le, i) => out.push(`family_http_request_duration_seconds_bucket{${k},le="${le}"} ${b[i]}`))
    out.push(`family_http_request_duration_seconds_bucket{${k},le="+Inf"} ${cnt}`)
    out.push(`family_http_request_duration_seconds_sum{${k}} ${hist.sum.get(k)}`)
    out.push(`family_http_request_duration_seconds_count{${k}} ${cnt}`)
  }

  for (const [name, c] of counters) {
    head(name, 'counter', c.help)
    for (const [k, v] of c.values) out.push(`${name}${k ? `{${k}}` : ''} ${v}`)
  }

  const now = Date.now()
  const mem = process.memoryUsage()
  head('family_process_resident_memory_bytes', 'gauge', 'API process RSS'); line('family_process_resident_memory_bytes', {}, mem.rss)
  head('family_process_heap_used_bytes', 'gauge', 'API V8 heap used');      line('family_process_heap_used_bytes', {}, mem.heapUsed)
  head('family_process_uptime_seconds', 'gauge', 'API process uptime');      line('family_process_uptime_seconds', {}, process.uptime())

  head('family_db_file_bytes', 'gauge', 'SQLite file sizes')
  for (const [f, suffix] of [['main', ''], ['wal', '-wal']] as const) {
    try { line('family_db_file_bytes', { file: f }, fs.statSync(dbPath + suffix).size) } catch { /* no wal yet */ }
  }

  const one = (sql: string, ...p: unknown[]) => (db.prepare(sql).get(...p) as { n: number } | undefined)?.n ?? 0
  head('family_active_rooms', 'gauge', 'Rooms in active_rooms (confirmed=1 is a live LiveKit call)')
  line('family_active_rooms', { confirmed: '1' }, one(`SELECT COUNT(*) n FROM active_rooms WHERE confirmed = 1 AND started_at > ?`, now - 4 * 3600e3))
  line('family_active_rooms', { confirmed: '0' }, one(`SELECT COUNT(*) n FROM active_rooms WHERE confirmed = 0 AND started_at > ?`, now - 5 * 60e3))
  head('family_pending_callback_requests', 'gauge', 'Undismissed callback requests')
  line('family_pending_callback_requests', {}, one(`SELECT COUNT(*) n FROM call_requests WHERE dismissed = 0`))
  head('family_paired_family_devices', 'gauge', 'Paired family devices by platform')
  for (const r of db.prepare(`SELECT platform, COUNT(*) n FROM family_devices GROUP BY platform`).all() as { platform: string; n: number }[])
    line('family_paired_family_devices', { platform: r.platform }, r.n)
  head('family_device_last_seen_age_seconds', 'gauge', 'Seconds since each paired family phone last reached the API (-1 = never)')
  const fams = db.prepare(`SELECT c.name AS contact, fd.platform, fd.device_id, fd.last_seen_at, fd.app_version,
                                  fd.fcm_token, fd.push_subscription, fd.last_push_result
                           FROM family_devices fd JOIN contacts c ON c.contact_id = fd.contact_id`).all() as { contact: string; platform: string; device_id: string; last_seen_at: number | null; app_version: number | null; fcm_token: string | null; push_subscription: string | null; last_push_result: string | null }[]
  const famLabels = (r: typeof fams[number]) => ({ contact: r.contact, platform: r.platform, device: r.device_id.slice(0, 8), version: r.app_version == null ? 'unknown' : String(r.app_version) })
  for (const r of fams)
    line('family_device_last_seen_age_seconds', famLabels(r), r.last_seen_at ? (now - r.last_seen_at) / 1000 : -1)
  head('family_device_push_ok', 'gauge', 'Can this phone be rung: 1 = last push delivered or untested, 0 = token dead / no token / last push failed')
  for (const r of fams) {
    const hasToken = !!(r.fcm_token || r.push_subscription)
    const ok = hasToken && (r.last_push_result == null || r.last_push_result === 'delivered')
    line('family_device_push_ok', { ...famLabels(r), result: !hasToken ? 'no token' : (r.last_push_result ?? 'untested') }, ok ? 1 : 0)
  }
  head('family_photos', 'gauge', 'Photos in the slideshow'); line('family_photos', {}, one(`SELECT COUNT(*) n FROM photos`))
  head('family_device_log_rows', 'gauge', 'Rows in device_logs'); line('family_device_log_rows', {}, one(`SELECT COUNT(*) n FROM device_logs`))

  // Per-tablet health from the storage-report heartbeat
  const tablets = db.prepare(`
    SELECT ds.*, p.name AS patient FROM device_storage ds JOIN patients p ON p.device_id = ds.device_id
  `).all() as Record<string, any>[]
  const g = (name: string, help: string, pick: (r: Record<string, any>) => number) => {
    head(name, 'gauge', help)
    for (const r of tablets) line(name, { patient: r.patient }, pick(r))
  }
  g('family_tablet_last_report_age_seconds', 'Seconds since the tablet last reported', r => (now - r.reported_at) / 1000)
  g('family_tablet_battery_percent',         'Tablet battery level',                 r => r.battery_level)
  g('family_tablet_charging',                'Tablet charging (1/0)',                r => r.battery_charging)
  g('family_tablet_wifi_signal',             'Tablet Wi-Fi signal in bars (0-4)',          r => r.wifi_signal)
  g('family_tablet_wifi_connected',          'Tablet Wi-Fi connected (1/0)',         r => r.wifi_connected)
  g('family_tablet_lock_task_active',        'Tablet kiosk lock-task mode (1/0)',    r => r.lock_task_active)
  g('family_tablet_free_bytes',              'Tablet free storage',                  r => r.free_bytes)
  g('family_tablet_cache_bytes',             'Tablet photo cache size',              r => r.cache_bytes)
  g('family_tablet_cached_photos',           'Photos cached on the tablet',          r => r.cached_photo_count)
  g('family_tablet_ram_used_bytes',          'Tablet RAM used',                      r => r.ram_used_bytes)
  g('family_tablet_ram_total_bytes',         'Tablet RAM total',                     r => r.ram_total_bytes)
  g('family_tablet_uptime_seconds',          'Tablet uptime',                        r => r.uptime_ms / 1000)
  g('family_tablet_apk_version',             'Kiosk APK version on the tablet',      r => r.apk_version)
  g('family_tablet_total_bytes',             'Tablet total storage',                 r => r.total_bytes)
  g('family_tablet_ram_low_memory',          'Android low-memory flag (1/0)',        r => r.ram_low_memory)
  g('family_tablet_ring_volume',             'Tablet ring volume',                   r => r.volume_ring)
  g('family_tablet_bt_connected',            'Bluetooth audio connected (1/0)',      r => r.bt_connected)
  g('family_tablet_wifi_networks_visible',   'Wi-Fi networks the tablet can see',    r => { try { return JSON.parse(r.wifi_available).length } catch { return 0 } })
  head('family_tablet_info', 'gauge', 'Tablet identity (value is always 1)')
  for (const r of tablets) line('family_tablet_info', { patient: r.patient, model: `${r.device_manufacturer} ${r.device_model}`.trim(),
    android: r.android_version, ssid: r.wifi_ssid, timezone: r.timezone_str }, 1)

  // Recent log volume straight from device_logs (covers history from before this process started)
  head('family_tablet_log_lines_last_hour', 'gauge', 'Tablet log lines with logged_at in the last hour, by level')
  for (const r of db.prepare(`
    SELECT p.name AS patient, dl.level, COUNT(*) n FROM device_logs dl JOIN patients p ON p.device_id = dl.device_id
    WHERE dl.logged_at > ? GROUP BY p.name, dl.level`).all(now - 3600e3) as { patient: string; level: string; n: number }[])
    line('family_tablet_log_lines_last_hour', { patient: r.patient, level: r.level }, r.n)

  return out.join('\n') + '\n'
}

// Optional bearer token (secret file family_metrics_token or METRICS_TOKEN). Unset = no auth,
// which is only acceptable while the port is reachable on the swarm overlay alone. Off-site
// the port is published through the VM's Cloudflare tunnel and the token must be set.
function metricsToken(): string {
  try { return fs.readFileSync('/run/secrets/family_metrics_token', 'utf8').trim() } catch {}
  return process.env.METRICS_TOKEN || ''
}

function bearerOk(header: string | undefined, token: string): boolean {
  if (!token) return true
  const m = /^Bearer\s+(.+)$/i.exec(header || '')
  if (!m) return false
  const a = crypto.createHash('sha256').update(m[1].trim()).digest()
  const b = crypto.createHash('sha256').update(token).digest()
  return crypto.timingSafeEqual(a, b)
}

export function startMetricsServer(db: Database.Database, dbPath: string) {
  const port = parseInt(process.env.METRICS_PORT || '9464')
  const token = metricsToken()
  if (!token) console.warn('[metrics] no token set; /metrics is unauthenticated (LAN/overlay only)')
  http.createServer((req, res) => {
    if (req.url !== '/metrics') { res.writeHead(404).end(); return }
    if (!bearerOk(req.headers.authorization, token)) {
      inc('family_auth_failures_total', { scope: 'metrics' })
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end(); return
    }
    try {
      const body = render(db, dbPath)
      const headers: Record<string, string> = { 'Content-Type': 'text/plain; version=0.0.4' }
      if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
        headers['Content-Encoding'] = 'gzip'
        res.writeHead(200, headers).end(zlib.gzipSync(body))
      } else {
        res.writeHead(200, headers).end(body)
      }
    } catch (err) {
      console.error('[metrics]', err)
      res.writeHead(500).end()
    }
  }).listen(port, () => console.log(`[metrics] listening on :${port}${token ? ' (bearer auth)' : ''}`))
}
