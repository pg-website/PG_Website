import { copyFor } from '@/lib/api/error-copy'
import { isApiError } from '@/lib/api/errors'

// Pure pieces of the Google sign-in callback (PLAN-015 TASK-011; ARCH-003 7.2, 7.4). The backend sends the browser to
// `/auth/callback` on success, or to `/auth/callback?error=<value>` on failure. Our allauth adapter only ever sends the
// five slugs below; allauth's own headless error page may send its own codes (`cancelled`, `unknown`...). Every value
// maps to one of our slugs, and only the slug's fixed copy is shown: a raw query value is never rendered.

export const OAUTH_FAILURE_SLUGS = [
  'access_denied',
  'oauth_failed',
  'email_in_use',
  'signup_closed',
  'suspended',
] as const
export type OAuthFailureSlug = (typeof OAUTH_FAILURE_SLUGS)[number]

/** The exchange failed because the one-time handoff is missing, used or expired (also a direct visit or a refresh). */
export type OAuthFailure = OAuthFailureSlug | 'link_expired' | 'generic'

const SLUGS: ReadonlySet<string> = new Set(OAUTH_FAILURE_SLUGS)

/** allauth's own `error` values that mean the person cancelled at Google (socialaccount AuthError.CANCELLED). */
const CANCEL_VALUES: ReadonlySet<string> = new Set(['cancelled', 'canceled'])

/** `?error=` value to one of our slugs. Anything unknown is `oauth_failed`. */
export function slugForError(value: string): OAuthFailureSlug {
  if (SLUGS.has(value)) return value as OAuthFailureSlug
  if (CANCEL_VALUES.has(value)) return 'access_denied'
  return 'oauth_failed'
}

/** Reads `error` from a location search string. `undefined` when there is none (the success path). */
export function errorFromSearch(search: string): OAuthFailureSlug | undefined {
  const params = new URLSearchParams(search)
  if (!params.has('error')) return undefined
  return slugForError(params.get('error') ?? '')
}

/** A09 failure to the screen's failure kind. */
export function failureForExchangeError(error: unknown): OAuthFailure {
  if (isApiError(error)) {
    if (error.code === 'AUTH_REQUIRED' && error.reason === 'ACCOUNT_SUSPENDED') return 'suspended'
    if (error.code === 'AUTH_REQUIRED' || error.code === 'NOT_FOUND' || error.status === 401 || error.status === 404) {
      return 'link_expired'
    }
  }
  return 'generic'
}

export interface OAuthFailureCopy {
  title: string
  body: string
}

const COPY: Readonly<Record<Exclude<OAuthFailure, 'generic'>, OAuthFailureCopy>> = {
  access_denied: {
    title: 'Google sign-in was cancelled',
    body: 'Nothing was changed. You can try again, or log in with your email and password.',
  },
  oauth_failed: {
    title: "We couldn't sign you in with Google",
    body: 'Something went wrong on the way back from Google. Try again in a moment.',
  },
  email_in_use: {
    title: 'That email already has an account',
    body: 'Log in with your email and password instead. Linking a Google account is not available yet.',
  },
  signup_closed: {
    title: 'New accounts are closed for now',
    body: "We aren't taking new sign-ups at the moment. If you already have an account, log in to continue.",
  },
  suspended: {
    title: 'This account is suspended',
    body: 'Contact the club if you think this is a mistake.',
  },
  link_expired: {
    title: 'This sign-in link has expired or was already used',
    body: 'Start again from the login page.',
  },
}

/** Fixed copy for a failure. `generic` (rate limit, network, server) uses the shared error copy of the exchange error. */
export function oauthFailureCopy(failure: OAuthFailure, error?: unknown): OAuthFailureCopy {
  if (failure !== 'generic') return COPY[failure]
  const copy = copyFor(error, { action: 'finish signing you in with Google' })
  return { title: copy.title, body: copy.body }
}
