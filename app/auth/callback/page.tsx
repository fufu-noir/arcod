'use client'

import { useEffect, useState } from 'react'

export default function AuthCallbackPage() {
  const [status, setStatus] = useState<'loading' | 'success' | 'error'>('loading')
  const [errorMsg, setErrorMsg] = useState('')

  useEffect(() => {
    try {
      const hash = window.location.hash.substring(1)
      const params = new URLSearchParams(hash)
      const accessToken = params.get('access_token')
      const refreshToken = params.get('refresh_token') || accessToken

      if (!accessToken) {
        setStatus('error')
        setErrorMsg('No tokens found in callback')
        return
      }

      // Store token in local storage for instant session recovery
      try {
        localStorage.setItem('arcod_auth_token', accessToken)
        localStorage.removeItem('arcod_guest_session')

        // Decode basic payload to sync legacy Supabase key
        const parts = accessToken.split('.')
        if (parts.length === 3) {
          const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')))
          localStorage.setItem('sb-fnlghyzwyoklfqyhqlav-auth-token', JSON.stringify({
            access_token: accessToken,
            user: {
              id: payload.sub,
              email: payload.email,
              user_metadata: payload.user_metadata,
              app_metadata: payload.app_metadata,
            },
          }))
        }
      } catch (e) {
        console.warn('Failed to store session in localStorage:', e)
      }

      const returnOrigin = new URLSearchParams(window.location.search).get('return_to')

      if (returnOrigin) {
        window.location.href = `${returnOrigin}/${window.location.hash}`
      } else if (window.opener) {
        window.opener.postMessage(
          { type: 'AUTH_CALLBACK', session: { access_token: accessToken, refresh_token: refreshToken } },
          '*'
        )
        setStatus('success')
        setTimeout(() => window.close(), 1000)
      } else {
        window.location.href = '/'
      }
    } catch (err: any) {
      setStatus('error')
      setErrorMsg(err.message || 'Authentication failed')
    }
  }, [])

  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', background: '#0a0a0a', color: 'white', fontFamily: 'system-ui' }}>
      {status === 'loading' && <p>Signing in...</p>}
      {status === 'success' && <p>Done! Redirecting...</p>}
      {status === 'error' && <p style={{ color: '#f87171' }}>Error: {errorMsg}</p>}
    </div>
  )
}
