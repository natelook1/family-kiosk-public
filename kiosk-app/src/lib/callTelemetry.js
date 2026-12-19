// Call telemetry + adaptive quality for the kiosk call screen.
//
// Every 10 s it samples WebRTC stats (connection type, bitrate, loss, RTT) and posts
// them with any call events to /webhook/tablet/call-telemetry, so a bad call can be
// diagnosed afterwards from the admin UI.
//
// Adaptive quality: full quality by default. Only when the call is struggling
// (LiveKit reports "poor" quality, or the encoder says it's bandwidth-limited / losing
// packets) does it step the camera down: level 1 = 360p/15fps/~350 kbps,
// level 2 = 240p/10fps/~150 kbps. Audio is never touched. After ~60 s of good
// conditions it steps back up one level.
import { RoomEvent, Track, ConnectionQuality } from 'livekit-client'
import { kioskKey } from './auth'

const API_BASE = import.meta.env.VITE_API_BASE || '/webhook'

const SAMPLE_MS = 10_000
const LEVELS = [
  null,                                                        // 0: full quality (LiveKit defaults)
  { width: 640, height: 360, frameRate: 15, maxBitrate: 350_000 },
  { width: 426, height: 240, frameRate: 10, maxBitrate: 150_000 },
]
const BAD_SAMPLES_TO_DEGRADE = 2   // 20 s of trouble
const GOOD_SAMPLES_TO_RESTORE = 6  // 60 s of good conditions

