import { useState, useEffect } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getAlertSettings, updateAlertSettings, testAlert } from '../api/patients'

const input = 'w-full rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm text-gray-800 dark:text-gray-200'
const label = 'text-sm font-medium text-gray-800 dark:text-gray-200'
const hint  = 'text-xs text-gray-400 dark:text-gray-500 mt-0.5'

const KIND_LABEL = { offline: 'Tablet offline', battery: 'Battery low' }

export default function AlertSettings({ patientId, hasDevice }) {
  const qc = useQueryClient()
  const { data: saved, isLoading } = useQuery({
    queryKey: ['alert-settings', patientId],
    queryFn:  () => getAlertSettings(patientId),
    refetchInterval: 60_000,
  })

  const [form, setForm] = useState(null)
  useEffect(() => {
    if (saved && !form) setForm({ ...saved, emailTo: (saved.emailTo || []).join(', ') })
  }, [saved])

  const save = useMutation({
    mutationFn: () => updateAlertSettings(patientId, form),
    onSuccess:  (data) => {
      qc.setQueryData(['alert-settings', patientId], data)
      setForm({ ...data, emailTo: (data.emailTo || []).join(', ') })
    },
  })
  const test = useMutation({ mutationFn: () => testAlert(patientId) })

  if (isLoading || !form) return <p className="text-sm text-gray-400 dark:text-gray-500">Loading…</p>

  const set = (k) => (v) => setForm(f => ({ ...f, [k]: v }))
  const savedEmail = (saved.emailTo || []).join(', ')
  const isDirty = form.enabled !== saved.enabled || form.discordWebhook !== saved.discordWebhook ||
    form.emailTo !== savedEmail || form.offlineMinutes !== saved.offlineMinutes ||
    form.batteryPct !== saved.batteryPct || form.notifyRecovery !== saved.notifyRecovery

  return (
    <div className="space-y-6">
      {!hasDevice && <p className="text-sm text-amber-600">No tablet is paired to this patient yet, so nothing will be checked.</p>}

      {saved.firing?.length > 0 && (
        <div className="rounded-md bg-red-50 dark:bg-red-900/30 px-3 py-2 text-sm text-red-700 dark:text-red-300">
          Firing now: {saved.firing.map(f => `${KIND_LABEL[f.kind] || f.kind} (since ${new Date(f.since).toLocaleString()})`).join(' · ')}
        </div>
      )}

      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <span className={label}>Send alerts for this tablet</span>
            <p className={hint}>Checked every minute. You get one message when a problem starts, a reminder every 12 hours while it lasts, and an all-clear when it's fixed.</p>
          </div>
          <button type="button" onClick={() => set('enabled')(!form.enabled)}
            className={`relative ml-4 inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors ${form.enabled ? 'bg-blue-600' : 'bg-gray-300 dark:bg-gray-600'}`}>
            <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${form.enabled ? 'translate-x-4' : 'translate-x-1'}`} />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <span className={label}>Offline after</span>
            <div className="mt-1 flex items-center gap-2">
              <input type="number" min={5} max={1440} value={form.offlineMinutes}
                onChange={(e) => set('offlineMinutes')(Number(e.target.value))} className={input} />
              <span className="text-sm text-gray-500">min</span>
            </div>
          </div>
          <div>
            <span className={label}>Battery below</span>
            <div className="mt-1 flex items-center gap-2">
              <input type="number" min={5} max={90} value={form.batteryPct}
                onChange={(e) => set('batteryPct')(Number(e.target.value))} className={input} />
              <span className="text-sm text-gray-500">%</span>
            </div>
            <p className={hint}>Only while not charging.</p>
          </div>
        </div>

        <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
          <input type="checkbox" checked={form.notifyRecovery} onChange={(e) => set('notifyRecovery')(e.target.checked)} />
          Send an all-clear when the problem is fixed
        </label>
      </section>

      <section className="space-y-4 pt-2 border-t dark:border-gray-700">
        <h3 className="text-sm font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Where to send</h3>
        <div>
          <span className={label}>Discord webhook URL</span>
          <p className={hint}>Discord channel → Edit Channel → Integrations → Webhooks → Copy URL.</p>
          <input type="url" value={form.discordWebhook} placeholder="https://discord.com/api/webhooks/…"
            onChange={(e) => set('discordWebhook')(e.target.value.trim())} className={`${input} mt-1`} />
        </div>
        <div>
          <span className={label}>Email</span>
          <p className={hint}>Comma-separated for more than one person.</p>
          <input type="text" value={form.emailTo} placeholder="name@example.com"
            disabled={!saved.emailAvailable}
            onChange={(e) => set('emailTo')(e.target.value)} className={`${input} mt-1 disabled:opacity-50`} />
          {!saved.emailAvailable && <p className="text-xs text-amber-600 mt-1">Email sending isn't configured on the server yet (SMTP settings). Discord works now.</p>}
        </div>
      </section>

      <div className="flex flex-wrap items-center gap-3">
        <button onClick={() => save.mutate()} disabled={!isDirty || save.isPending}
          className="px-4 py-1.5 rounded-md text-sm font-medium bg-blue-600 text-white disabled:opacity-40">
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
        <button onClick={() => test.mutate()} disabled={isDirty || test.isPending || (!saved.discordWebhook && !saved.emailTo?.length)}
          className="px-4 py-1.5 rounded-md text-sm font-medium border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 disabled:opacity-40">
          {test.isPending ? 'Sending…' : 'Send test'}
        </button>
        {save.isError && <span className="text-xs text-red-500">{save.error.message}</span>}
        {save.isSuccess && !isDirty && <span className="text-xs text-green-600 dark:text-green-400">Saved.</span>}
        {test.isError && <span className="text-xs text-red-500">{test.error.message}</span>}
        {test.isSuccess && (
          <span className="text-xs text-gray-600 dark:text-gray-300">
            {Object.entries(test.data.results).map(([ch, r]) => `${ch}: ${r === 'ok' ? 'sent ✓' : r}`).join(' · ')}
          </span>
        )}
      </div>
    </div>
  )
}
