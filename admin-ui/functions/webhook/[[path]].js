// Same-origin proxy for the admin API. The browser signs in with Authentik and
// sends Authorization: Bearer <access token>, passed on as is; the API verifies it.
// No API key in the browser.
const API = 'https://family.looknet.ca'

export async function onRequest({ request }) {
  const bearer = request.headers.get('Authorization')
  if (!bearer) return Response.json({ error: 'Sign in first' }, { status: 401 })
  const url = new URL(request.url)
  const headers = new Headers({ Authorization: bearer })
  const ct = request.headers.get('Content-Type')
  if (ct) headers.set('Content-Type', ct)
  const hasBody = !['GET', 'HEAD'].includes(request.method)
  const res = await fetch(API + url.pathname + url.search, {
    method: request.method, headers, body: hasBody ? await request.arrayBuffer() : undefined, redirect: 'manual',
  })
  return new Response(res.body, { status: res.status, headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store' } })
}
