'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/Button'
import { useApi } from '@/lib/api/adapters/useApi.browser'
import { copyFor } from '@/lib/api/error-copy'
import { isAbortError, isApiError } from '@/lib/api/errors'
import { submitGoogleRedirect } from '@/features/auth/google-redirect'
import { rememberReturnTo } from '@/features/auth/return-to'

interface GoogleSignInButtonProps {
  /** Validated `?returnTo=`, recorded as the intent so `/auth/callback` can continue there (TASK-052). */
  returnTo: string | undefined
}

const ERROR_ID = 'google-sign-in-error'
// A08 answers 404 while Google sign-in is off (admin switch or server flag). The web flag is build-time, so the button
// can still be shown then; the generic "can't find that" copy would read as a broken page.
const UNAVAILABLE = "Google sign-in isn't available right now. Log in with your email and password instead."

/**
 * "Continue with Google" (ARCH-001 12.6). Rendered only when NEXT_PUBLIC_GOOGLE_AUTH is on, and loaded with next/dynamic
 * from LoginForm and SignupForm so a build with the flag off ships none of it. Backend-mediated (PLAN-015): the server
 * answers the fields of a form (checked exactly by the schema, F-16) and the browser POSTs it to allauth, which redirects
 * to Google; no Google script, no client secret.
 * 48px high (`lg`), full width, first in the panel per the reference. Stays busy while the browser navigates away.
 */
export function GoogleSignInButton({ returnTo }: GoogleSignInButtonProps) {
  const api = useApi()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const start = async () => {
    setPending(true)
    setError(null)
    try {
      if (returnTo !== undefined) rememberReturnTo(returnTo)
      submitGoogleRedirect(await api.player.auth.startGoogleSignIn())
    } catch (failure) {
      if (isAbortError(failure)) return
      if (isApiError(failure) && (failure.code === 'NOT_FOUND' || failure.status === 404)) {
        setError(UNAVAILABLE)
      } else {
        const copy = copyFor(failure, { action: 'start Google sign-in' })
        setError(`${copy.title}. ${copy.body}`)
      }
      setPending(false)
    }
  }

  return (
    <div className="grid min-w-0 gap-2">
      <Button
        variant="secondary"
        size="lg"
        fullWidth
        loading={pending}
        loadingLabel="Opening Google sign-in"
        aria-describedby={error === null ? undefined : ERROR_ID}
        onClick={() => void start()}
      >
        Continue with Google
      </Button>
      <div id={ERROR_ID} role="alert" className="min-w-0 empty:hidden">
        {error === null ? null : <p className="text-sm font-semibold wrap-break-word text-danger-ink">{error}</p>}
      </div>
    </div>
  )
}
