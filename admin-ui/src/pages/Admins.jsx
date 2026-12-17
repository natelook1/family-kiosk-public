import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import client from '../api/client'
import { getPatients } from '../api/patients'
import { useMe } from '../lib/me'

// Site admins only: who can sign in to this admin panel, and what they can touch.
// People also need to be in the Authentik group Family-Kiosk-Admin to get past the login.
export default function Admins() {
  const qc = useQueryClient()
  const { me, isSite } = useMe()
  const { data } = useQuery({ queryKey: ['admins'], queryFn: () => client.get('/admin/admins'), enabled: isSite })
  const { data: pd } = useQuery({ queryKey: ['patients'], queryFn: getPatients, enabled: isSite })
  const patients = pd?.patients ?? pd ?? []
  const empty = { email: '', role: 'patient', patientIds: [], contactId: '' }
  const [form, setForm] = useState(empty)
  const contactPatient = form.patientIds[0]
  const { data: cd } = useQuery({ queryKey: ['contacts', contactPatient], queryFn: () => client.get(`/admin/contacts/list?patientId=${contactPatient}`), enabled: isSite && !!contactPatient })
  const contacts = cd?.contacts ?? []
  const save = useMutation({
    mutationFn: (a) => client.put('/admin/admins', a),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admins'] }); setForm(empty) },
  })
  const remove = useMutation({
    mutationFn: (email) => client.delete(`/admin/admins?email=${encodeURIComponent(email)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admins'] }),
  })
  if (me && !isSite) return <p className="text-sm text-gray-500">Only the site admin can manage admins.</p>
  const name = (id) => patients.find(p => p.patientId === id)?.name || id
  const toggle = (id) => setForm(f => ({ ...f, patientIds: f.patientIds.includes(id) ? f.patientIds.filter(x => x !== id) : [...f.patientIds, id] }))

  return (
    <div className="space-y-8 max-w-2xl">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Admins</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
          Site admins can do everything. Patient admins manage contacts, photos, settings and pairing for their patients only.
          Everyone here also needs the Authentik group <span className="font-mono">Family-Kiosk-Admin</span>.
        </p>
      </div>
      <ul className="divide-y dark:divide-gray-700 bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700">
        {(data?.admins ?? []).map(a => (
          <li key={a.email} className="p-4 flex items-center justify-between gap-4">
            <div>
              <p className="font-medium text-gray-900 dark:text-white">{a.email}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {a.role === 'site' ? 'Site admin' : `Patient admin: ${a.patientIds.map(name).join(', ') || 'no patients'}`}
                {' · '}{a.lastSeen ? `last seen ${new Date(a.lastSeen).toLocaleString()}` : 'never signed in'}
              </p>
            </div>
            <div className="flex gap-3 text-sm">
              <button className="text-blue-600" onClick={() => setForm({ email: a.email, role: a.role, patientIds: a.patientIds, contactId: a.contactId || '' })}>Edit</button>
              {a.email !== me?.email && <button className="text-red-500" onClick={() => confirm(`Remove ${a.email}?`) && remove.mutate(a.email)}>Remove</button>}
            </div>
          </li>
        ))}
      </ul>
      <form className="space-y-3 bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4"
        onSubmit={(e) => { e.preventDefault(); save.mutate(form) }}>
        <h2 className="font-semibold text-gray-900 dark:text-white">Add or change an admin</h2>
        <input className="w-full border rounded px-3 py-2 text-sm dark:bg-gray-900 dark:border-gray-600 dark:text-white" placeholder="email (their Authentik login)"
          value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} />
        <select className="border rounded px-3 py-2 text-sm dark:bg-gray-900 dark:border-gray-600 dark:text-white" value={form.role}
          onChange={e => setForm(f => ({ ...f, role: e.target.value }))}>
          <option value="patient">Patient admin</option>
          <option value="site">Site admin</option>
        </select>
        {form.role === 'patient' && (
          <div className="flex flex-wrap gap-3">
            {patients.map(p => (
              <label key={p.patientId} className="text-sm text-gray-700 dark:text-gray-300 flex items-center gap-1">
                <input type="checkbox" checked={form.patientIds.includes(p.patientId)} onChange={() => toggle(p.patientId)} /> {p.name}
              </label>
            ))}
          </div>
        )}
        {form.patientIds.length > 0 && (
          <label className="block text-sm text-gray-700 dark:text-gray-300">
            Is this person one of the contacts? It marks them in the contacts list.
            <select className="mt-1 block border rounded px-3 py-2 text-sm dark:bg-gray-900 dark:border-gray-600 dark:text-white" value={form.contactId}
              onChange={e => setForm(f => ({ ...f, contactId: e.target.value }))}>
              <option value="">Not a contact</option>
              {contacts.map(c => <option key={c.contactId} value={c.contactId}>{c.name}</option>)}
            </select>
          </label>
        )}
        <button className="text-sm bg-blue-600 text-white px-3 py-1.5 rounded hover:bg-blue-700 disabled:opacity-50" disabled={!form.email || save.isPending}>Save</button>
        {save.isError && <p className="text-xs text-red-500">{save.error.message}</p>}
      </form>
    </div>
  )
}
