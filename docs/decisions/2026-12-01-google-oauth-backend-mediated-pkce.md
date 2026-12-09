# DEC-030 - Google sign-in: backend-mediated PKCE, database flow state, browser-bound one-time code

**Date:** 2026-12-01
**Status:** proposed (architect; owner approval needed for D1, see section "Needs the owner")
**Supersedes:** nothing. Implements ARCH-001 contract endpoints A08, A09, A10 (`ARCH-001-backend-contract.md` 2.4 and 3.1) and replaces "Live wiring is out of scope (NG-08)" in `ARCH-001-web-frontend.md` 12.6 for this feature.
**Applies to:** `backend/accounts/` (new `OAuthFlow`, `OAuthIdentity`, provider client, service, three views), `backend/requirements.txt` (Authlib), `backend/core/ratelimit.py`, `backend/content/runtime_settings.py`, `backend/adminapi/settings_service.py`, `web/src/features/auth/`, `web/src/lib/api/`, `web/src/lib/security/headers.ts`.
**Design document:** `docs/architecture/ARCH-003-google-sign-in.md` (all detail, failure model, plan check)
**Feature:** FEAT-000 F-AUTH-005, F-AUTH-006 (no FEAT document; ARCH-001 plus the owner decisions of 2026-12-01 are the requirement)

## Context

A08 (start), A09 (exchange) and A10 (callback) are mounted as flag-gated 404 stubs. ARCH-001 fixes the shape: backend-mediated PKCE, our backend completes the Google round trip, then redirects the browser to `/auth/callback?code=<our one-time code>`, and the page exchanges that code by POST. Owner decisions (final): the app is not launched, account linking is out of scope, PKCE stays backend-mediated, tests and security review are deferred.

Facts that bound the design:
- `pgchess/settings.py` has no `CACHES`, so the default is per-process memory. gunicorn runs more than one process, so any cache-held state fails across workers.
- The project already keeps shared short-lived state in Postgres (`RateLimitHit`, `PasswordResetToken`, `StepUpGrant`) and derives secrets from `SECRET_KEY` (`accounts/tokens.py`).
- `ATOMIC_REQUESTS` is unset (False). Views are free to run outside a transaction.
- The web reaches the API same-origin through the Vercel `/api/*` rewrite; the refresh cookie already depends on `Set-Cookie` passing through it.

## Decision 1 - Flow state lives in Postgres, in one table, with a browser-binding cookie

**Options.** (A) Django cache. (B) Signed stateless state (state is a signed blob, no row). (C) Database rows. (D) Redis.

**Decision: C.** One table `oauth_flows` (state digest, binding digest, expiry, claim timestamps, our login-code digest) and one table `oauth_identities` keyed on Google `sub` (no email column: the email is not needed after sign-in and Google may change it). Single use is enforced by a conditional `UPDATE ... WHERE consumed_at IS NULL AND expires_at > now()` and reading the affected-row count, not by a held lock. State and login code are random 256-bit values stored as SHA-256 digests only.

**Rationale.** A fails across workers (no `CACHES`). B cannot give single use (a signed state can be replayed until expiry). D is new infrastructure for a few hundred rows a day. C matches `PasswordResetToken` and `RateLimitHit` and survives a restart.

**Browser binding (this is a correction to PLAN-015).** A flow that is only keyed by `state` is not bound to the browser that started it, so a login-CSRF is possible: an attacker completes Google with their own account, stops before following the final redirect, and gives the victim the URL `/auth/callback?code=<attacker's one-time code>`. The victim's browser would exchange it and be signed in as the attacker (RFC 6749 10.12, OAuth 2.0 Security BCP). Fix: A08 sets a short-lived `HttpOnly`, `SameSite=Lax`, `Path=/api/auth/oauth` cookie holding a random binding secret; its digest is stored in the flow; A10 and A09 both require it. This needs no change to the A08 or A09 JSON, only that the callback is on the same origin as the page (Decision 6).