export function startCallTelemetry(room, roomName, extra = {}) {
  const queue = []
  let stopped = false
  let prev = null            // previous cumulative counters for rate calculation
  let level = 0
  let bad = 0, good = 0
  let lastQuality = null
  const startedAt = Date.now()

  const push = (kind, data) => { queue.push({ at: Date.now(), kind, data }) }

  async function flush() {
    if (!queue.length) return
    const events = queue.splice(0, queue.length)
    try {
      await fetch(`${API_BASE}/tablet/call-telemetry`, {
        method: 'POST',
        headers: { 'x-api-key': kioskKey(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomName, events }),
        keepalive: true,
      })
    } catch {
      // Network trouble is exactly when we lose these; keep the newest few for next time.
      queue.unshift(...events.slice(-20))
    }
  }

  push('start', { ua: navigator.userAgent, ...extra })

  // ── LiveKit events ─────────────────────────────────────────
  const onQuality = (q, participant) => {
    if (participant !== room.localParticipant) return
    const quality = q === ConnectionQuality.Excellent ? 'excellent' : q === ConnectionQuality.Good ? 'good'
      : q === ConnectionQuality.Poor ? 'poor' : q === ConnectionQuality.Lost ? 'lost' : 'unknown'
    lastQuality = quality
    push('quality', { quality })
  }
  const onReconnecting = () => push('reconnecting')
  const onReconnected  = () => push('reconnected')
  const onSigReconnecting = () => push('signal_reconnecting')
  const onDisconnected = (reason) => { push('disconnected', { reason }); flush() }
  const onJoin  = (p) => push('remote_joined', { name: p.name })
  const onLeave = (p) => push('remote_left', { name: p.name })
  const onSubFail = (sid, p, reason) => push('error', { where: 'subscribe', sid, name: p?.name, reason: String(reason ?? '') })
  const onMediaErr = (e) => push('error', { where: 'media_devices', message: e?.message })
  room.on(RoomEvent.ConnectionQualityChanged, onQuality)
  room.on(RoomEvent.Reconnecting, onReconnecting)
  room.on(RoomEvent.Reconnected, onReconnected)
  room.on(RoomEvent.SignalReconnecting, onSigReconnecting)
  room.on(RoomEvent.Disconnected, onDisconnected)
  room.on(RoomEvent.ParticipantConnected, onJoin)
  room.on(RoomEvent.ParticipantDisconnected, onLeave)
  room.on(RoomEvent.TrackSubscriptionFailed, onSubFail)
  room.on(RoomEvent.MediaDevicesError, onMediaErr)

  // ── Stats sampling ─────────────────────────────────────────
  function localVideoTrack() {
    const pub = room.localParticipant.getTrackPublication(Track.Source.Camera)
    return pub?.track || null
  }

  async function collectStats() {
    const pc = room.engine?.pcManager
    const pubPc = pc?.publisher?.getStats ? pc.publisher : pc?.publisher?._pc
    const subPc = pc?.subscriber?.getStats ? pc.subscriber : pc?.subscriber?._pc
    const reports = []
    for (const p of [pubPc, subPc]) { try { if (p?.getStats) reports.push(await p.getStats()) } catch {} }
    if (!reports.length) return null

    let bytesSent = 0, bytesRecv = 0, pktSent = 0, pktLostRemote = 0, pktRecv = 0, pktLost = 0
    let rttMs = null, candidateType = null, protocol = null, relayProtocol = null
    let limitation = null, sendFps = null, sendHeight = null, recvFps = null, freezeCount = 0
    for (const rep of reports) {
      const byId = new Map(); rep.forEach(s => byId.set(s.id, s))
      rep.forEach(s => {
        if (s.type === 'outbound-rtp') {
          bytesSent += s.bytesSent || 0; pktSent += s.packetsSent || 0
          if (s.kind === 'video') {
            if (s.qualityLimitationReason && s.qualityLimitationReason !== 'none') limitation = s.qualityLimitationReason
            if (s.framesPerSecond != null) sendFps = Math.max(sendFps ?? 0, s.framesPerSecond)
            if (s.frameHeight != null) sendHeight = Math.max(sendHeight ?? 0, s.frameHeight)
          }
        } else if (s.type === 'remote-inbound-rtp') {
          pktLostRemote += Math.max(0, s.packetsLost || 0)
          if (s.roundTripTime != null) rttMs = Math.max(rttMs ?? 0, Math.round(s.roundTripTime * 1000))
        } else if (s.type === 'inbound-rtp') {
          bytesRecv += s.bytesReceived || 0; pktRecv += s.packetsReceived || 0; pktLost += Math.max(0, s.packetsLost || 0)
          if (s.kind === 'video') {
            if (s.framesPerSecond != null) recvFps = Math.max(recvFps ?? 0, s.framesPerSecond)
            freezeCount += s.freezeCount || 0
          }
        } else if (s.type === 'candidate-pair' && (s.nominated || s.selected) && s.state === 'succeeded') {
          const local = byId.get(s.localCandidateId)
          if (local && !candidateType) {
            candidateType = local.candidateType; protocol = local.protocol; relayProtocol = local.relayProtocol || null
          }
          if (rttMs == null && s.currentRoundTripTime != null) rttMs = Math.round(s.currentRoundTripTime * 1000)
        }
      })
    }
    const cur = { t: Date.now(), bytesSent, bytesRecv, pktSent, pktLostRemote, pktRecv, pktLost }
    let sendKbps = null, recvKbps = null, sendLossPct = null, recvLossPct = null
    if (prev) {
      const dt = (cur.t - prev.t) / 1000
      sendKbps = Math.round(((cur.bytesSent - prev.bytesSent) * 8) / 1000 / dt)
      recvKbps = Math.round(((cur.bytesRecv - prev.bytesRecv) * 8) / 1000 / dt)
      const dSent = cur.pktSent - prev.pktSent, dLostR = cur.pktLostRemote - prev.pktLostRemote
      const dRecv = cur.pktRecv - prev.pktRecv, dLost = cur.pktLost - prev.pktLost
      sendLossPct = dSent > 0 ? Math.round((Math.max(0, dLostR) / dSent) * 1000) / 10 : null
      recvLossPct = dRecv + dLost > 0 ? Math.round((Math.max(0, dLost) / (dRecv + dLost)) * 1000) / 10 : null
    }
    prev = cur
    return { candidateType, protocol, relayProtocol, rttMs, sendKbps, recvKbps, sendLossPct, recvLossPct,
             limitation, sendFps, sendHeight, recvFps, freezeCount, level, quality: lastQuality }
  }

  async function applyLevel(next, why) {
    const track = localVideoTrack()
    if (!track || next === level) return
    const cfg = LEVELS[next]
    try {
      const sender = track.sender
      if (sender) {
        const params = sender.getParameters()
        for (const enc of params.encodings || []) {
          if (cfg) { enc.maxBitrate = cfg.maxBitrate; enc.maxFramerate = cfg.frameRate }
          else { delete enc.maxBitrate; delete enc.maxFramerate }
        }
        await sender.setParameters(params)
      }
      if (cfg) await track.mediaStreamTrack.applyConstraints({ width: cfg.width, height: cfg.height, frameRate: cfg.frameRate })
      else await track.mediaStreamTrack.applyConstraints({ width: 1280, height: 720, frameRate: 30 })
      push(next > level ? 'degrade' : 'restore', { from: level, to: next, why })
      level = next
    } catch (e) {
      push('error', { where: 'apply_level', message: e?.message })
    }
  }

  async function tick() {
    if (stopped) return
    const s = await collectStats().catch(e => { push('error', { where: 'stats', message: e?.message }); return null })
    if (s) {
      push('stats', s)
      // WebRTC reports "bandwidth" while its estimator ramps up at the start of every
      // call, and LiveKit pauses video nobody is watching. Neither means trouble, so the
      // bandwidth reading only counts after 20 s with someone else in the room, and
      // nothing is judged while the tablet is alone.
      const alone = (room.remoteParticipants?.size ?? 0) === 0
      const warmedUp = Date.now() - startedAt >= 20_000
      const struggling = !alone && (lastQuality === 'poor' || lastQuality === 'lost' ||
        (warmedUp && s.limitation === 'bandwidth') || (s.sendLossPct ?? 0) >= 5 || (s.rttMs ?? 0) >= 800)
      if (alone) { bad = 0 }
      else if (struggling) { bad++; good = 0 } else { good++; bad = 0 }
      if (bad >= BAD_SAMPLES_TO_DEGRADE && level < LEVELS.length - 1) {
        await applyLevel(level + 1, { quality: lastQuality, limitation: s.limitation, sendLossPct: s.sendLossPct, rttMs: s.rttMs })
        bad = 0
      } else if (good >= GOOD_SAMPLES_TO_RESTORE && level > 0) {
        await applyLevel(level - 1, 'good for 60s')
        good = 0
      }
    }
    flush()
  }

  const timer = setInterval(tick, SAMPLE_MS)
  setTimeout(tick, 3_000) // early first sample so short calls still get a baseline

  return {
    event: push,
    stop(reason) {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      room.off(RoomEvent.ConnectionQualityChanged, onQuality)
      room.off(RoomEvent.Reconnecting, onReconnecting)
      room.off(RoomEvent.Reconnected, onReconnected)
      room.off(RoomEvent.SignalReconnecting, onSigReconnecting)
      room.off(RoomEvent.Disconnected, onDisconnected)
      room.off(RoomEvent.ParticipantConnected, onJoin)
      room.off(RoomEvent.ParticipantDisconnected, onLeave)
      room.off(RoomEvent.TrackSubscriptionFailed, onSubFail)
      room.off(RoomEvent.MediaDevicesError, onMediaErr)
      push('end', { reason, level })
      flush()
    },
  }
}

// Fire-and-forget event for failures before a room exists (e.g. connect error).
export function reportCallEvent(roomName, kind, data) {
  if (!roomName) return
  fetch(`${API_BASE}/tablet/call-telemetry`, {
    method: 'POST',
    headers: { 'x-api-key': kioskKey(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName, events: [{ at: Date.now(), kind, data }] }),
    keepalive: true,
  }).catch(() => {})
}
