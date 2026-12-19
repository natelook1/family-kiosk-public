import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getCallHistory } from '../api/patients'

const fmt = (ms) => new Date(ms).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const dur = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s` }
const CONN = { host: 'direct (LAN)', srflx: 'direct', prflx: 'direct', relay: 'relay (TURN)' }

// Who actually joined, from the server (LiveKit) and tablet events.
function outcome(events) {
  const joined = (prefix) => events.some(e => e.kind === 'participant_joined' && e.participant?.startsWith(prefix))
  const tablet = joined('patient-') || events.some(e => e.source === 'kiosk' && e.kind === 'start')
  const family = joined('family-') || events.some(e => e.kind === 'remote_joined')
  return { tablet, family }
}

function verdict(s, events) {
  const o = outcome(events)
  if (events.some(e => e.source === 'server' && e.kind === 'declined')) return ['Declined', 'text-gray-500'] // family tapped Decline
  if (o.tablet && !o.family) return ['Not answered', 'text-gray-500']  // tablet called, nobody picked up
  if (o.family && !o.tablet) return ['Missed', 'text-gray-500']        // family called, tablet never joined
  if (s.errors || s.reconnects) return ['Problems', 'text-red-600 dark:text-red-400']
  if (s.degraded || s.poorQualitySamples || (s.maxSendLossPct ?? 0) >= 5) return ['Struggled', 'text-amber-600']
  if (s.avgSendKbps == null) return ['Too short to measure', 'text-gray-400']
  return ['Good', 'text-green-600 dark:text-green-400']
}

function eventText(e) {
  const d = e.data || {}
  if (e.kind === 'stats') {
    const parts = [
      d.candidateType && `${CONN[d.candidateType] || d.candidateType}/${d.protocol}`,
      d.sendKbps != null && `up ${d.sendKbps} kbps`, d.recvKbps != null && `down ${d.recvKbps} kbps`,
      d.sendLossPct != null && `up loss ${d.sendLossPct}%`, d.recvLossPct != null && `down loss ${d.recvLossPct}%`,
      d.rttMs != null && `rtt ${d.rttMs} ms`, d.sendHeight && `${d.sendHeight}p@${Math.round(d.sendFps || 0)}`,
      d.limitation && `limited: ${d.limitation}`, d.level ? `level ${d.level}` : null,
    ].filter(Boolean)
    return parts.join(' · ')
  }
  return Object.keys(d).length ? JSON.stringify(d) : ''
}

function Call({ c }) {
  const [open, setOpen] = useState(false)
  const s = c.summary
  const [label, cls] = verdict(s, c.events)
  return (
    <div className="border dark:border-gray-700 rounded-md">
      <button onClick={() => setOpen(o => !o)} className="w-full text-left px-3 py-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <span className="font-medium text-gray-800 dark:text-gray-200">{fmt(c.started)}</span>
        <span className="text-gray-500">{dur(c.ended - c.started)}</span>
        <span className={`font-medium ${cls}`}>{label}</span>
        {s.connection && <span className="text-gray-500">{s.connection}</span>}
        {s.avgSendKbps != null && <span className="text-gray-500">tablet up ~{s.avgSendKbps} kbps</span>}
        {s.maxSendLossPct != null && <span className="text-gray-500">max loss {s.maxSendLossPct}%</span>}
        {s.reconnects > 0 && <span className="text-red-600">{s.reconnects} reconnect(s)</span>}
        {s.degraded && <span className="text-amber-600">quality lowered</span>}
      </button>
      {open && (
        <div className="border-t dark:border-gray-700 px-3 py-2 max-h-80 overflow-auto font-mono text-xs space-y-0.5">
          {c.events.map((e, i) => (
            <div key={i} className="text-gray-600 dark:text-gray-400">
              <span className="text-gray-400">{new Date(e.at).toLocaleTimeString()}</span>{' '}
              <span className={e.source !== 'kiosk' ? 'text-violet-600' : 'text-blue-600'}>{e.source !== 'kiosk' ? 'server' : 'tablet'}</span>{' '}
              <span className="font-semibold">{e.kind}</span>{e.participant && e.source === 'livekit' ? ` ${e.participant}` : ''}{' '}
              {eventText(e)}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default function CallHistory({ patientId }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['call-history', patientId],
    queryFn: () => getCallHistory(patientId),
    refetchInterval: 30_000,
  })
  if (isLoading) return <p className="text-sm text-gray-400">Loading…</p>
  if (error) return <p className="text-sm text-red-500">{error.message}</p>
  if (!data.calls.length) return <p className="text-sm text-gray-500">No calls recorded yet. Calls are traced from now on (kept 30 days).</p>
  return (
    <div className="space-y-2">
      <p className="text-xs text-gray-400">Click a call for its full trace. "Tablet up" is what the tablet could send; low numbers or loss mean the tablet's Wi-Fi is the bottleneck.</p>
      {data.calls.map(c => <Call key={c.roomName} c={c} />)}
    </div>
  )
}