**PKCE verifier.** Not stored. It is derived: `verifier = salted_hmac('pg.oauth.pkce.v1', state, algorithm='sha256').hexdigest()` (64 hex characters, within RFC 7636's 43 to 128), the same helper `accounts/tokens.py` uses for refresh tokens. A database read therefore never yields a verifier, and a person who sees Google's `code` and `state` in the redirect cannot derive it without `SECRET_KEY`. This is the same idea as the refresh token in `tokens.py`. Storing it in clear is acceptable for a confidential client (the verifier is useless without `client_secret`), so this is a hardening choice, not a requirement; if the owner prefers the more obvious design the fallback is a `code_verifier` column deleted on claim.

**Expiry.** State and flow 10 minutes (Google consent can be slow). Our login code 120 seconds (plan said 60; 60 s fails on slow venue networks and the code is single use and browser-bound, so the longer window costs little). Binding cookie 15 minutes (flow 10 plus login code 2, with slack). Cleanup: opportunistic delete of flows older than 1 hour on A08, the same pattern as `ratelimit.prune`.

## Decision 2 (D1) - A09 returns `{ user, tokens }` like login

**Options.** (A) Additive: A09 returns the A02 shape, `data = { user, accessToken, refreshToken? }`. (B) Tokens only, then `GET /auth/me`.

**Decision: A.** The web controller's `establish()` needs the user to write the role hint and sign-in state and to compute `loginDestination` (the `/welcome` step needs `onboardingDone`). B adds a second request that runs while the session is half-built and, if it fails, strands a user who is signed in server-side. A is additive (a new key; no client breaks) and reuses `me_dto`. Wording and type change are in ARCH-003 section 6.2.

## Decision 3 - Failure model, no new error codes

Redirect slugs from A10 (fixed set, never reflect input): `access_denied`, `oauth_failed`, `email_in_use`, `signup_closed`, `suspended`. A09 reports a bad, expired, used, unbound or unknown code as the existing `AUTH_REQUIRED` (no reason); a suspended account as `AUTH_REQUIRED` with reason `ACCOUNT_SUSPENDED`; gate off as `NOT_FOUND`; limits as `RATE_LIMITED`; bad body as `VALIDATION_FAILED`. Confirmed: no new error codes, no frontend error-code map change. Two refinements to the plan: only the provider value `access_denied` maps to the `access_denied` slug (every other provider error is `oauth_failed`), and A10 must catch every failure and redirect, because a browser navigation must never land on a JSON error body.

## Decision 4 - Gate semantics and one inconsistency to fix

Effective switch: `settings.GOOGLE_AUTH_ENABLED and runtime_settings._bool('auth.googleSignInEnabled', True)`. Env flag is master; the admin value can only turn it off. Inconsistency found: `adminapi/settings_service.py` reports and accepts the admin value on its own (`_defaults()` line 106 seeds it from the env flag, but `read()` overlays any stored override). With the env flag off and a stored `true`, the admin screen shows "on" while the endpoints answer 404. Fix: `read()` reports the effective value, and a PATCH that sets `true` while the env flag is off is rejected with `VALIDATION_FAILED` on `auth.googleSignInEnabled` ("Not configured on the server"). Also remove `auth.googleSignInEnabled` from `NOT_APPLIED_KEYS` in `web/src/features/admin/settings/settings-meta.ts`, which the plan missed.

## Decision 5 - Transactions: none across Google, short ones around state changes

Claim (single statement) -> Google token call -> Google userinfo call -> one short `atomic()` for find-or-create plus code mint. The A09 claim and `issue_session` share one `atomic()`; the suspended refusal is raised after commit (project rule in `services.py`: persist, then raise). The first-sign-in race is handled with a savepoint around user and identity creation, then a re-read (details in ARCH-003 5.3). No `audit_log` row for sign-in (A01 and A02 write none and contract 6.5 lists privileged mutations); `pg.auth` log events instead. The mechanism to add an audit row later is documented (set `request.user` before `audit.write`).

## Decision 6 - Callback origin is the web origin

Redirect URI = `{FRONTEND_URL}/api/auth/oauth/google/callback`, derived in settings, not a second env variable. Reasons: the binding cookie is host-scoped, so a callback on the Railway hostname would not receive it; Google's consent screen and authorized-domain rules are satisfied by the real domain, not a generated Railway or Vercel hostname; Vercel Firewall applies; one origin matches ARCH-001 12.7. Cost: it depends on the Vercel external rewrite passing a `302` and its `Location` through unchanged (VERIFY, ARCH-003 section 11). If that fails, the fallback is a PKCE-style web binding (Alternative B in ARCH-003 section 12).

## Decision 7 - Use Authlib for the provider protocol (owner decision, 2026-12-02)

**Options.** (A) Hand-written with `requests`, already a dependency (the original draft). (B) `django-allauth`. (C) `google-auth` and `google-auth-oauthlib`. (D) Authlib, `requests` client.

**Decision: D.** Use `authlib.integrations.requests_client.OAuth2Session` inside `accounts/google_oauth.py`. Add `Authlib>=1.9,<2` to `backend/requirements.txt` (1.9.11 was current when checked; it pulls in `joserfc`, and `cryptography` and `requests` are already installed). BSD-3-Clause, Python 3.10 or newer.

**Rationale.** The owner chose a maintained library over hand-written security code. Authlib covers exactly the protocol part (authorize URL, S256 challenge from a verifier we pass in, token request and response parsing, Bearer userinfo call) and owns no models, views or session. B brings its own models, views and linking logic, which fight A08 to A10 and the no-linking decision. C is Google-only and aimed at Google API credentials, not a web-server sign-in flow.

**What stays ours.** Flow state in Postgres, the browser-binding cookie, the HMAC-derived verifier (Authlib accepts a caller-supplied `code_verifier`, so Decision 1 is unchanged), account rules, the redirect and the failure slugs. Authlib's Django integration is not used because it keeps state in the Django session.

**Conditions.** The implementer must confirm that timeouts of `(3, 5)` and `allow_redirects=False` reach both the token and the userinfo call, and that Authlib's exceptions are caught and mapped to `ProviderError` using only the allow-listed RFC 6749 `error` string (their text can carry the provider's `error_description`). The ID token is still not parsed; userinfo remains the identity source. Review the pinned version for advisories at implementation time. This decision does not remove the need for the deferred security review: the flow design is still ours.

