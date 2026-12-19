// Authentik OIDC sign-in (authorization code + PKCE, public client).
// Tokens live in localStorage so a signed-in admin stays signed in between visits;
// the refresh token keeps that going for about a month. Token calls go through
// the same-origin relay functions/auth/token.js.
const ISSUER = (import.meta.env.VITE_OIDC_ISSUER || '').replace(/\/?$/, '/')
const CLIENT_ID = import.meta.env.VITE_OIDC_CLIENT_ID || ''
const AUTHORIZE_URL = new URL('../authorize/', ISSUER || 'https://x/a/').href
const END_SESSION_URL = ISSUER ? `${ISSUER}end-session/` : ''
const SCOPE = 'openid profile email offline_access'
const STORE = 'oidc.tokens'
const PENDING = 'oidc.pending'

export const oidcEnabled = Boolean(ISSUER && CLIENT_ID)
const redirectUri = () => `${location.origin}/auth/callback`

let tokens = JSON.parse(localStorage.getItem(STORE) || 'null')
let refreshing = null

function save(t) {
  tokens = t
  if (t) localStorage.setItem(STORE, JSON.stringify(t))
  else localStorage.removeItem(STORE)
}

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)))

async function tokenRequest(params) {
  const res = await fetch('/auth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  })
  if (!res.ok) throw Object.assign(new Error(`token endpoint ${res.status}`), { status: res.status })
  const d = await res.json()
  return {
    access_token: d.access_token,
    id_token: d.id_token || tokens?.id_token,
    refresh_token: d.refresh_token || tokens?.refresh_token,
    expires_at: Date.now() + (d.expires_in - 60) * 1000,
  }
}

export function isSignedIn() { return Boolean(tokens) }

export async function signIn() {
  const verifier = random(32)
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  const state = random(16)
  const back = location.pathname + location.search
  sessionStorage.setItem(PENDING, JSON.stringify({ state, verifier, back: back.startsWith('/auth/') ? '/' : back }))
  const url = new URL(AUTHORIZE_URL)
  url.search = new URLSearchParams({
    response_type: 'code', client_id: CLIENT_ID, redirect_uri: redirectUri(), scope: SCOPE,
    state, code_challenge: challenge, code_challenge_method: 'S256',
  })
  location.assign(url.href)
}

// On /auth/callback: swap the code for tokens. Returns the path to go back to.
export async function finishSignIn() {
  const q = new URLSearchParams(location.search)
  const pending = JSON.parse(sessionStorage.getItem(PENDING) || 'null')
  sessionStorage.removeItem(PENDING)
  if (q.get('error')) throw new Error(q.get('error_description') || q.get('error'))
  if (!pending || q.get('state') !== pending.state || !q.get('code')) throw new Error('Sign-in did not complete. Try again.')
  save(await tokenRequest({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: redirectUri(), code_verifier: pending.verifier }))
  return pending.back || '/'
}

export function signOut() {
  const idToken = tokens?.id_token
  save(null)
  if (END_SESSION_URL && idToken) {
    const url = new URL(END_SESSION_URL)
    url.search = new URLSearchParams({ id_token_hint: idToken, post_logout_redirect_uri: location.origin + '/' })
    location.assign(url.href)
  } else location.assign('/')
}

// A valid access token, refreshing when needed. Null = signed out.
export async function getAccessToken({ force = false } = {}) {
  if (!tokens) return null
  if (!force && Date.now() < tokens.expires_at) return tokens.access_token
  if (!tokens.refresh_token) { save(null); return null }
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })
    .then((t) => { save(t); return t.access_token })
    .catch((e) => {
      // Only a definite rejection signs out; a network blip keeps the session.
      if (e.status >= 400 && e.status < 500) save(null)
      return null
    })
    .finally(() => { refreshing = null })
  return refreshing
}
