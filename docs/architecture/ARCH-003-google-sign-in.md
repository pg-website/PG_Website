---
id: ARCH-003
type: architecture
feature_id: FEAT-000
version: 1
status: draft
title: "Google sign-in: backend-mediated PKCE for contract endpoints A08, A09, A10"

context: >
  ARCH-001 declares Google sign-in as three flag-gated endpoints (A08 start, A09 exchange, A10 provider callback) and
  the web already ships the button, the API types, the admin switch and a placeholder /auth/callback route. The
  backend answers 404 for all three. There is no FEAT document: F-AUTH-005 and F-AUTH-006 of FEAT-000 plus the owner
  decisions of 2026-12-01 are the requirement (app not launched, account linking out of scope, backend-mediated PKCE
  kept, tests and security review deferred). PLAN-015 is a draft plan that this design is checked against.

current_state: >
  accounts/views.py mounts OAuthStartView, OAuthExchangeView and OAuthCallbackView as stubs behind _oauth_gate(). The
  env flag GOOGLE_AUTH_ENABLED exists in settings; the admin key auth.googleSignInEnabled is stored and validated but
  not enforced and is listed in the web NOT_APPLIED_KEYS. pgchess/settings.py has no CACHES setting. Shared short-lived
  state already lives in Postgres (RateLimitHit, PasswordResetToken, StepUpGrant). ATOMIC_REQUESTS is unset. The web
  reaches the API same-origin through the /api/* rewrite. exchangeOAuthCode currently resolves tokens only.

proposed_solution: >
  Keep the ARCH-001 shape and add two tables. A08 creates an oauth_flows row (state digest, browser-binding digest)
  and sets a short-lived HttpOnly binding cookie, then returns the Google URL (PKCE S256; the verifier is derived from
  the state with an HMAC keyed by SECRET_KEY and never stored). Google redirects the browser to the callback on the
  WEB origin (FRONTEND_URL plus /api/auth/oauth/google/callback, rewritten to Django). A10 claims the flow with one
  conditional UPDATE (single use, unexpired, binding cookie matches), calls Google twice with no DB transaction open,
  finds or creates the user inside one short transaction (identity keyed on Google sub; a Google email that already
  belongs to a user without a Google identity is refused with email_in_use; nothing is linked), mints our own
  120-second one-time login code and redirects to FRONTEND_URL/auth/callback?code=... or ?error=slug. A09 redeems the
  code (single use, binding cookie must match) in the same transaction that issues the normal session and returns
  { user, accessToken, refreshToken? } exactly like login (D1). The web callback page captures and strips the query
  at once, exchanges once, then routes through the existing establish() and loginDestination(). No new error codes.
  Order of work: backend first (models, settings, provider client, service, views A08 then A10 then A09), then web
  (types and adapter, controller action, callback page), then docs.

components:
  - id: COMP-G01
    name: "OAuth persistence (accounts models)"
    responsibility: "OAuthFlow (short-lived flow state) and OAuthIdentity (Google sub to user)"
    changes: ["New models and migration accounts 0004"]
  - id: COMP-G02
    name: "Google provider client (accounts/google_oauth.py)"
    responsibility: "Thin wrapper over Authlib's requests OAuth2Session (DEC-030 decision 7): build the authorize URL, supply the derived PKCE verifier, call the token and userinfo endpoints; map every failure to one ProviderError with a coarse reason"
    changes: ["New module"]
  - id: COMP-G03
    name: "OAuth service (accounts/oauth_service.py)"
    responsibility: "start, claim_callback, sign_in (find or create user), redeem; owns single-use and race rules"
    changes: ["New module"]
  - id: COMP-G04
    name: "Auth views A08, A09, A10"
    responsibility: "Gate, rate limit, binding cookie, redirects, token response in body or cookie mode"
    changes: ["Modified: stub views replaced; _oauth_gate uses runtime_settings"]
  - id: COMP-G05
    name: "Settings and gate (pgchess/settings.py, content/runtime_settings.py, adminapi/settings_service.py)"
    responsibility: "Credentials, derived redirect URI, effective gate; admin value cannot exceed the env flag"
    changes: ["Modified"]
  - id: COMP-G06
    name: "Rate limits (core/ratelimit.py)"
    responsibility: "Three named per-IP limits"
    changes: ["Modified: three constants"]
  - id: COMP-G07
    name: "Web API layer (lib/api types, adapter, pg-api, mock alignment)"
    responsibility: "exchangeOAuthCode resolves AuthResult (user plus tokens)"
    changes: ["Modified"]
  - id: COMP-G08
    name: "Web auth controller and provider"
    responsibility: "completeOAuth action reusing establish(); explicit action list in AuthProvider"
    changes: ["Modified"]
  - id: COMP-G09
    name: "Web /auth/callback screen and headers"
    responsibility: "Single exchange, query stripped, recovery copy by slug, Referrer-Policy no-referrer"
    changes: ["New client component and pure helper; modified page and headers.ts"]

data_changes:
  - type: table
    name: oauth_flows
    description: "One row per sign-in attempt: state_hash (unique), binding_hash, created_at, expires_at, claimed_at, user FK (null until callback succeeds), login_code_hash (unique, null), login_code_expires_at, redeemed_at, new_user. Digests only; no verifier, state, code or token stored."
  - type: table
    name: oauth_identities
    description: "provider, subject (Google sub), user FK, created_at, last_used_at. Unique (provider, subject) and unique (user, provider). No email column."
  - type: migration
    name: accounts/migrations/0004_oauth.py
    description: "Creates both tables with indexes; additive, no change to existing tables. Run check_rls --apply after migrate on Supabase."
  - type: other
    name: "Cookie pg_oauth / __Secure-pg_oauth"
    description: "Browser-binding cookie: HttpOnly, SameSite=Lax, Path=/api/auth/oauth, Max-Age 900, Secure outside DEBUG."

apis:
  - method: GET
    path: /api/auth/oauth/google/start
    purpose: "A08. Create flow, set binding cookie, return the Google authorize URL"
    request: {}
    response: {data: {url: "https://accounts.google.com/o/oauth2/v2/auth?..."}, headers: {Cache-Control: "no-store"}, cookies: ["binding"]}
    authentication: "public; gate and per-IP limit"
  - method: GET
    path: /api/auth/oauth/google/callback
    purpose: "A10. Provider redirect target on the web origin; always answers 302 to FRONTEND_URL/auth/callback after the gate"
    request: {query: {code: "string, max 512", state: "string, max 128", error: "optional provider error"}, cookies: ["binding"]}
    response: {status: 302, location: "FRONTEND_URL/auth/callback?code=<ours> or ?error=<slug>", headers: {Cache-Control: "no-store", Referrer-Policy: "no-referrer"}}
    authentication: "public; state plus binding cookie"
  - method: POST
    path: /api/auth/oauth/exchange
    purpose: "A09. Redeem our one-time code for a session (additive change D1: includes user)"
    request: {body: {code: "string, 1 to 512"}, cookies: ["binding"]}
    response: {data: {user: "MeDto", accessToken: "string", refreshToken: "string, body mode only"}}
    authentication: "public; one-time code plus binding cookie"

integrations:
  - name: "Google OAuth 2.0 / OpenID Connect (accounts.google.com, oauth2.googleapis.com, openidconnect.googleapis.com)"
    purpose: "Authenticate the person and read sub, email, email_verified, name"
    failure_mode: "Any timeout, non-2xx or malformed answer becomes ProviderError, the flow is spent, the browser lands on /auth/callback?error=oauth_failed, email and password sign-in is unaffected"

security:
  authentication: "Google proves control of a verified email; our session is the existing rotating-refresh session issued by services.issue_session"
  authorization: "Players only; role is never taken from the provider; admins are never created or elevated by this flow"
  threats:
    - "Login CSRF: attacker feeds a victim an attacker-bound callback or login code"
    - "Authorization code or state replay and interception"
    - "Open redirect through the callback"
    - "Account takeover by email (pre-registered password account, unverified email)"
    - "Token or code leakage through URL, Referer, logs, cache"
    - "Flow-table flooding and Google-call amplification"
  mitigations:
    - "Browser-binding cookie required at A10 and A09; state and login code single use via conditional UPDATE; PKCE S256 with an HMAC-derived verifier"
    - "Redirect target built only from FRONTEND_URL plus fixed paths; slugs from a fixed set"
    - "No linking: sub lookup first, then email_in_use refusal; email_verified must be true"
    - "Query stripped with replaceState; Referrer-Policy no-referrer on the callback response and page; Cache-Control no-store; digests only in the database"
    - "Per-IP limits on all three endpoints, opportunistic pruning, FW-05 at the edge for A09"

observability:
  logs:
    - "pg.auth events oauth_start, oauth_callback (outcome slug or ok, reason from an allow-list, new_user), oauth_exchange (ok, invalid, suspended). Ids and enums only."
    - "Never logged: code, state, binding value, tokens, Google bodies, email, sub, client secret"
  metrics:
    - "Count by outcome and reason; A09 invalid rate; provider_http_4xx versus 5xx"
  traces:
    - "meta.request_id equals X-Request-ID on A08 and A09; A10 carries the header only"
  alerts:
    - "Reason invalid_client (bad or rotated secret); provider failures above a small threshold; binding_missing spike (in-app browsers or a rewrite that drops cookies)"

performance:
  expected_load: "Handful of sign-ins per minute; event-day bursts bounded by per-IP limits"
  latency_requirements: "A10 adds two sequential Google calls (typically a few hundred ms); timeouts connect 3 s, read 5 s each, so at most about 16 s"
  scalability: "Stateless API; state in Postgres; the default gunicorn command is one sync worker, so a slow Google call blocks that worker (see RISK-G03)"

migration:
  required: true
  strategy: "Additive migration accounts 0004, then check_rls --apply. Ship with GOOGLE_AUTH_ENABLED=false and NEXT_PUBLIC_GOOGLE_AUTH=false; enable env flag, then web flag, then the admin switch."
  rollback: "Turn the admin switch off (instant) or the env flag off. Tables may stay. Google-created users keep access through the password-reset flow."

risks:
  - {id: RISK-G01, description: "Vercel external rewrite may not pass a 302 with Location and Set-Cookie unchanged, which breaks the web-origin callback", severity: high, mitigation: "VERIFY on staging first (section 11); fallback is design B in section 12"}
  - {id: RISK-G02, description: "Account linking is refused, so a person whose email already has a password account cannot use Google", severity: medium, mitigation: "Fixed email_in_use copy points to email sign-in and password reset; real linking needs OQ-12 and OQ-13 (section 13)"}
  - {id: RISK-G03, description: "Procfile starts gunicorn with defaults (one sync worker unless WEB_CONCURRENCY is set); Google latency can stall all requests", severity: medium, mitigation: "Tight timeouts, per-IP limits; ops to set WEB_CONCURRENCY of 2 or more or a threaded worker"}
  - {id: RISK-G04, description: "NEXT_PUBLIC_GOOGLE_AUTH is a build-time flag, so the admin switch off leaves the button visible and a click ends in a not-enabled error", severity: low, mitigation: "Accepted for now; follow-up is to expose the effective flag through public settings"}
  - {id: RISK-G05, description: "Google consent screen left in Testing blocks everyone but listed test users", severity: medium, mitigation: "Publish before public launch (D3, VERIFY current Google rules)"}
  - {id: RISK-G06, description: "Login timing differs for Google-only accounts (unusable password returns before hashing), revealing that such an account exists", severity: low, mitigation: "Run the dummy hash in authenticate_password when the password is unusable"}

decisions:
  - id: DEC-G01
    decision: "Flow state in Postgres: oauth_flows plus oauth_identities; single use by conditional UPDATE"
    rationale: "No CACHES; replicas and overlapping deploys also defeat per-process state; matches PasswordResetToken and RateLimitHit"
    alternatives: ["Django cache", "Signed stateless state", "Redis"]
  - id: DEC-G02
    decision: "Browser-binding cookie required at A10 and A09"
    rationale: "State alone does not bind the flow to the browser that started it, which allows login CSRF"
    alternatives: ["Web-held nonce sent on A08 and A09 (contract change)", "Rely on state only (PLAN-015)"]
  - id: DEC-G03
    decision: "PKCE verifier derived by HMAC from the state, not stored"
    rationale: "A database read yields neither state nor verifier; storing it in clear would also be acceptable for a confidential client"
    alternatives: ["Verifier column deleted on claim (PLAN-015)", "Stateless verifier in the cookie"]
  - id: DEC-G04
    decision: "A09 returns { user, tokens } (D1)"
    rationale: "establish() needs the user for the role hint and loginDestination; avoids a half-built session if a follow-up me call fails"
    alternatives: ["Tokens only plus GET /auth/me"]
  - id: DEC-G05
    decision: "Callback on the web origin, redirect URI derived from FRONTEND_URL"
    rationale: "Host-scoped cookie, real domain for Google, Vercel Firewall, one origin per ARCH-001 12.7"
    alternatives: ["Callback on the Railway hostname with a separate env variable"]
  - id: DEC-G06
    decision: "Env flag is master; admin value can only turn off; admin read reports the effective value and a PATCH to true with the env flag off is rejected"
    rationale: "Removes the screen-says-on, endpoint-says-404 state"
    alternatives: ["Leave adminapi untouched (PLAN-015)"]
  - id: DEC-G07
    decision: "No audit_log row for sign-in or sign-up"
    rationale: "A01 and A02 write none; contract 6.5 lists privileged mutations; audit.write needs request.user and a transaction, which public views lack"
    alternatives: ["Set request.user then audit in A09"]
  - id: DEC-G08
    decision: "Interim email_in_use refusal, no linking"
    rationale: "Owner decision; password sign-up has no email verification (OQ-13) so linking by email would be unsafe"
    alternatives: ["Link when Google reports email_verified (FEAT-000 OQ-12 default)"]

assumptions:
  - "The app is not launched, so there are no existing Google users to migrate and the contract change D1 breaks no client"
  - "The owner registers one Google OAuth client per environment (production, staging, local)"
  - "userinfo over TLS is an acceptable identity source (no ID token signature check)"
  - "Vercel passes 302 responses and Set-Cookie through an external rewrite (VERIFY, RISK-G01)"

open_decisions:
  - "Owner: approve D1 (A09 returns user), confirm D2 (email_in_use stop gap), accept the binding cookie and web-origin callback"
  - "Owner: D3 publish the Google consent screen before public launch"
  - "Owner or ops: gunicorn worker count (RISK-G03)"
  - "Owner: whether Google sign-in or sign-up should write an audit row (default no)"
  - "Frontend follow-up: expose the effective Google flag through public settings so the button follows the admin switch (RISK-G04)"
  - "Erratum to ARCH-001 backend contract 2.4, A09 and A10 rows, and to the web 12.6 sentence about live wiring (text in section 6.2); not edited here"
---

# Architecture: Google sign-in (A08, A09, A10)

**ID:** ARCH-003
**Type:** architecture
**Feature:** FEAT-000 (F-AUTH-005, F-AUTH-006); no FEAT document exists, so ARCH-001 and the owner decisions of 2026-12-01 are the requirement
**Plan checked:** PLAN-015 (draft; not edited, corrections listed in section 14)
**ADR:** `docs/decisions/2026-12-01-google-oauth-backend-mediated-pkce.md` (DEC-030)
**Version:** 1
**Status:** draft (set to ready once the owner answers the open decisions; the YAML above is schema-valid, see section 16)
**Date:** 2026-12-01
**Author:** architect

Anything marked VERIFY is from memory and must be checked against the vendor documentation or on a live deployment.

## 1. Context

See the front matter. The constraints that shape the design:

- ARCH-001 backend contract 2.4 and rows A08 to A10: backend-mediated PKCE, our callback finishes the provider round trip and redirects the browser to `/auth/callback?code=<one-time-code>`, `POST /auth/oauth/exchange { code }` finishes the sign-in, no provider tokens stored, linking rule open (OQ-12). ARCH-001 web 12.6 and F-10: the code is exchanged by POST, then `replaceState`. F-16: the OAuth URL host is allow-listed in the adapter.
- Owner decisions (final): no linking; stop-gap `email_in_use`; backend-mediated PKCE; tests and security review deferred (section 9 records the properties a later review should check).
- Project conventions: extend `accounts`; views thin, rules in a service module; slugs and codes from fixed sets; no secrets in logs; one `ImproperlyConfigured` per bad config at import.

## 2. Current state

| Piece | State |
|---|---|
| `accounts/views.py` lines 233 to 253 | Three stub views; `_oauth_gate()` always raises `NotFound` |
| `pgchess/settings.py` line 142 | `GOOGLE_AUTH_ENABLED` only; no client id, secret or redirect URI; no `CACHES` |
| `adminapi/settings_service.py` lines 88, 106, 124 | `auth.googleSignInEnabled` validated and stored; `_defaults()` seeds it from the env flag; `read()` overlays any stored value; `_integrations()['google']` is the env flag |
| `content/runtime_settings.py` | `signup_open()` exists; no Google accessor; `_bool` helper exists |
| `accounts/services.py` | `issue_session(user)`; `authenticate_password` runs a dummy hash only when the user is missing |
| `audit/writer.py` | `write()` needs `request.user` (reads `.role`) and an open transaction |
| Web | `GoogleSignInButton` stores the return-to intent and navigates; `exchangeOAuthCode` returns tokens only; `/auth/callback` is a `PlaceholderPage`; `NOT_APPLIED_KEYS` lists the Google switch; `AuthProvider` freezes an explicit action list |
| Procfile | `gunicorn pgchess.wsgi:application --bind 0.0.0.0:$PORT` (no worker flags) |

## 3. Proposed solution

### 3.1 Flow

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API (Django, behind /api rewrite)
    participant G as Google
    B->>A: GET /api/auth/oauth/google/start
    A-->>B: { url } + Set-Cookie binding (HttpOnly, Lax)
    B->>G: navigate to url (state, code_challenge S256)
    G-->>B: 302 FRONTEND_URL/api/auth/oauth/google/callback?code&state
    B->>A: GET callback (binding cookie sent, top-level GET)
    A->>A: claim flow (one UPDATE; state + binding + unexpired)
    A->>G: token request (code, verifier, client secret)
    A->>G: userinfo (access token)
    A->>A: short transaction: find or create user, mint login code
    A-->>B: 302 FRONTEND_URL/auth/callback?code=ours (no-store, no-referrer)
    B->>B: replaceState removes the query
    B->>A: POST /api/auth/oauth/exchange { code } (binding cookie)
    A-->>B: { user, accessToken, refreshToken? } (+ refresh cookie in cookie mode)
```

Build order, backend first as the project rule requires: (1) settings and gate, rate-limit constants; (2) models and migration; (3) provider client; (4) service; (5) views A08, then A10, then A09; (6) adminapi settings consistency; (7) web API types and adapter; (8) controller action and provider wiring; (9) callback page and header; (10) docs.

## 4. Affected components

See `components` in the front matter (COMP-G01 to COMP-G09). No new Django app. No change to `payments`, `registrations`, `ratings`, `comms`, `audit`.

## 5. Backend design

### 5.1 Data model (decision 1)

`OAuthFlow` (`oauth_flows`)

| Field | Type | Notes |
|---|---|---|
| id | UUID pk | |
| state_hash | char(64), unique | SHA-256 of the 256-bit `state` (`secrets.token_urlsafe(32)`); the raw state exists only in the Google URL and the callback request |
| binding_hash | char(64) | SHA-256 of the binding cookie value (`secrets.token_urlsafe(32)`) |
| created_at, expires_at | datetime | expires 10 minutes after creation |
| claimed_at | datetime null | set by the A10 claim |
| user | FK User null, CASCADE | set when the callback succeeds |
| login_code_hash | char(64), unique, null | SHA-256 of our one-time code (`secrets.token_urlsafe(32)`) |
| login_code_expires_at | datetime null | 120 seconds after minting |
| redeemed_at | datetime null | set by the A09 claim |
| new_user | bool, default false | for the log line only |

Index on `expires_at` for pruning.

`OAuthIdentity` (`oauth_identities`): `id` UUID, `user` FK CASCADE (`related_name='oauth_identities'`), `provider` char(20) (`'google'`), `subject` char(255), `created_at`, `last_used_at`. Unique `(provider, subject)` and unique `(user, provider)`. The email is deliberately not stored: it is not needed after sign-in and Google may change it.

**Where state lives, and why not the cache.** Without `CACHES` Django uses per-process local memory. Two facts make that fail beyond "several gunicorn workers": Railway may run more than one replica, and a deploy overlaps the old and the new container. A flow started on one process and finished on another would be rejected. Postgres already carries this class of state here (rate limits, reset tokens, step-up grants) and survives restarts.

**PKCE verifier (question: may it be stored in clear?).** It may: for a confidential client (we send `client_secret`) a leaked verifier alone cannot redeem a Google code, which is why PLAN-015's column is acceptable. This design does better for no cost: `verifier = salted_hmac('pg.oauth.pkce.v1', state, algorithm='sha256').hexdigest()` (64 hex characters, inside RFC 7636's 43 to 128). It is recomputed from the raw `state` on the callback, so the database holds neither the state nor the verifier, and an observer of Google's redirect cannot compute it without `SECRET_KEY`. Consequence: rotating `SECRET_KEY` during the 10-minute window fails in-flight flows (they show `oauth_failed`); acceptable. `challenge = base64url(sha256(verifier))` without padding, `code_challenge_method=S256`.

**Expiry and cleanup.** Flow 10 minutes (consent can be slow). Login code 120 seconds (PLAN-015 says 60; on a slow venue network 60 s is tight and the code is single use and browser-bound, so the extra minute costs little). Binding cookie 900 seconds. `start()` deletes flows with `expires_at` older than one hour with probability 1 in 50 (same idea as `ratelimit.hit` calling `prune`), so no scheduler is needed. Identities are never pruned.

### 5.2 Single use under concurrency (state machine)

Both claims are one conditional `UPDATE` whose affected-row count is the answer. Under READ COMMITTED a second concurrent `UPDATE` blocks on the row lock, re-evaluates the `WHERE` after the first commits, matches nothing and returns 0. No `select_for_update`, no held lock, no read-then-write gap.

```
claim_callback(state, binding):
    n = OAuthFlow.filter(state_hash=H(state), binding_hash=H(binding),
                         claimed_at__isnull=True, expires_at__gt=now).update(claimed_at=now)
    if n != 1: raise FlowInvalid            # unknown, expired, replayed, wrong browser: one outcome

redeem(code, binding):                       # inside the A09 transaction
    n = OAuthFlow.filter(login_code_hash=H(code), binding_hash=H(binding),
                         redeemed_at__isnull=True, login_code_expires_at__gt=now,
                         user__isnull=False).update(redeemed_at=now)
    if n != 1: raise AuthRequired()
```

A presented binding that does not match is not a claim: a person who only knows the `state` cannot burn the real user's flow. Every failure is the same answer (`oauth_failed` redirect at A10, `AUTH_REQUIRED` at A09), so the endpoints do not reveal which check failed. Digest lookups on high-entropy values follow the repo's existing `token_hash` pattern.

### 5.3 Account rules and the first-sign-in race (decision 5)

`sign_in(profile)` runs in one short `transaction.atomic()` after both Google calls have finished:

1. Require `profile.email_verified is True` (strict boolean), a non-empty `sub`, and an email of at most 254 characters; else `ProviderError('profile')` which is `oauth_failed`. Normalise the email with `normalize_email().strip().lower()` (the DB check `users_email_lowercase` requires it).
2. `identity = OAuthIdentity.get(provider='google', subject=sub)`. If found: use `identity.user`; refuse with `suspended` if `status == 'suspended'`; update `last_used_at`. An existing identity signs in even when sign-up is closed, and even if the user's stored email now differs from Google's.
3. If not found and `User.objects.filter(email=email).exists()`: raise `OAuthRefused('email_in_use')`. Nothing is created or linked.
4. If not found and not `runtime_settings.signup_open()`: raise `OAuthRefused('signup_closed')`.
5. Else create: `User.objects.create_user(email, None, name)` (`set_password(None)` makes the password unusable, so `authenticate_password` can never succeed for this account), `role='player'`, `status='active'`, `onboarding_done=False` (model defaults; `public_slug` comes from `User.save`), plus the `OAuthIdentity`. Name is the provider name stripped of non-printable characters and cut to 80, falling back to the email local part. No rating rows are created (neither does A01). Admins are never created or elevated here; the role is never read from the provider.
6. Update the flow row (`user`, `login_code_hash`, `login_code_expires_at`, `new_user`) and return the plain code.

**Race (two callbacks for one new `sub`, or an A01 sign-up for the same email landing in between).** Step 5 runs inside a nested `atomic()` (a savepoint). On `IntegrityError` leave the savepoint, re-read the identity by `(provider, sub)`: found means the other request won, so use that user; not found means the email was taken by someone else in the gap, so `OAuthRefused('email_in_use')`. This is the same shape as `RegisterView`'s `except IntegrityError`.

### 5.4 Transaction boundaries and audit

| Step | Transaction |
|---|---|
| A08 create flow, prune | autocommit, one insert |
| A10 claim | one `UPDATE` statement, autocommit |
| Google token call, userinfo call | none open (`ATOMIC_REQUESTS` stays unset; never wrap A10 in `atomic`) |
| A10 `sign_in` | one short `atomic()` with a nested savepoint for creation |
| A09 | one `atomic()` covering redeem claim, load user and `issue_session`; if the user is suspended, leave the block (the claim commits, the code is spent) and then raise `AUTH_REQUIRED` with reason `ACCOUNT_SUSPENDED`, following the rule at the top of `services.py` (persist, then raise); if `issue_session` fails the claim rolls back and the code stays usable |

**Audit (question 5).** `audit.write(request, ...)` reads `request.user.role` and refuses outside a transaction. All three views are `PublicView` with `UNAUTHENTICATED_USER = None`, so `request.user` is `None` and the writer would raise `AttributeError`; A10 also has no transaction at all. Decision: no `audit_log` row for sign-in or sign-up. Reasons: A01 and A02 write none, contract 6.5 lists privileged mutations, and an append-only table with a row per sign-in is noise. Observability comes from `pg.auth` log lines (section 10). If the owner later wants a sign-up audit row, the mechanism is: inside the `sign_in` or A09 `atomic()`, set `request.user = user` (DRF `Request.user` has a setter) and call `audit.write(request, action='auth.oauth_signup', object_type='user', object_id=user.pk, after={'provider': 'google'})`. Never put email, code or token in `after`. PLAN-015 TASK-006 prescribes audit writes in `redeem`; drop them.

### 5.5 Gate semantics (decision 4)

`runtime_settings.google_sign_in_enabled()` returns `settings.GOOGLE_AUTH_ENABLED and _bool('auth.googleSignInEnabled', True)`. The env flag is master; the admin value can only turn it off. `_oauth_gate()` raises `NotFound` unless it is true, on all three endpoints (as the stubs do today).

Check against `settings_service.py`:

| Env flag | Stored admin value | Effective (endpoints) | Admin screen today | Consistent |
|---|---|---|---|---|
| off | none | off | `_defaults()` seeds env value: off | yes |
| off | `true` | off | `read()` overlays stored value: **on** | **no** |
| off | PATCH `true` | off | accepted and stored | **no** |
| on | none | on | on | yes |
| on | `false` | off | off | yes |

Fix (small, in `adminapi`, which PLAN-015 says not to touch): in `read()` set `data['auth']['googleSignInEnabled'] = bool(env) and bool(stored_or_default)`, and make the `googleSignInEnabled` validator reject `true` with `VALIDATION_FAILED` on `auth.googleSignInEnabled` ("Not configured on the server") when the env flag is off. Also remove `auth.googleSignInEnabled` from `NOT_APPLIED_KEYS` in `web/src/features/admin/settings/settings-meta.ts` once the endpoints enforce it (the plan missed this). Optional UI nicety: disable the switch when `integrations.google` is false. Because startup validation (5.7) makes "env flag on" imply "configured", `_integrations()['google']` stays truthful.

### 5.6 Provider client (`accounts/google_oauth.py`)

**Library: Authlib** (`authlib.integrations.requests_client.OAuth2Session`; BSD-3-Clause; adds `Authlib` and `joserfc` to `requirements.txt`, `cryptography` and `requests` are already installed). Authlib owns the protocol mechanics (authorize URL, S256 challenge, token request and response parsing, Bearer userinfo call). Our module keeps only what is ours: the endpoints, the derived verifier, the timeouts, the error mapping.

- `build_auth_url(state, verifier)`: `OAuth2Session(client_id, client_secret, scope='openid email profile', redirect_uri=..., code_challenge_method='S256', default_timeout=(3, 5)).create_authorization_url('https://accounts.google.com/o/oauth2/v2/auth', state=state, code_verifier=verifier, prompt='select_account')`. Authlib computes the S256 challenge from the verifier we pass in, so the HMAC-derived verifier (5.1, `verifier_for(state)`) is unchanged and nothing is stored. No `nonce` (no ID token is used), no `access_type` (online is the default).
- `exchange_code(code, verifier)`: `session.fetch_token('https://oauth2.googleapis.com/token', code=code, code_verifier=verifier)`. `fetch_profile()`: `session.get('https://openidconnect.googleapis.com/v1/userinfo')` with the token Authlib attached as Bearer. `token_type` must be `Bearer`; the access token is used once and dropped. A new session object per request, never shared or cached.
- Timeout `(3, 5)` through `default_timeout`. `allow_redirects=False` stays required (same as `content/storage.py` and `revalidation.py`); the implementer must confirm Authlib passes it through to both calls and, if it does not, set it on the underlying session's `request`. Authlib's own token-error exception is caught and re-raised as ours; it must not escape.
- One exception, `ProviderError(reason)` where `reason` is a coarse enum (`network`, `timeout`, `http_4xx`, `http_5xx`, `bad_json`, `profile`, plus an allow-listed RFC 6749 `error` string such as `invalid_grant` or `invalid_client`). Authlib exceptions and `requests` exceptions both map into it. No response body, token or secret ever enters a message or a log (Authlib exception text can include the provider's `error_description`: use only the allow-listed `error` string).
- The ID token is still not parsed; userinfo stays the identity source. Authlib and `joserfc` could verify the ID token against Google's JWKS, which would save the second call, but that adds JWKS fetching, caching and `iss`, `aud`, `exp` and `nonce` handling for no functional gain at this volume. Revisit only if latency matters.
- Not used: Authlib's Django integration (`authlib.integrations.django_client`). It keeps state in the Django session, which this project does not use, and would bypass the database flow state and browser binding of 5.1 and 5.2.

### 5.7 Configuration (`pgchess/settings.py`)

| Setting | Source | Rule |
|---|---|---|
| `GOOGLE_AUTH_ENABLED` | env, exists | master switch |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | env | when the flag is on and either is empty or starts with `placeholder`: `ImproperlyConfigured` naming the variable, never its value |
| `GOOGLE_OAUTH_REDIRECT_URI` | derived: `FRONTEND_URL + '/api/auth/oauth/google/callback'` | not an env variable (decision 6) |
| `FRONTEND_URL` | env, exists | when the flag is on: must be `https://` outside `DEBUG` and have no path, query or fragment; it is the only source of the final redirect |
| `OAUTH_BINDING_COOKIE_NAME` | derived: `pg_oauth` in `DEBUG`, `__Secure-pg_oauth` otherwise | same convention as `AUTH_REFRESH_COOKIE_NAME` |

Flag off: none of the Google variables is read and the app starts with them unset.

## 6. API contracts

All three keep their ARCH-001 paths and the `/api` prefix the browser sees. Rate limits use `ratelimit.check_and_hit` with per-IP scopes `oauth-start-ip`, `oauth-callback-ip`, `oauth-exchange-ip`.

### 6.1 A08 `GET /auth/oauth/google/start`

Order: gate, rate limit (`OAUTH_START_PER_IP`), `oauth_service.start()`, assert the URL scheme is `https` and the host is `accounts.google.com` (defence in depth; the web adapter checks again, F-16).

Response 200: `data = { url }`. Headers: `Cache-Control: no-store` set explicitly (a cached start response would hand every visitor the same state and cookie). `Set-Cookie`: the binding cookie. Errors: `NOT_FOUND`, `RATE_LIMITED`.

### 6.2 A09 `POST /auth/oauth/exchange` (decision 2, D1)

Request: `{ code }`; `Collector.reject_unknown({'code'})`; `code` is text, 1 to 512, `strip=False` (matches `oauthExchangeInputSchema`). Gate and limit run first. The binding cookie is read from `request.COOKIES`.

Response 200, **additive change**: `data = { user: MeDto, accessToken, refreshToken? }`, identical to A02: `refreshToken` appears in body mode only; in cookie mode the refresh cookie is set by `_token_response`. The binding cookie is deleted on every A09 answer that reaches the redeem step.

Errors (existing codes only): `NOT_FOUND` (gate off), `VALIDATION_FAILED` (body), `RATE_LIMITED`, `AUTH_REQUIRED` with no reason for an unknown, expired, used, unbound or mismatched code, `AUTH_REQUIRED` with reason `ACCOUNT_SUSPENDED` for a suspended account.

**Why D1 yes.** `establish()` writes the role hint, sets signed-in state and feeds `loginDestination` (which needs `onboardingDone` to send a new Google user to `/welcome`). Tokens-only forces a `GET /auth/me` after `setSession`; if that call fails the user is signed in server-side and half-signed-in in the browser. The change is additive (a new key) and no client exists yet.

**Contract wording to apply (owner edits ARCH-001; I have not).**

- Backend contract 2.4 row "Google OAuth", replace "`POST /auth/oauth/exchange { code }` returns token pair (body or cookie mode matching above)" with: "`POST /auth/oauth/exchange { code }` returns `{ user, accessToken, refreshToken? }` exactly as `POST /auth/login` (refresh token in body mode only; refresh cookie in cookie mode). The redirect and the exchange require the browser-binding cookie set by start. Linking is not implemented: a Google email that already belongs to an account without a Google identity is refused (`email_in_use`) pending OQ-12 and OQ-13."
- Row A09: "`{ code }` to `{ user, accessToken, refreshToken? }` (A02 shape); `AUTH_REQUIRED`, optionally with reason `ACCOUNT_SUSPENDED`."
- Row A10: replace "creates or links the account" with "creates the account on first sign-in; never links"; add "the provider redirect URI is on the web origin (`FRONTEND_URL` plus `/api/auth/oauth/google/callback`) and reaches the API through the rewrite".
- Web 12.6: the sentence "Live wiring is out of scope (NG-08)" no longer holds for this feature.

**Web type change.** `response-schemas.ts`: `authResponses.exchangeOAuthCode = authResultSchema` (was `sessionTokensSchema`). `pg-api.ts`: `exchangeOAuthCode(input, opts): Promise<AuthResult>`. `adapters/real.ts`: call `http.json(..., authResultWireSchema)` and return `foldAuthResult(wire)`, exactly as `login`. `lib/mock/auth`: make `exchangeOAuthCode` return what `signIn(...)` returns (type alignment only; no new mock behaviour). `oauthExchangeInputSchema` is unchanged.

### 6.3 A10 `GET /auth/oauth/google/callback`

After the gate passes this endpoint never returns JSON. Wrap everything after the gate in a handler that turns any exception into a redirect (`oauth_failed`), logging only the exception class. Steps:

1. Rate limit by IP. `RateLimited` becomes `?error=oauth_failed` (no new slug).
2. If `error` is present: `access_denied` only when the value is exactly `access_denied`, else `oauth_failed`. Never echo it.
3. `code` and `state` must be strings within 512 and 128 characters, and the binding cookie must be present; else `oauth_failed`.
4. `claim_callback` (5.2), `exchange_code` with the derived verifier, `fetch_profile`, `sign_in` (5.3). `ProviderError` and `FlowInvalid` give `oauth_failed`; `OAuthRefused(slug)` gives its slug.
5. Redirect with `HttpResponseRedirect(settings.FRONTEND_URL + '/auth/callback?' + urlencode({'code': login_code}))`, or `{'error': slug}`. The base is the setting only; no request value ever reaches the target. Error redirects delete the binding cookie; the success redirect keeps it for A09.
6. Headers on every A10 response: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`. Django's `SecurityMiddleware` only sets `Referrer-Policy` when absent, so the view's value wins.

### 6.4 Limits and headers summary

| Endpoint | Limit (per IP, starting point) | Edge | Headers |
|---|---|---|---|
| A08 | 30 per minute | none | `Cache-Control: no-store`, `Set-Cookie` binding |
| A10 | 30 per minute | add an optional Vercel rule for GET start and callback (OPS-001); not required | `Cache-Control: no-store`, `Referrer-Policy: no-referrer` |
| A09 | 30 per minute | FW-05 already limits this path to 60 per 60 s | default `no-store`; refresh cookie in cookie mode |

PLAN-015's 20, 30, 20 is replaced by 30, 30, 30: one completed sign-in costs one hit on each scope, so this allows 30 sign-ins per minute per IP, below FW-05 for A09, and it avoids throttling a venue behind one NAT earlier than login does (OPS-001 PRE-04). All tunable in `core/ratelimit.py`.

**Cookie versus body token mode for A09.** Mode is decided by `AUTH_TOKEN_MODE`, read per request, and A09 uses `_token_response`, so it behaves like login in both modes (no extra CSRF header: like login it is credential-bearing, requires `application/json` which forces a CORS preflight cross-site, and needs the binding cookie). The binding cookie is independent of token mode.

## 7. Frontend design

### 7.1 Responsibilities

| Concern | Backend | Frontend |
|---|---|---|
| Google URL, PKCE, secret | owns | never sees the secret or verifier; navigates to the allow-listed URL |
| Provider `code` and `state` | consumed at A10 | never reach a page or script |
| Our one-time code | mints, single use, bound | reads from the URL once, strips it, posts it |
| Session, role | issues, authoritative | `establish()` stores tokens and role hint |
| Error slugs | fixed set | copy map |
| Return-to | none | `sessionStorage` intent via `GoogleSignInButton` |

### 7.2 `/auth/callback` (decision 7)

Files: `app/(auth)/auth/callback/page.tsx` (keep `routeMetadata('auth-callback')`, render the component), `features/auth/OAuthCallback.tsx` (client), `features/auth/oauth-flow.ts` (pure: slug to copy, exchange failure to copy, parse of the query).

Behaviour:

1. First render is a neutral "processing" state (same on server and client, no hydration mismatch). In the mount effect, guarded by a `useRef` flag, read `window.location.search`, copy `code` or `error` into a ref, and **immediately** call `window.history.replaceState(null, '', '/auth/callback')` (F-10). Do this before waiting for anything else. The ref flag survives React StrictMode's mount, cleanup, mount cycle, so the second run does nothing. Do not abort the request in the effect cleanup (that would cancel the only run); ignore results after a real unmount with a mounted ref.
2. Read the captured value from the ref, not from `useSearchParams` (Next integrates `replaceState`, so the hook would go empty after the strip).
3. Wait until `useAuthStatus()` leaves `loading` (instant for a signed-out browser; no network without a role hint). If already signed in: discard the code (it expires in 120 s) and `router.replace(loginDestination(user, takeReturnTo(), undefined))`; no exchange.
4. If an `error` was captured: show copy for the slug, no network call. If neither `code` nor `error` (refresh after the strip, direct visit): show the generic "link no longer valid" state. A refresh therefore never retries.
5. Else call `completeOAuth(code)` once. Success: `router.replace(loginDestination(user, returnTo, undefined))` using the `SignInResult` from `establish()`. `GoogleSignInButton` already stored the intent in `sessionStorage` before leaving; it survives the round trip in the same tab. A new Google player has `onboardingDone=false` and lands on `/welcome?returnTo=...`.
6. Failure: `ApiError` mapping. `AUTH_REQUIRED` with reason `ACCOUNT_SUSPENDED` gives the `suspended` copy; any other `AUTH_REQUIRED` and `NOT_FOUND` give "that sign-in link expired or was already used"; `RATE_LIMITED` uses `copyFor`; network and server errors use `copyFor` too. **A failed exchange is final for that code**: no automatic retry and no "retry" button (the server may already have spent it). Every failure offers a link to `/login` and moves focus to the heading; processing is `role="status"`, failure is `role="alert"`.
7. Never render a raw query value; the slug is looked up in a closed map, unknown values fall to the generic copy.

Proposed copy (the content owner may edit; keep the slug keys):

| Slug | Title | Body |
|---|---|---|
| `access_denied` | Google sign-in was cancelled | You can try again, or sign in with your email and password. |
| `oauth_failed` | We could not finish Google sign-in | Something went wrong between us and Google. Try again in a moment, or use your email and password. |
| `email_in_use` | This email already has an account | Sign in with your email and password. If you forgot it, reset it from the sign-in page. |
| `signup_closed` | Sign-ups are closed right now | New accounts are paused. If you already have an account, sign in with your email and password. |
| `suspended` | This account cannot sign in | Contact the organisers for help. |
| unknown or none | That sign-in link is no longer valid | Start again from the sign-in page. |

### 7.3 Auth controller change

`auth-controller.ts`: add `completeOAuth: (code: string) => Promise<SignInResult>` to `AuthActions`, widen the `auth` `Pick` to include `'exchangeOAuthCode'`, and implement `completeOAuth: async (code) => establish(await auth.exchangeOAuthCode({ code }))`. Same contract as `login`: rejects with `ApiError`, state unchanged. **`AuthProvider.tsx` must also change** (PLAN-015 calls it conditional): it destructures `{ login, register, logout, refreshUser }` into a frozen object, so `completeOAuth` must be added there or `useAuthActions()` will not expose it.

### 7.4 Other web changes

- `lib/security/headers.ts`: add `{ source: '/auth/callback', headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }] }` next to the `/reset-password` rule (the page carries `?code=` until the strip; F-10 lists Referrer-Policy). Missing from PLAN-015.
- CSP: no change. The Google `connect-src` and `frame-src` entries for `/auth/:path*` exist but this flow is a top-level navigation and a same-origin fetch; nothing needs widening.
- `settings-meta.ts`: remove the Google key from `NOT_APPLIED_KEYS` (5.5).

## 8. Failure model (decision 3)

### 8.1 Redirect slugs from A10 (closed set)

| Slug | Raised when | Notes |
|---|---|---|
| `access_denied` | provider `error` is exactly `access_denied` | person declined consent |
| `oauth_failed` | everything else: other provider errors, missing or malformed params, missing binding cookie, unknown, expired, replayed or unbound state, Google call failure, unverified email, rate limit, any unexpected exception | one slug on purpose, so the page cannot be used to probe which check failed; the reason goes to the log only |
| `email_in_use` | verified email belongs to a user with no Google identity | stop gap (section 13); disclosed only to someone who just proved control of that email at Google |
| `signup_closed` | no identity, no email match, `signup_open()` false | existing identities still sign in |
| `suspended` | identity found, user suspended | A09 re-checks because status can change within 120 s |

### 8.2 A09

| Case | Response |
|---|---|
| gate off | 404 `NOT_FOUND` |
| bad body | 400 `VALIDATION_FAILED` with `fields.code` |
| unknown, expired, used, unbound or wrong-browser code | 401 `AUTH_REQUIRED`, no reason |
| suspended user | 401 `AUTH_REQUIRED`, reason `ACCOUNT_SUSPENDED` |
| rate limited | 429 `RATE_LIMITED` |

**No new error codes.** The web error-code and reason enums are unchanged (`ACCOUNT_SUSPENDED` already exists in `authFailureReasonSchema`). The slugs are a redirect-only vocabulary and live in `oauth-flow.ts`, not in `error-codes.ts`.

### 8.3 Other failure modes

| Failure | Effect | Handling |
|---|---|---|
| Google slow or down | A10 waits up to about 16 s on one worker | tight timeouts, `oauth_failed`, flow spent, retry from the start |
| Database error during `sign_in` | user not created, code not minted | redirect `oauth_failed`; nothing partial because it is one transaction |
| `issue_session` fails at A09 | 500 | claim rolled back with the transaction, code still valid until expiry |
| Two tabs start sign-in | second A08 overwrites the cookie, first flow fails binding | `oauth_failed`; acceptable |
| Browser blocks cookies or in-app browser drops them | A10 `oauth_failed` (log reason `binding_missing`) | email sign-in still works |
| Admin switch turned off mid-flow | A10 and A09 answer 404 | rare; JSON 404 shown to that one person |
| Process restart mid-flow | none | state is in Postgres |
| `SECRET_KEY` rotated mid-flow | in-flight flows fail | 10-minute window |

## 9. Security considerations and what a later review should check

Authentication: Google authenticates a verified email; we issue the standard session. Authorization: role is `player` and comes only from our default; the provider cannot influence it.

Properties to check in the deferred review:

1. State is 256-bit random, stored only as a digest, single use via one conditional `UPDATE`, expires in 10 minutes.
2. The binding cookie is checked at both A10 and A09, is `HttpOnly`, `SameSite=Lax`, `Path=/api/auth/oauth`, `Secure` outside `DEBUG`, and a missing or mismatching cookie yields the same answer as an unknown value.
3. PKCE S256 is sent and the verifier is never stored or logged; the HMAC key is `SECRET_KEY`-derived.
4. The final redirect is built only from `FRONTEND_URL` plus fixed paths; `error` and `code` query values are never reflected; slugs come from a closed set; `FRONTEND_URL` is validated when the flag is on.
5. The Google URL returned by A08 has scheme `https` and host `accounts.google.com`; the web adapter re-checks.
6. `email_verified is True` is required; identity is keyed on `sub`, never on email; an existing email without an identity is refused, not linked.
7. New users are `player`, `active`, unusable password; no code path sets `role` or `is_admin` from provider data.
8. No DB transaction is open during the two Google calls; the first-sign-in race ends in one user.
9. A09 claim and `issue_session` are one transaction; the code is single use and expires in 120 seconds; the suspended branch commits the claim then raises.
10. A08 is `no-store`; A10 sends `no-store` and `no-referrer`; the callback page sends `no-referrer`, strips the query before any other work, and exchanges at most once.
11. Nothing sensitive is logged (code, state, binding, tokens, Google bodies, email, `sub`, secret); Django's access log records the path only; check whether Vercel request logs keep query strings and shorten retention if they do (the exposed values are single use, bound and short lived).
12. `GOOGLE_OAUTH_CLIENT_SECRET` lives only in Railway; no `NEXT_PUBLIC_` variable carries it (the web build guard already refuses such names).
13. Rate limits apply before any Google call; A10 errors never become a JSON stack or a 500 page.
14. `authenticate_password` returns the same timing for an unusable password as for a wrong one (RISK-G06). Small change in `accounts/services.py`: when `user.has_usable_password()` is false run `check_password(password, _DUMMY_HASH)` before returning `None`.
15. A Google-created user later promoted to admin has no password, so step-up (`POST /auth/step-up`) fails until they set one through the reset flow. Consider blocking promotion of a password-less account or documenting it in the admin player screen; not part of this slice.
16. Account deletion and privacy purge: identities cascade with the user; confirm in OPS-003.

## 10. Observability

- Logger `pg.auth`, key=value lines, no PII: `event=oauth_start`; `event=oauth_callback outcome=<ok|slug> reason=<allow-list> new_user=<0|1> user_id=<uuid>`; `event=oauth_exchange outcome=<ok|invalid|suspended> user_id=<uuid>`. The log helper accepts only allow-listed keys and values (same discipline as FEAT-002 ADR Decision 25).
- `reason` allow-list: `state_invalid`, `binding_missing`, `param_invalid`, `rate_limited`, `provider_network`, `provider_timeout`, `provider_http_4xx`, `provider_http_5xx`, `provider_bad_json`, `profile_invalid`, `email_unverified`, `invalid_grant`, `invalid_client`, `unexpected`.
- Alerts: `invalid_client` (secret wrong or rotated), a sustained provider failure rate, a `binding_missing` spike (suggests the rewrite or an in-app browser drops cookies).
- No audit row (section 5.4).

## 11. Deployment, configuration and rollout (decision 8)

### 11.1 Where the callback lives

**On the web origin in production.** Registered redirect URI: `https://<production domain>/api/auth/oauth/google/callback` (the `FRONTEND_URL` host; ARCH-001 hosting assumes `pgchess.in`), arriving at Django through the `/api/*` rewrite. Reasons: (1) the binding cookie is host-scoped and is set by A08 on the web origin, so a callback on the Railway hostname would not receive it; (2) Google's consent screen wants an authorised domain you own, not a generated hostname; (3) Vercel Firewall and one origin match ARCH-001 12.7. This corrects PLAN-015, which registers `https://<api host>/api/...` and `http://localhost:8000/...`, and it removes the plan's separate `GOOGLE_OAUTH_REDIRECT_URI` variable.

### 11.2 Environment variables

| Where | Variable | Notes |
|---|---|---|
| Railway (prod, staging) | `GOOGLE_AUTH_ENABLED=true` | off until everything else is set |
| Railway | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | per environment, never in Vercel |
| Railway | `FRONTEND_URL` | exists; https origin without a path |
| Vercel | `NEXT_PUBLIC_GOOGLE_AUTH=true` | build-time; redeploy to change |
| Both | `AUTH_TOKEN_MODE`, `TRUSTED_PROXY_COUNT` | existing; unchanged |
| none | `BACKEND_PUBLIC_URL` | not used by this feature (PLAN-015 rollout step 4 lists it) |

### 11.3 Redirect URI rules per environment

Google requires an exact match: scheme, host, port, path, no trailing slash, no wildcards. One OAuth client per environment:

| Environment | Authorised redirect URI |
|---|---|
| Production | `https://<FRONTEND_URL host>/api/auth/oauth/google/callback` |
| Staging | the staging domain, same path (previews have random hostnames and cannot use Google sign-in; previews run on mocks anyway) |
| Local full stack | `http://localhost:3000/api/auth/oauth/google/callback` (the Next dev server rewrites `/api/*` to Django) |
| Local backend only | set `FRONTEND_URL=http://localhost:8000` and register `http://localhost:8000/api/auth/oauth/google/callback`; the final redirect then lands on a Django 404 but shows `?code=...`, which can be posted to A09 with a curl cookie jar (cookies are not port-scoped on localhost) |

Authorised JavaScript origins are not needed (server-side code flow). Authorised domain on the consent screen: the production domain, with links to the existing privacy and terms pages.

### 11.4 Vercel rewrite and protection implications (all VERIFY)

- The rewrite must pass A10's 302, its `Location` and `Set-Cookie` through unchanged, and A08's `Set-Cookie` (the refresh cookie already depends on the second). Test on staging first (RISK-G01).
- Next dev's rewrite proxy is expected to pass redirects through; check once locally.
- OPS-001 line 233 says the Google redirect needs no protection bypass because it lands in the user's browser. With the callback on the web origin the browser still carries its own cookies, so a protected staging site works for team members; confirm that a cross-site top-level GET carries the Vercel protection cookie.
- Real client IP: A10 and A08 use the same `client_ip` chain as login; OPS-001 SEC-05 applies.

### 11.5 Google consent screen (D3)

External apps in **Testing** status accept only listed test users (a small cap) and show warnings; publishing to **In production** is needed before public launch. For the basic scopes `openid email profile` verification is generally not required, but Google may still require a homepage, privacy policy link and authorised domain (VERIFY current rules; do not state limits as fact). Publishing is an owner action in Google Cloud and is outside the code.

### 11.6 Rollout

1. Merge with both flags off (nothing visible). 2. `migrate`, then `check_rls --apply` (two new tables; the deploy runbook already runs it after migrate, and `check_rls` fails on Supabase when a table lacks RLS). 3. Local walk-through: new user, returning user, denied consent, reused code, suspended user, existing email with a password (`email_in_use`), closed sign-ups, cookies blocked. 4. Staging with its own client; confirm the rewrite VERIFY items. 5. Production: set variables, enable `GOOGLE_AUTH_ENABLED`, build the web with `NEXT_PUBLIC_GOOGLE_AUTH=true`, leave the admin switch as the instant kill switch. 6. Rollback: admin switch off (instant), or the env flag. Tables stay.

Limitation to tell the owner: because the web flag is build-time, turning the admin switch off hides nothing; the button remains and a click ends in an error (RISK-G04).

## 12. Alternatives considered

| Topic | Option | Verdict |
|---|---|---|
| Flow state | Django cache (default per-process memory) | rejected: fails across processes, replicas and overlapping deploys |
| | Signed stateless state | rejected: no single use, replayable until expiry |
| | Redis | rejected: new infrastructure for a few hundred rows a day |
| | **Postgres rows** | **chosen** |
| Browser binding | none, state only (PLAN-015) | rejected: login CSRF (RFC 6749 10.12) |
| | **A**: HttpOnly Lax cookie set by A08 (chosen) | needs the callback on the web origin |
| | **B**: web generates a nonce, sends it to A08 (query) and A09 (body), keeps it in `sessionStorage` | fallback if the rewrite cannot carry cookies or redirects; changes the A08 and A09 request shapes and puts the nonce in a URL |
| Verifier | random value in a column (PLAN-015) | acceptable but stores a secret-ish value |
| | **HMAC of state, not stored** | **chosen** |
| Identity source | userinfo over TLS | **chosen** |
| | ID token claims from the token endpoint | valid per OIDC 3.1.3.7 but needs hand-written `iss`, `aud`, `exp` checks |
| | full JWT signature verification with JWKS | rejected: needs JWKS fetching and caching plus hand-written claim checks, even though Authlib brings `joserfc` |
| Protocol code | hand-written with `requests` (original draft) | rejected by owner (2026-12-02): security-critical code better left to a maintained library |
| | `django-allauth` | rejected: brings its own models, views, session and linking logic that fight A08 to A10 and the no-linking decision |
| | `google-auth` / `google-auth-oauthlib` | rejected: Google-only, oriented to Google API credentials, and does not do the authorize and PKCE steps for a web server flow as cleanly |
| | **Authlib `requests` client** | **chosen**: protocol only, caller-owned state, supplies PKCE from our verifier, no models or views |
| D1 | **A09 returns `{ user, tokens }`** | **chosen** |
| | tokens only plus `GET /auth/me` | rejected: second request on a half-built session |
| Callback origin | **web origin through the rewrite** | **chosen** |
| | Railway hostname | rejected: host-scoped cookie not sent, generated hostname on the consent screen |
| Audit | none (**chosen**), `auth.oauth_signin` on every sign-in | the latter is inconsistent with A01 and A02 and noisy |
| Linking | link by verified email | out of scope by owner decision, unsafe with OQ-13 open |
| Login code lifetime | 60 s (PLAN-015), **120 s** | 120 s chosen |

## 13. Interim rule, and what real linking would have to decide

**Interim (stop gap, not a design).** If no `OAuthIdentity` matches the Google `sub` and a user with the (lowercased) verified email exists, A10 redirects with `?error=email_in_use`, creates nothing and links nothing. The person signs in with email and password (or resets the password). This stays until OQ-12 (link automatically or require sign-in first; FEAT-000 default "link only after email is verified by Google") and OQ-13 (password sign-up has no email verification) are answered.

Before real linking, decide at least:

1. Email verification on password sign-up, or neutralising the existing password on link. Today an attacker can register a victim's email with a password they know, and a later automatic link would hand them the Google login.
2. Automatic link versus a signed-in confirmation (a link only after the person proves the password or an emailed token).
3. Workspace and reassigned addresses: a Google account whose email was recycled has a new `sub`; the link must be by confirmed ownership, not by email alone.
4. Admins: never auto-link (step-up needs a password).
5. Revoke existing sessions on link; write an `audit_log` row (a privileged account change) with actor and provider.
6. Unlinking and last-credential protection (a user must keep one sign-in method).
7. The `(user, provider)` unique constraint here already forbids two Google identities on one user; relax it only if multiple Google accounts are wanted.

## 14. PLAN-015 corrections (not applied; the plan is not edited)

General: section 2 point 2 says Google's `code` and `state` "never reach the browser pages we control". They do reach the browser as the callback request URL; they never reach a page we render or any script. Reword. Section 2 point 6 and D1 to D3 stand. Section 7 step 1 ("merge together") is fine but A09's type change needs the backend first.

| Task | Correction |
|---|---|
| TASK-001 | Drop `GOOGLE_OAUTH_REDIRECT_URI` (derive from `FRONTEND_URL`); add `OAUTH_BINDING_COOKIE_NAME`; validate `FRONTEND_URL` (https, no path) when the flag is on; reject placeholder values. The default redirect URI is `http://localhost:3000/...`, not `localhost:8000`. |
| TASK-002 | Limits 30, 30, 30 (not 20, 30, 20). |
| TASK-003 | Gate function is right, but the claim "do not touch adminapi" is wrong: add a task in `adminapi` for the effective-value read and the PATCH rejection (5.5), plus the web `NOT_APPLIED_KEYS` removal. |
| TASK-004 | `OAuthFlow`: remove `code_verifier`; add `binding_hash`, `claimed_at` (replaces `consumed_at`), `redeemed_at`, `new_user`; index on `expires_at`. `OAuthIdentity`: remove `email`; add unique `(user, provider)`. Add `check_rls --apply` to the acceptance or rollout. |
| TASK-005 | Use Authlib's `requests` `OAuth2Session` (section 5.6); add `Authlib` to `requirements.txt` (pinned range, see the ADR); timeouts `(3, 5)` not 10 s; `allow_redirects=False` confirmed to reach both calls; `verifier_for(state)` replaces `new_code_verifier()`; Authlib and `requests` exceptions both map to `ProviderError` with a coarse reason; require `email_verified is True`; log only allow-listed RFC 6749 error strings. |
| TASK-006 | Claims are conditional `UPDATE`s, not `select_for_update` plus flag; nested savepoint for the create race, re-read on `IntegrityError`; login code 120 s; require the binding at both claims; A09 redeem and `issue_session` share one transaction and the suspended refusal raises after commit; **remove all `audit.write` use** (public views have no `request.user` and A10 has no transaction); add the `authenticate_password` timing fix (section 9, item 14). |
| TASK-007 | A08 sets the binding cookie and sets `Cache-Control: no-store` explicitly; A10 turns every failure after the gate, including `RateLimited`, into a redirect; only the literal `access_denied` maps to that slug; A09 deletes the binding cookie. Replace "CSRF protection comes from the single-use state" with the binding cookie. The localhost round-trip acceptance needs the web dev server (or the backend-only setup in 11.3). |
| TASK-008 | As written, plus the mock `exchangeOAuthCode` returns what `signIn(...)` returns; `pg-api.test.ts` type assertions derive from `authResponses`, so they stay valid. |
| TASK-009 | `AuthProvider.tsx` edit is **required**, not conditional (explicit frozen action list). |
| TASK-010 | Capture and strip the query before waiting on auth status; guard with a `useRef`; read the captured value from the ref (not `useSearchParams`); do not abort in cleanup; no retry of a failed code; add `headers.ts` Referrer-Policy for `/auth/callback`. |
| TASK-011 | Setup guide: redirect URIs per 11.3, not the API host; remove `BACKEND_PUBLIC_URL`; add a note on the build-time web flag (RISK-G04), the Vercel VERIFY items and `check_rls`. Also list the ARCH-001 erratum (6.2) and the OPS-001 and DEPLOY-001 updates for the owner. |
| Missing tasks | adminapi consistency fix; `headers.ts` change; `services.authenticate_password` timing fix (can ride with TASK-006). |
| Order | TASK-001, 002, 004 parallel; TASK-003 and the new adminapi task parallel with TASK-005; then 006, 007 in sequence (all `accounts`); web tasks after 007 as planned. |
| Section 5 (rollout) | Add `check_rls --apply`; replace the localhost URI; staging walk-through of the rewrite before production; note the admin switch does not hide the button. |

## 15. Risks and open decisions

See `risks` and `open_decisions` in the front matter. Needs the owner: D1, D2, acceptance of the binding cookie and the web-origin callback, D3 consent-screen publishing, and the gunicorn worker count.

## 16. Schema conformance

Checked against `schemas/architecture.schema.yaml` on 2026-12-01 by parsing the front matter and checking required fields, patterns and enums.

| Schema property | Value | Result |
|---|---|---|
| `id` (`^ARCH-[0-9]{3,}$`) | ARCH-003 | Pass |
| `type` (const `architecture`) | architecture | Pass |
| `feature_id` (`^FEAT-[0-9]{3,}$`) | FEAT-000 (the inventory that defines F-AUTH-005; no per-feature FEAT exists) | Pass |
| `version` (integer, at least 1) | 1 | Pass |
| `status` (enum) | draft (set to `ready` after the owner answers section 15) | Pass |
| `proposed_solution` (non-empty) | present | Pass |
| `components` (id, name, responsibility) | 9 entries | Pass |
| `data_changes`, `apis`, `integrations`, `security`, `observability`, `performance`, `migration`, `risks`, `decisions`, `assumptions`, `open_decisions` | present, enums valid | Pass |