## Alternatives rejected (short form; full table in ARCH-003)

- Verify the ID token instead of calling userinfo: saves one call but adds JWKS fetching and caching plus hand-written `iss`, `aud`, `exp` checks even with a JWT library available; revisit if latency matters.
- Link by email when Google says the email is verified: out of scope by owner decision; unsafe while password sign-up has no email verification (OQ-13).
- Cache or Redis flow state, signed stateless state: see Decision 1.
- Audit row per sign-in: inconsistent with A01 and A02 and noisy.

## Interim rule (stop gap, not a design)

A Google `sub` with no identity row whose verified email already belongs to any user is refused with `email_in_use`; nothing is linked. Revisit before real linking: OQ-12 (automatic or user-initiated link; FEAT-000 default "link only after email is verified by Google") and OQ-13 (password sign-up has no email verification, so an attacker can pre-register a victim's email with a known password and inherit the Google login on link). Minimum to decide first: verify email on password sign-up or neutralise the existing password on link; whether linking needs a signed-in confirmation; Workspace email reassignment; admin accounts stay unlinkable (step-up needs a password); revoke sessions on link; audit the link.

## Needs the owner

1. D1: approve the additive A09 response. Recommended: yes.
2. D2: confirm `email_in_use` as the interim behaviour. Recommended: yes.
3. D3: publish the Google consent screen before public launch (VERIFY on Google's current rules).
4. New: accept the browser-binding cookie and the web-origin callback (both reversible; the cookie adds a first-party cookie to the Google flow).
