'use client'

import type { Route } from 'next'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { Eyebrow } from '@/components/ui/Eyebrow'
import { Heading } from '@/components/ui/Heading'
import { Text } from '@/components/ui/Text'
import { isAbortError } from '@/lib/api/errors'
import { loginDestination } from '@/features/auth/login-flow'
import {
  errorFromSearch,
  failureForExchangeError,
  oauthFailureCopy,
  type OAuthFailureCopy,
  type OAuthFailureSlug,
} from '@/features/auth/oauth-flow'
import { takeReturnTo } from '@/features/auth/return-to'
import { useAuthActions, useAuthStatus, useAuthUser } from '@/features/auth/useAuth'

const CALLBACK_PATH = '/auth/callback'
const HEADING_ID = 'oauth-callback-heading'

/**
 * Screen 15, `/auth/callback` (PLAN-015 TASK-011; ARCH-003 7.2, 7.4). allauth sends the browser here after Google.
 *
 * On mount the `?error=` value (if any) is read ONCE into a ref and the address bar is cleaned at once with
 * `history.replaceState`, so nothing from Google's round trip stays in the URL, the history or a later Referer (the route
 * also sends `Referrer-Policy: no-referrer`). Then, once the session bootstrap has settled:
 *   - already signed in: go on to the sign-in destination, no exchange;
 *   - `error` present: show the fixed copy for its slug, no network call (a raw value is never rendered);
 *   - otherwise: `completeOAuth()` once (A09). The handoff is single use, so a refresh or a direct visit fails with
 *     AUTH_REQUIRED and shows "expired or already used". No automatic retry; every failure links to `/login`.
 * Both one-shot steps are guarded by refs, so React Strict Mode's effect re-run never exchanges twice.
 */
export function OAuthCallback() {
  const router = useRouter()
  const status = useAuthStatus()
  const user = useAuthUser()
  const { completeOAuth } = useAuthActions()

  const errorRef = useRef<OAuthFailureSlug | undefined>(undefined)
  const urlRead = useRef(false)
  const started = useRef(false)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [failure, setFailure] = useState<OAuthFailureCopy | null>(null)

  useEffect(() => {
    if (urlRead.current) return
    urlRead.current = true
    errorRef.current = errorFromSearch(window.location.search)
    if (window.location.search !== '' || window.location.hash !== '') {
      window.history.replaceState(window.history.state, '', CALLBACK_PATH)
    }
  }, [])

  useEffect(() => {
    if (status === 'loading' || started.current) return
    started.current = true

    if (status === 'signed-in' && user !== null) {
      router.replace(loginDestination(user, takeReturnTo(), undefined) as Route)
      return
    }
    const slug = errorRef.current
    if (slug !== undefined) {
      setFailure(oauthFailureCopy(slug))
      return
    }
    completeOAuth().then(
      (result) => router.replace(loginDestination(result.user, result.returnTo, undefined) as Route),
      (error: unknown) => {
        if (isAbortError(error)) return
        setFailure(oauthFailureCopy(failureForExchangeError(error), error))
      },
    )
  }, [status, user, completeOAuth, router])

  // The failure state replaces the processing state: move focus to its heading so it is read out.
  useEffect(() => {
    if (failure !== null) headingRef.current?.focus()
  }, [failure])

  if (failure !== null) {
    return (
      <div role="alert" className="grid min-w-0 gap-8">
        <div className="grid min-w-0 gap-3">
          <Eyebrow>Google sign-in</Eyebrow>
          <h1 ref={headingRef} id={HEADING_ID} tabIndex={-1} className="font-display text-section wrap-break-word">
            {failure.title}.
          </h1>
          <Text>{failure.body}</Text>
        </div>
        <Button href="/login" size="lg" fullWidth>
          Back to login
        </Button>
      </div>
    )
  }

  return (
    <div role="status" className="grid min-w-0 gap-3">
      <Eyebrow>Google sign-in</Eyebrow>
      <Heading level={1} size="section" id={HEADING_ID}>
        Signing you in.
      </Heading>
      <Text>This takes a moment. Please keep this page open.</Text>
    </div>
  )
}
