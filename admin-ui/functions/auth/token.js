// Same-origin relay to Authentik's token endpoint. The provider is a confidential
// client: the browser does the PKCE half, this function adds the client secret
// (Pages secret FAMILY_OIDC_CLIENT_SECRET), so the secret never reaches a browser.
// Only the two grants the admin UI uses get through.
const TOKEN_URL = 'https://authentik.looknet.ca/application/o/token/'

export async function onRequestPost({ request, env }) {
  const form = new URLSearchParams(await request.text())
  const grant = form.get('grant_type')
  if (!['authorization_code', 'refresh_token'].includes(grant) || form.get('client_id') !== env.VITE_OIDC_CLIENT_ID)
    return Response.json({ error: 'invalid_request' }, { status: 400 })
  if (grant === 'authorization_code' && !form.get('code_verifier'))
    return Response.json({ error: 'invalid_request' }, { status: 400 })
  form.set('client_secret', env.FAMILY_OIDC_CLIENT_SECRET || '')
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
  })
  return new Response(res.body, {
    status: res.status,
    headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store' },
  })
}
