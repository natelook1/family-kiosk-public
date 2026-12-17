import { useState, useEffect, useRef } from 'react'
import DevFrame from './components/DevFrame'
import SetupScreen from './components/SetupScreen'
import WaitingScreen from './components/WaitingScreen'
import KioskScreen from './components/KioskScreen'
import { authHeaders, kioskKey, ensureToken, enroll, hasToken, canAutoEnroll, clearToken } from './lib/auth'

const API_BASE = import.meta.env.VITE_API_BASE || '/webhook'
const API_ROOT = API_BASE.replace(/\/webhook\/?$/, '') || ''
const SYNC_INTERVAL = 15_000
const CALL_POLL_MS  = 3_000
const lastPrefetch = { key: '', at: 0 }   // photo prefetch de-dup across syncs
// No prefetch for the first 6 min after a page load: the APK's log uploader keeps only the
// newest 1,000 lines, and a startup prefetch buried the updater's startup logs (2026-11-22).
const PAGE_LOADED_AT = Date.now()

export default function App() {
  const [deviceId, setDeviceId]       = useState(() => localStorage.getItem('kiosk_device_id') || '')
  const [patientData, setPatientData] = useState(null)
  const [appState, setAppState]       = useState(() =>
    localStorage.getItem('kiosk_device_id') ? 'waiting' : 'setup'
  )
  const [battery, setBattery]         = useState(null)
  const [incomingCall, setIncomingCall] = useState(null) // { callId, roomName, contactName, profilePhotoUrl }
  const [isOnline, setIsOnline]       = useState(true)
  const syncFailCount                 = useRef(0)
  const syncAbort                     = useRef(null)


  // ── Native call wake-up (screen-off call detection via KioskCallService) ──
  useEffect(() => {
    const handler = (e) => {
      const call = e.detail
      if (call?.callId) setIncomingCall(prev =>
        prev?.callId === call.callId ? prev : call
      )
    }
    window.addEventListener('incomingCallFromNative', handler)
    return () => window.removeEventListener('incomingCallFromNative', handler)
  }, [])

  // Pre-warm mic/camera permission so WebView caches the origin grant before
  // the first call attempt — avoids NotAllowedError on first getUserMedia().
  useEffect(() => {
    async function prewarm() {
      try {
        const stream = await navigator.mediaDevices?.getUserMedia({ audio: true, video: false })
        stream?.getTracks().forEach(t => t.stop())
      } catch {}
    }
    prewarm()
  }, [])

  // ── Wake lock: keep screen on when kiosk is active ───────────
  const wakeLockRef = useRef(null)
  useEffect(() => {
    if (appState !== 'kiosk') return

    async function acquire() {
      try {
        wakeLockRef.current = await navigator.wakeLock?.request('screen')
      } catch {
        // Not supported or page not visible yet — will retry on visibilitychange
      }
    }

    function onVisibility() {
      if (document.visibilityState === 'visible') acquire()
    }

    acquire()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      wakeLockRef.current?.release()
      wakeLockRef.current = null
    }
  }, [appState])

  // ── Battery status ────────────────────────────────────────────
  useEffect(() => {
    if (!navigator.getBattery) return
    let bat = null

    async function init() {
      try {
        bat = await navigator.getBattery()
        const update = () => setBattery({ level: bat.level, charging: bat.charging })
        update()
        bat.addEventListener('levelchange',   update)
        bat.addEventListener('chargingchange', update)
      } catch {}
    }

    init()
    // Battery object is page-scoped and persists; no meaningful cleanup needed
  }, [])

  // ── API ───────────────────────────────────────────────────────
  async function registerDevice(id, code) {
    await enroll(id, code)
    const res = await fetch(`${API_BASE}/tablet/register`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({ deviceId: id }),
    })
    if (res.ok) {
      localStorage.setItem('kiosk_device_id', id)
      setDeviceId(id)
      setAppState('waiting')
    } else {
      throw new Error('Registration failed')
    }
  }

  async function syncData() {
    if (!deviceId) return
    syncAbort.current?.abort()
    syncAbort.current = new AbortController()
    try {
      await ensureToken(deviceId)
      const res = await fetch(`${API_BASE}/tablet/${deviceId}/sync?_t=${Date.now()}`, { headers: authHeaders(), signal: syncAbort.current.signal })
      if (res.status === 404) { setAppState('waiting'); setPatientData(null); return }
      if (res.status === 401 && hasToken()) {
        // Token revoked or replaced: drop it. Without the cutover key the tablet needs
        // a new enrollment code, so go back to the setup screen.
        console.warn('[KioskAuth] token rejected')
        clearToken()
        if (!canAutoEnroll()) { setAppState('setup'); return }
      }
      if (res.ok) {
        syncFailCount.current = 0
        setIsOnline(true)
        const data = await res.json()

        // Dispatch commands — command is either a legacy string or a structured object
        if (data.command) {
          console.log('[KioskSync] Command received:', JSON.stringify(data.command))
          const cmd = typeof data.command === 'string' ? { type: data.command } : data.command
          if (cmd.type === 'reload') { window.location.reload(); return }
          if (cmd.type === 'reset') { localStorage.removeItem('kiosk_device_id'); window.location.reload(); return }
          if (cmd.type === 'wifi-add' && window.Android?.addWifiNetwork) {
            window.Android.addWifiNetwork(cmd.ssid, cmd.password, cmd.security)
          }
          if (['restart', 'set-brightness', 'clear-cache', 'check-update'].includes(cmd.type)) {
            window.Android?.updateConfig?.(JSON.stringify(cmd))
          }
        }

        setPatientData(data)
        setAppState('kiosk')

        // Register patient context with native call service (enables screen-off call detection)
        window.Android?.setDeviceContext?.(deviceId, data.patientId, kioskKey())

        // Push all settings to native layer
        if (window.Android?.updateConfig && data.settings) {
          window.Android.updateConfig(JSON.stringify({
            unlockPin:        data.settings.unlockPin,
            restartHour:      data.settings.restartHour,
            ringVolume:       data.settings.ringVolume,
            screenTimeoutMs:  data.settings.screenTimeoutMs,
            timezone:         data.settings.timezone,
            fontScale:        data.settings.fontScale,
            orientation:      data.settings.orientation,
            btDeviceAddress:  data.settings.btDeviceAddress,
          }))
        }

        // Prefetch all photos (full + thumbnail) and contact avatars to local cache
        if (window.Android?.prefetchPhotos) {
          const urls = [
            ...(data.photos ?? []).flatMap(p =>
              p.thumbnailUrl ? [p.url, p.thumbnailUrl] : [p.url]
            ),
            ...(data.contacts ?? []).map(c => c.profilePhotoUrl).filter(Boolean),
          ]
          // Sync runs every 15 s; re-prefetching ~1,350 photos each time meant thousands of
          // file checks (and log lines that drowned the tablet's log upload). Only when the
          // list changes, plus a 30-minute refresh in case the cache lost files.
          const key = JSON.stringify(urls)
          if (urls.length && Date.now() - PAGE_LOADED_AT > 6 * 60_000 && (key !== lastPrefetch.key || Date.now() - lastPrefetch.at > 30 * 60_000)) {
            lastPrefetch.key = key
            lastPrefetch.at = Date.now()
            window.Android.prefetchPhotos(key)
          }
        }

        // Report device health metrics to backend
        if (window.Android?.getStorageInfo) {
          try {
            const info = JSON.parse(window.Android.getStorageInfo())
            fetch(`${API_BASE}/tablet/${deviceId}/storage-report`, {
              method: 'POST', headers: authHeaders(), body: JSON.stringify(info),
            }).then(r => {
              if (!r.ok) console.warn(`[KioskHealth] storage-report HTTP ${r.status}`)
            }).catch(e => console.warn(`[KioskHealth] storage-report failed: ${e?.message ?? e}`))
          } catch (e) {
            console.warn(`[KioskHealth] getStorageInfo failed: ${e?.message ?? e}`)
          }
        }
      }
    } catch (e) {
      if (e.name === 'AbortError') return
      // Offline — keep showing whatever we have
      syncFailCount.current += 1
      if (syncFailCount.current >= 2) setIsOnline(false)
    }
  }

  // ── Incoming call poll (family-initiated) ─────────────────────
  useEffect(() => {
    if (appState !== 'kiosk' || !patientData?.patientId) return
    // Long-poll: the server holds the request until the pending call changes (new call or the
    // ringing one cancelled) or 25 s pass, then we ask again straight away. Errors back off to
    // the old 3 s rhythm. A hard 35 s client timeout covers a connection that silently died.
    let abortController = null
    let stopped = false
    let have = ''
    let timer = null
    const poll = async () => {
      if (stopped) return
      abortController = new AbortController()
      const kill = setTimeout(() => abortController.abort(), 35_000)
      let ok = false
      try {
        const res = await fetch(`${API_ROOT}/kiosk/patient/${patientData.patientId}/incoming-call?deviceId=${encodeURIComponent(deviceId)}&wait=25&have=${encodeURIComponent(have)}&_t=${Date.now()}`, { headers: authHeaders(), signal: abortController.signal })
        if (res.ok) {
          const call = await res.json()
          have = call?.callId || ''
          ok = true
          setIncomingCall(prev => {
            if (!call) return null
            if (prev?.callId === call.callId) return prev // same call, no re-render
            return call
          })
        }
      } catch (e) {
        if (e.name !== 'AbortError') console.warn('incoming-call poll error', e)
      } finally {
        clearTimeout(kill)
      }
      if (!stopped) timer = setTimeout(poll, ok ? 250 : CALL_POLL_MS)
    }
    poll()
    return () => { stopped = true; clearTimeout(timer); abortController?.abort() }
  }, [appState, patientData?.patientId, deviceId])

  async function answerIncomingCall() {
    if (!incomingCall) return
    await fetch(`${API_ROOT}/kiosk/incoming-call/${incomingCall.callId}/answer`, { method: 'POST', headers: authHeaders() }).catch(() => {})
    setIncomingCall(null)
  }

  async function declineIncomingCall() {
    if (!incomingCall) return
    await fetch(`${API_ROOT}/kiosk/incoming-call/${incomingCall.callId}/decline`, { method: 'POST', headers: authHeaders() }).catch(() => {})
    setIncomingCall(null)
  }

  async function dismissCallRequest(requestId) {
    try {
      await fetch(`${API_BASE}/tablet/dismiss-call-request/${requestId}`, { method: 'POST', headers: authHeaders() })
      // Optimistically remove from local state so the banner disappears immediately
      setPatientData(d => d ? {
        ...d,
        callRequests: (d.callRequests ?? []).filter(r => r.requestId !== requestId),
      } : d)
    } catch {}
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (appState === 'setup') return
    syncData()
    const interval = setInterval(syncData, SYNC_INTERVAL)
    return () => { clearInterval(interval); syncAbort.current?.abort() }
  }, [deviceId])

  const screen = (
    <>
      {appState === 'setup'   && <SetupScreen onRegister={registerDevice} />}
      {appState === 'waiting' && <WaitingScreen deviceId={deviceId} />}
      {appState === 'kiosk'   && patientData && (
        <KioskScreen
          patient={patientData}
          battery={battery}
          isOnline={isOnline}
          onDismissCallRequest={dismissCallRequest}
          incomingCall={incomingCall}
          onAnswerIncomingCall={answerIncomingCall}
          onDeclineIncomingCall={declineIncomingCall}
        />
      )}
    </>
  )

  if (import.meta.env.PROD) {
    return (
      <div style={{ width: '100vw', height: '100vh', overflow: 'hidden', background: '#000' }}>
        {screen}
      </div>
    )
  }

  return <DevFrame>{screen}</DevFrame>
}
