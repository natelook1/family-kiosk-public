import { useState } from 'react'
import { canAutoEnroll } from '../lib/auth'

export default function SetupScreen({ onRegister }) {
  const [deviceId, setDeviceId] = useState('')
  const [code, setCode]         = useState('')
  const needCode = !canAutoEnroll()
  const [busy, setBusy]         = useState(false)
  const [error, setError]       = useState('')

  async function handleSubmit(e) {
    e.preventDefault()
    const id = deviceId.trim().toUpperCase()
    if (!id || (needCode && code.length !== 8)) return
    setBusy(true)
    setError('')
    try {
      await onRegister(id, code || undefined)
    } catch (err) {
      setError(/code/i.test(err?.message || '') ? 'That code is wrong or expired. Make a new one in the admin panel.' : 'Could not reach server. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="w-full h-full flex flex-col items-center justify-center bg-gray-950 p-8 animate-fade-in">
      <div className="w-full max-w-sm text-center">
        <div className="text-5xl mb-6">📱</div>
        <h1 className="text-3xl font-bold text-white mb-2">Family Kiosk</h1>
        <p className="text-gray-500 text-sm mb-10 leading-relaxed">
          Enter the device ID and the 8-digit setup code from the admin panel to link this tablet.
        </p>

        <form onSubmit={handleSubmit} className="space-y-4">
          <input
            type="text"
            value={deviceId}
            onChange={e => setDeviceId(e.target.value.toUpperCase())}
            placeholder="e.g. TABLET-001"
            maxLength={32}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="characters"
            spellCheck={false}
            className="w-full text-center text-2xl tracking-widest bg-gray-900 border border-gray-700 text-white rounded-2xl px-4 py-5 placeholder-gray-600 focus:outline-none focus:border-blue-500 touch-manipulation"
          />
          {needCode && (
            <input
              type="text" inputMode="numeric" value={code}
              onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
              placeholder="Setup code" autoComplete="off"
              className="w-full text-center text-2xl tracking-widest bg-gray-900 border border-gray-700 text-white rounded-2xl px-4 py-5 placeholder-gray-600 focus:outline-none focus:border-blue-500 touch-manipulation"
            />
          )}
          {error && <p className="text-red-400 text-sm">{error}</p>}
          <button
            type="submit"
            disabled={busy || !deviceId.trim() || (needCode && code.length !== 8)}
            className="w-full bg-blue-600 active:bg-blue-700 disabled:opacity-40 text-white text-lg font-semibold py-5 rounded-2xl transition-colors touch-manipulation"
          >
            {busy ? 'Connecting…' : 'Connect'}
          </button>
        </form>
      </div>
    </div>
  )
}
