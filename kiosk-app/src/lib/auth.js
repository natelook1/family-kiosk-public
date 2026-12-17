// Kiosk auth: each tablet has its own token from POST /tablet-enroll, kept in
// localStorage and mirrored to the APK (setDeviceContext) for its native calls.
// New or reset tablets enroll with a one-time 8-digit code from the admin panel.
// The shared kiosk key that used to ship in this bundle is gone (2026-12-14);
// SHARED_KEY stays empty even if the Pages project still sets VITE_API_KEY.
const API_BASE = import.meta.env.VITE_API_BASE || '/webhook'
const API_ROOT = API_BASE.replace(/\/webhook\/?$/, '') || ''
const SHARED_KEY = ''
const TOKEN = 'kiosk_token'

export function kioskKey() {
  let t = localStorage.getItem(TOKEN)
  if (!t) {
    // WebView storage wiped: the APK (75+) keeps a copy from setDeviceContext.
    try { t = window.Android?.getKioskToken?.() || '' } catch { t = '' }
    if (t) { localStorage.setItem(TOKEN, t); console.log('[KioskAuth] token restored from native') }
  }
  return t || SHARED_KEY
}
export function authHeaders() {
  return { 'x-api-key': kioskKey(), 'Content-Type': 'application/json' }
}
export function hasToken() { return !!localStorage.getItem(TOKEN) }
export function canAutoEnroll() { return !!SHARED_KEY }
export function clearToken() { localStorage.removeItem(TOKEN) }

// Get a token for this device: with an enrollment code, or (cutover) the shared key.
export async function enroll(deviceId, code) {
  const headers = { 'Content-Type': 'application/json' }
  if (!code && SHARED_KEY) headers['x-api-key'] = SHARED_KEY
  const res = await fetch(`${API_ROOT}/tablet-enroll`, { method: 'POST', headers, body: JSON.stringify({ deviceId, code: code || undefined }) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.token) throw new Error(data.error || `Enrollment failed (${res.status})`)
  localStorage.setItem(TOKEN, data.token)
  console.log('[KioskAuth] device token stored')
  return data.token
}

// Called before each sync: an existing tablet swaps the shared key for a token once.
export async function ensureToken(deviceId) {
  if (hasToken() || !SHARED_KEY || !deviceId) return
  try { await enroll(deviceId) } catch (e) { console.warn('[KioskAuth] auto-enroll failed:', e.message) }
}
