import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import './index.css'
import { oidcEnabled, finishSignIn, isSignedIn, signIn } from './lib/auth'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 0,
      refetchOnWindowFocus: false,
      gcTime: 5 * 60 * 1000,
    },
  },
})

const root = ReactDOM.createRoot(document.getElementById('root'))

function Message({ text, retry }) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-4 bg-gray-900 text-gray-200 p-6 text-center">
      <p>{text}</p>
      {retry && <button className="px-4 py-2 rounded bg-blue-600 text-white" onClick={() => signIn()}>Sign in</button>}
    </div>
  )
}

async function boot() {
  if (oidcEnabled && location.pathname === '/auth/callback') {
    root.render(<Message text="Signing in…" />)
    try { history.replaceState(null, '', await finishSignIn()) }
    catch (e) { root.render(<Message text={e.message} retry />); return }
  }
  if (oidcEnabled && !isSignedIn()) { root.render(<Message text="Taking you to sign-in…" />); signIn(); return }
  renderApp()
}

function renderApp() {
root.render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </React.StrictMode>
)
}

boot()
