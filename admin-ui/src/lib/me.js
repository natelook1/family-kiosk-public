import { useQuery } from '@tanstack/react-query'
import client from '../api/client'

// Who is signed in: { email, role: 'site' | 'patient', patients: [...] }.
// The server enforces roles on every route; this only hides what a role can't use.
export function useMe() {
  const { data } = useQuery({ queryKey: ['me'], queryFn: () => client.get('/admin/me'), staleTime: 5 * 60_000 })
  return { me: data, isSite: data?.role === 'site' }
}
