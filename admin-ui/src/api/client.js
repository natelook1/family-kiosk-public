import axios from 'axios'
import { oidcEnabled, getAccessToken, signIn } from '../lib/auth'

const client = axios.create({
  // Same-origin: functions/webhook/[[path]].js proxies to the API and
  // forwards our Authentik access token.
  // No API key in the browser.
  baseURL: '/webhook',
  timeout: 15000,
  headers: { 'Content-Type': 'application/json' },
})

if (oidcEnabled) {
  client.interceptors.request.use(async (config) => {
    const token = await getAccessToken()
    if (!token) { signIn(); throw new axios.Cancel('signing in') }
    config.headers.Authorization = `Bearer ${token}`
    return config
  })
}

client.interceptors.response.use(
  (res) => res.data,
  async (err) => {
    const cfg = err.config
    // A 401 with a token we thought was good: refresh once and retry, else sign in again.
    if (oidcEnabled && err.response?.status === 401 && cfg && !cfg._retried) {
      cfg._retried = true
      const token = await getAccessToken({ force: true })
      if (token) { cfg.headers.Authorization = `Bearer ${token}`; return client(cfg) }
      signIn()
    }
    const message = err.response?.data?.message || err.response?.data?.error || err.message || 'Request failed'
    return Promise.reject(new Error(message))
  }
)

export default client
