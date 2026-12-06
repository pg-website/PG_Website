---
id: PLAN-015
type: plan
feature_id: FEAT-000
architecture_id: ARCH-003
version: 2
status: draft
date: 2026-12-02
---

# PLAN-015: Google sign-in (contract A08, A09, A10)

Replace the flag-gated 404 stubs for Google sign-in with a working backend-mediated flow, and build the `/auth/callback` screen. The button, the API types and the admin switch already exist.

Design: `docs/architecture/ARCH-003-google-sign-in.md` (section numbers below refer to it) and the ADR `docs/decisions/2026-12-01-google-oauth-backend-mediated-pkce.md` (DEC-030). This version applies the architect's corrections (ARCH-003 section 14) and the owner's decision to use **Authlib** for the provider protocol (DEC-030 decision 7).

Execution rules (from earlier decisions): backend first, no new mocks; one Django app per task; agents run `manage.py check` plus migrations (backend) and `typecheck`, `lint`, `check:deps`, `check:tokens` (web) only; the owner runs one `next build` per batch; **tests and security review are deferred** until the main pages are done (ARCH-003 section 9 lists the 16 properties the later review should check); do not touch the owner's uncommitted files (none overlap today). `feature_id` is `FEAT-000` because no per-feature requirement document exists (same as ARCH-003).

Supersedes the untracked draft `docs/plans/2026-12-01-google-oauth-integration.md`.

---

## 1. What exists (do not rebuild)

| Piece | Where |
|---|---|
| Stub views `OAuthStartView`, `OAuthExchangeView`, `OAuthCallbackView`, `_oauth_gate()` | `backend/accounts/views.py:233-253`, routes in `backend/accounts/urls.py:15-17` |
| Server flag `GOOGLE_AUTH_ENABLED` | `backend/pgchess/settings.py:142` |
| Admin switch `auth.googleSignInEnabled` (stored, validated, shown in admin UI) | `backend/adminapi/settings_service.py:88,106`, `web/src/features/admin/settings/AuthFields.tsx` |
| Web flag `NEXT_PUBLIC_GOOGLE_AUTH` via `envPublic.GOOGLE_AUTH` | `LoginForm.tsx`, `SignupForm.tsx` |
| `GoogleSignInButton` (calls `startGoogleSignIn`, remembers `returnTo`, navigates) | `web/src/features/auth/GoogleSignInButton.tsx` |
| API methods, host allow-list `OAUTH_REDIRECT_HOSTS`, types `OauthStart`, `OauthExchangeInput` | `web/src/lib/api/adapters/real.ts`, `types/auth.ts`, `pg-api.ts` |
| `/auth/callback` route, currently a `PlaceholderPage` | `web/src/app/(auth)/auth/callback/page.tsx` |
| Return-to intent, `loginDestination()` | `web/src/features/auth/return-to.ts`, `login-flow.ts` |
| Session issue, rate limiter | `accounts/services.issue_session(user)`, `core/ratelimit.py` |

## 2. Design summary (ARCH-003, DEC-030)

1. **A08 start.** Create an `OAuthFlow` row (state digest, binding digest, 10 minute expiry). Return `{ url }` to `accounts.google.com` with S256 PKCE. Set an HttpOnly, SameSite=Lax browser-binding cookie (path `/api/auth/oauth`) and `Cache-Control: no-store`. The PKCE verifier is **not stored**: it is `salted_hmac('pg.oauth.pkce.v1', state)`, recomputed at the callback.
2. **A10 callback.** The Google redirect lands on the **web origin** (`{FRONTEND_URL}/api/auth/oauth/google/callback`, through the Vercel rewrite). Claim the flow with one conditional `UPDATE` that also checks the binding cookie, call Google (no DB transaction open), find or create the user in one short transaction, mint our own one-time login code (120 s), and redirect to `FRONTEND_URL/auth/callback?code=<ours>`. Every failure after the gate is a redirect with a fixed slug, never JSON. Google's `code` and `state` reach the browser only as the callback request URL; they never reach a page or script we render.
3. **A09 exchange.** `POST { code }` redeems our code (binding cookie required) and issues a normal session through `_token_response`, returning **`{ user, accessToken, refreshToken? }` like login** (D1, additive contract change).
4. **Identity** is Google's `sub` in `OAuthIdentity`; the email is not stored. No provider tokens are stored. The userinfo endpoint is the identity source (no ID token parsing).
5. **Provider protocol uses Authlib** (`OAuth2Session`, `requests` client): authorize URL, S256 challenge from our verifier, token request, Bearer userinfo. We keep state, binding, account rules, redirects and error mapping. Authlib's Django integration is not used (session-based state).
6. **State lives in Postgres**, not the cache (no `CACHES` setting; per-process memory fails across workers and replicas).
7. **Gate:** `GOOGLE_AUTH_ENABLED` env flag is master; the admin setting can only turn it off. Either off returns `NOT_FOUND`.
8. **No audit row** for sign-in or sign-up (public views have no `request.user`; A01 and A02 write none). `pg.auth` log lines instead (ARCH-003 section 10).
9. **No new error codes.** A09 uses `AUTH_REQUIRED` (reason `ACCOUNT_SUSPENDED` for suspended accounts).

### Scope decisions

- **Account linking is out of scope** (owner decision, app not launched). Interim rule: a Google `sub` with no identity whose verified email already belongs to any user is refused with the `email_in_use` slug and nothing is linked. This is a stop gap pending OQ-12 and OQ-13 (ARCH-003 section 13).
- New Google users: `role=player`, `status=active`, unusable password, `onboardingDone=false`, `signup_open()` respected (existing identities still sign in). Admins are never created or elevated; the role is never read from the provider.
- Out of scope: other providers, unlinking, profile sync, provider token storage, ID token verification.

### Open items for the owner

- **D1:** approve the additive A09 response (recommended yes). TASK-009 depends on it.
- **D2:** confirm `email_in_use` as the interim behaviour (recommended yes).
- **Binding cookie and web-origin callback:** accept both (reversible; fallback design B is in ARCH-003 section 12).
- **D3:** publish the Google consent screen before public launch (ARCH-003 section 11.5; rules marked VERIFY).
- **ARCH-001 erratum:** contract 2.4 and rows A09/A10, and web 12.6 "Live wiring is out of scope", need editing by the owner (wording in ARCH-003 section 6.2). Not done by this plan.
- **Gunicorn:** the Procfile probably runs one sync worker, so a slow Google call can stall all requests (RISK-G03). Ops should set `WEB_CONCURRENCY` of 2 or more.
- **Vercel (RISK-G01, high, unverified):** whether the external rewrite passes a 302 with `Location` and `Set-Cookie` through unchanged. Test on staging before production.
- **Authlib version:** check the pinned version for advisories when TASK-001 is done.

---

## 3. Tasks

| ID | Title | Owner | Depends On | Risk | Status |
|----|-------|-------|-----------|------|--------|
| TASK-001 | Settings, Authlib dependency, env example | backend-engineer | none | low | pending |
| TASK-002 | OAuth rate-limit constants | backend-engineer | none | low | pending |
| TASK-003 | Runtime gate `google_sign_in_enabled()` | backend-engineer | TASK-001 | low | pending |
| TASK-004 | `OAuthFlow` and `OAuthIdentity` models, migration, RLS | backend-engineer | none | medium | pending |
| TASK-005 | Admin setting reports the effective Google value | backend-engineer | none | low | pending |
| TASK-006 | Google provider client on Authlib | backend-engineer | TASK-001 | medium | pending |
| TASK-007 | OAuth service plus password-login timing fix | backend-engineer | TASK-004, TASK-006 | high | pending |
| TASK-008 | Replace A08/A09/A10 stub views | backend-engineer | TASK-002, TASK-003, TASK-007 | high | pending |
| TASK-009 | Web API: exchange returns `{ user, tokens }` | frontend-engineer | TASK-008 | low | pending |
| TASK-010 | Auth controller and provider `completeOAuth` | frontend-engineer | TASK-009 | medium | pending |
| TASK-011 | `/auth/callback` screen and Referrer-Policy | frontend-engineer | TASK-010 | medium | pending |
| TASK-012 | Admin settings screen: Google switch applies | frontend-engineer | TASK-005, TASK-008 | low | pending |
| TASK-013 | Docs: status, OpenAPI, setup guide | backend-engineer | TASK-008, TASK-011 | low | pending |

---

## 4. Task details

### TASK-001: Settings, Authlib dependency, env example

- **Owner:** backend-engineer
- **Goal:** Read the provider credentials, derive the redirect URI and cookie name, add the library, and fail fast on bad configuration.
- **Rationale:** Only `GOOGLE_AUTH_ENABLED` exists (ARCH-003 5.7).
- **Dependencies:** none
- **Affected Files:**
  - `backend/pgchess/settings.py`
  - `backend/requirements.txt`
  - `backend/.env.example`
- **Implementation Notes:**
  - Add `Authlib>=1.9,<2` to `requirements.txt` (1.9.11 current at planning time; brings `joserfc`; `cryptography` and `requests` already present). Check the pinned version for advisories.
  - Add `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` (env). Do **not** add `GOOGLE_OAUTH_REDIRECT_URI`; derive `GOOGLE_OAUTH_REDIRECT_URI = FRONTEND_URL + '/api/auth/oauth/google/callback'`.
  - `OAUTH_BINDING_COOKIE_NAME`: `pg_oauth` in `DEBUG`, `__Secure-pg_oauth` otherwise (same convention as `AUTH_REFRESH_COOKIE_NAME`).
  - When `GOOGLE_AUTH_ENABLED` is true: raise `ImproperlyConfigured` naming the variable (never its value) if the client id or secret is empty or starts with `placeholder`, or if `FRONTEND_URL` is not `https://` outside `DEBUG` or has a path, query or fragment. Flag off: none of the Google variables is read and the app starts with them unset.
  - `.env.example`: client id and secret with placeholder values only; note that the redirect URI is derived and that the local default is `http://localhost:3000/api/auth/oauth/google/callback`.
- **Acceptance Criteria:**
  - [ ] Flag off: app starts with no Google variables set.
  - [ ] Flag on with a missing, placeholder or malformed value: startup fails with a clear message that does not print values.
  - [ ] `pip install -r requirements.txt` succeeds on a clean venv and `python manage.py check` passes.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** pending

### TASK-002: OAuth rate-limit constants

- **Owner:** backend-engineer
- **Goal:** Add named limits for the three endpoints.
- **Rationale:** `ratelimit.py` holds every `Limit` constant; views take no inline tuples.
- **Dependencies:** none
- **Affected Files:**
  - `backend/core/ratelimit.py`
- **Implementation Notes:** `OAUTH_START_PER_IP`, `OAUTH_CALLBACK_PER_IP`, `OAUTH_EXCHANGE_PER_IP`, each `Limit(30, MINUTE)` (ARCH-003 6.4). One completed sign-in costs one hit on each scope, so this allows 30 sign-ins per minute per IP, below Vercel rule FW-05 for A09 (60 per minute). Scopes: `oauth-start-ip`, `oauth-callback-ip`, `oauth-exchange-ip`.
- **Acceptance Criteria:**
  - [ ] Three constants exist and nothing else in the file changes.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** pending

### TASK-003: Runtime gate `google_sign_in_enabled()`

- **Owner:** backend-engineer
- **Goal:** One function that answers whether Google sign-in is on.
- **Rationale:** The admin switch is stored and shown but nothing enforces it.
- **Dependencies:** TASK-001
- **Affected Files:**
  - `backend/content/runtime_settings.py`
- **Implementation Notes:** `return settings.GOOGLE_AUTH_ENABLED and _bool('auth.googleSignInEnabled', True)` using the module's `_bool`. The env flag is master; the admin override can only turn it off.
- **Acceptance Criteria:**
  - [ ] Env flag off returns false regardless of the admin value.
  - [ ] Env on with no stored override returns true; stored `false` returns false.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** pending

### TASK-004: `OAuthFlow` and `OAuthIdentity` models, migration, RLS

- **Owner:** backend-engineer
- **Goal:** Persist Google identities and the short-lived flow state (ARCH-003 5.1).
- **Rationale:** Identity must be keyed on Google's stable `sub`. State, binding and the one-time code must be shared across workers and replicas.
- **Dependencies:** none
- **Affected Files:**
  - `backend/accounts/models.py`
  - `backend/accounts/migrations/0004_oauth.py` (generated)
- **Implementation Notes:**
  - `OAuthFlow` (`oauth_flows`): `id` UUID; `state_hash` char(64) unique; `binding_hash` char(64); `created_at`; `expires_at` (10 minutes, indexed); `claimed_at` null; `user` FK null (CASCADE); `login_code_hash` char(64) unique null; `login_code_expires_at` null; `redeemed_at` null; `new_user` bool default false. **No verifier column.**
  - `OAuthIdentity` (`oauth_identities`): `id` UUID; `user` FK CASCADE (`related_name='oauth_identities'`); `provider` char(20); `subject` char(255); `created_at`; `last_used_at`. Unique `(provider, subject)` and unique `(user, provider)`. **No email column.**
  - No `oauth_linked` field on `User`.
  - Generate with `makemigrations accounts`. After `migrate`, run `python manage.py check_rls --apply` (both tables need RLS on Supabase).
- **Acceptance Criteria:**
  - [ ] `makemigrations --check` reports no further changes; `migrate` applies and reverses cleanly on the local Postgres.
  - [ ] `check_rls` passes for both new tables.
  - [ ] A duplicate `(provider, subject)` or `(user, provider)` is rejected by the database.
- **Tests Required:** deferred
- **Risk:** medium (schema change on `accounts`)
- **Status:** pending

### TASK-005: Admin setting reports the effective Google value

- **Owner:** backend-engineer
- **Goal:** Make the admin screen and the endpoints agree (ARCH-003 5.5).
- **Rationale:** With the env flag off and a stored `true`, `settings_service.py` shows and accepts "on" while the endpoints answer 404.
- **Dependencies:** none
- **Affected Files:**
  - `backend/adminapi/settings_service.py`
- **Implementation Notes:** In `read()` set `data['auth']['googleSignInEnabled'] = bool(env flag) and bool(stored or default)`. Make the `googleSignInEnabled` validator reject `true` with `VALIDATION_FAILED` on `auth.googleSignInEnabled` ("Not configured on the server") when `GOOGLE_AUTH_ENABLED` is off. Setting `false` stays allowed. Do not change other keys.
- **Acceptance Criteria:**
  - [ ] Env off plus stored `true`: the admin read shows `false`.
  - [ ] Env off: PATCH `true` is rejected; PATCH `false` succeeds.
  - [ ] `python manage.py check` passes.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** pending

### TASK-006: Google provider client on Authlib

- **Owner:** backend-engineer
- **Goal:** A thin module that talks to Google through Authlib and nothing else (ARCH-003 5.6).
- **Rationale:** Keep provider HTTP apart from account logic.
- **Dependencies:** TASK-001
- **Affected Files:**
  - `backend/accounts/google_oauth.py` (new)
- **Implementation Notes:**
  - `from authlib.integrations.requests_client import OAuth2Session`; a **new session per call**, never shared or cached. Construct with `client_id`, `client_secret`, `scope='openid email profile'`, `redirect_uri=settings.GOOGLE_OAUTH_REDIRECT_URI`, `code_challenge_method='S256'`, `default_timeout=(3, 5)`.
  - `verifier_for(state)`: `salted_hmac('pg.oauth.pkce.v1', state, algorithm='sha256').hexdigest()` (64 hex chars).
  - `build_auth_url(state)`: `create_authorization_url('https://accounts.google.com/o/oauth2/v2/auth', state=state, code_verifier=verifier_for(state), prompt='select_account')`. No `nonce`, no `access_type`.
  - `exchange_code(code, state)`: `fetch_token('https://oauth2.googleapis.com/token', code=code, code_verifier=verifier_for(state))`; require `token_type` Bearer. `fetch_profile()`: GET `https://openidconnect.googleapis.com/v1/userinfo`. Return `GoogleProfile(subject, email, email_verified, name)`.
  - Confirm `allow_redirects=False` actually reaches both calls (pass it per call or set it on the session); document how.
  - One exception `ProviderError(reason)` with coarse reasons (`network`, `timeout`, `http_4xx`, `http_5xx`, `bad_json`, `profile`, plus an allow-listed RFC 6749 `error` such as `invalid_grant`). Catch both Authlib and `requests` exceptions. Never put a response body, token, secret or Authlib's exception text (may contain `error_description`) in a message or log.
  - Not used: `authlib.integrations.django_client`.
- **Acceptance Criteria:**
  - [ ] The built URL is https on `accounts.google.com` and carries `code_challenge_method=S256` and a challenge matching `verifier_for(state)`.
  - [ ] A timeout, 4xx, 5xx, redirect or non-JSON answer raises `ProviderError`, never an Authlib or `requests` exception.
  - [ ] No client secret or token appears in logs.
  - [ ] `python manage.py check` passes.
- **Tests Required:** deferred
- **Risk:** medium
- **Status:** pending

### TASK-007: OAuth service plus password-login timing fix

- **Owner:** backend-engineer
- **Goal:** The flow operations and account rules, outside the views (ARCH-003 5.2 to 5.4).
- **Rationale:** Views stay thin like the rest of `accounts`; all state and account rules live in one reviewable place.
- **Dependencies:** TASK-004, TASK-006
- **Affected Files:**
  - `backend/accounts/oauth_service.py` (new)
  - `backend/accounts/services.py` (only `authenticate_password`)
- **Implementation Notes:**
  - `start() -> (url, binding_value)`: create the flow (state and binding from `secrets.token_urlsafe(32)`, only SHA-256 digests stored), return the Google URL and the raw binding value for the cookie. With probability 1 in 50 delete flows whose `expires_at` is over an hour old.
  - `claim_callback(state, binding)`: one conditional `UPDATE ... WHERE state_hash, binding_hash, claimed_at IS NULL, expires_at > now` and check the affected-row count (`!= 1` raises `FlowInvalid`). No `select_for_update`, no held lock. A wrong binding is not a claim.
  - Call Google **outside** any transaction. Then `sign_in(profile)` in one short `atomic()`: require `email_verified is True`, non-empty `sub`, email at most 254 characters, normalise with `normalize_email().strip().lower()`. Existing identity: use it, refuse `suspended`, update `last_used_at`, allowed even when sign-up is closed. No identity and the email exists: `OAuthRefused('email_in_use')`. Sign-up closed: `OAuthRefused('signup_closed')`. Else create inside a **nested `atomic()` savepoint**: `User.objects.create_user(email, None, name)` (unusable password), player, active, plus the identity; name is printable characters cut to 80, falling back to the email local part. On `IntegrityError` leave the savepoint and re-read the identity by `(provider, sub)`: found means use that user; not found means `OAuthRefused('email_in_use')`.
  - Mint the login code (`secrets.token_urlsafe(32)`, digest stored, expires in **120 seconds**) on the flow row with the user and `new_user`; return the plain code.
  - `redeem(code, binding)`: conditional `UPDATE ... WHERE login_code_hash, binding_hash, redeemed_at IS NULL, login_code_expires_at > now, user IS NOT NULL`; `!= 1` raises `AuthRequired()`. The A09 view runs redeem, load user and `issue_session(user)` in one `atomic()`; a suspended user raises `AuthRequired(reason='ACCOUNT_SUSPENDED')` **after** that block exits (persist, then raise).
  - Fixed refusal slugs: `access_denied`, `oauth_failed`, `email_in_use`, `signup_closed`, `suspended`. Nothing user-controlled is ever reflected into them.
  - **No `audit.write`** anywhere (ARCH-003 5.4). Log `pg.auth` events with the flow outcome, never the email, code, state or token.
  - `authenticate_password`: also run the dummy password hash when the stored password is unusable, so a Google-only account cannot be told apart by timing (ARCH-003 section 9, item 14).
  - Role comes from the model default, never from the provider.
- **Acceptance Criteria:**
  - [ ] Replaying a `state` or a login code fails; an expired one fails; a wrong or missing binding fails and does not spend the flow.
  - [ ] No database transaction is open while `google_oauth` runs.
  - [ ] Two parallel first-time sign-ins for one `sub` create exactly one user.
  - [ ] A new Google user has an unusable password, role `player`, `onboardingDone=false`, and a `public_slug`.
  - [ ] The password login path cannot authenticate a Google-only user, with timing matching a normal failure.
  - [ ] A Google email that matches a password account is refused and nothing is created or linked.
  - [ ] `python manage.py check` passes.
- **Tests Required:** deferred
- **Risk:** high (authentication core)
- **Status:** pending

### TASK-008: Replace the A08/A09/A10 stub views

- **Owner:** backend-engineer
- **Goal:** Make the three endpoints work and keep them behind the gate (ARCH-003 section 6).
- **Rationale:** Delivers the contract endpoints the frontend already targets.
- **Dependencies:** TASK-002, TASK-003, TASK-007
- **Affected Files:**
  - `backend/accounts/views.py`
  - `backend/accounts/urls.py` (only if class names change; keep them)
- **Implementation Notes:**
  - Keep `OAuthStartView`, `OAuthExchangeView`, `OAuthCallbackView`. `_oauth_gate()` raises `NotFound` unless `runtime_settings.google_sign_in_enabled()`.
  - **A08:** gate, `OAUTH_START_PER_IP`, `oauth_service.start()`, assert scheme `https` and host `accounts.google.com`, return `ok({'url': url})` with **explicit** `Cache-Control: no-store` and `Set-Cookie` of the binding cookie (HttpOnly, SameSite=Lax, `Path=/api/auth/oauth`, `Secure` outside DEBUG, max age 900 s, name `OAUTH_BINDING_COOKIE_NAME`).
  - **A10:** gate, then wrap everything in a handler that turns any exception, including `RateLimited`, into a redirect to `oauth_failed` (log only the exception class). Provider `error` maps to `access_denied` only when exactly `access_denied`, else `oauth_failed`; never echo it. `code` (max 512) and `state` (max 128) must be strings and the binding cookie must be present. Redirect with `HttpResponseRedirect(settings.FRONTEND_URL + '/auth/callback?' + urlencode(...))`; the base is the setting only. Error redirects delete the binding cookie; success keeps it for A09. Headers on every A10 response: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`.
  - **A09:** gate, `Collector.reject_unknown({'code'})`, `code` text 1 to 512 with `strip=False`, `OAUTH_EXCHANGE_PER_IP`, binding cookie from `request.COOKIES`. Redeem and `issue_session` in one `atomic()`; return `_token_response(session, {'user': me_dto(user)})`. Delete the binding cookie on every answer that reaches the redeem step. Errors use existing codes only.
  - CSRF protection comes from the **browser-binding cookie** plus the single-use state, not state alone.
- **Acceptance Criteria:**
  - [ ] Flag off or admin switch off: all three return 404 `NOT_FOUND`.
  - [ ] `GET .../start` returns an `https://accounts.google.com/...` URL and sets the binding cookie; two calls give different `state` values.
  - [ ] A full round trip on localhost (ARCH-003 11.3: web dev server on port 3000, or the backend-only setup) signs a new user in and `GET /auth/me` returns them.
  - [ ] Denied consent redirects to `/auth/callback?error=access_denied`; a missing or wrong binding cookie redirects to `?error=oauth_failed`.
  - [ ] Reusing the login code returns 401 `AUTH_REQUIRED`; a suspended user returns 401 with reason `ACCOUNT_SUSPENDED`.
  - [ ] Cookie mode sets the refresh cookie exactly like login.
  - [ ] `python manage.py check` passes.
- **Tests Required:** deferred (manual end to end per the rollout)
- **Risk:** high
- **Status:** pending

### TASK-009: Web API: exchange returns `{ user, tokens }`

- **Owner:** frontend-engineer
- **Goal:** Make `player.auth.exchangeOAuthCode` resolve the same shape as `login` (ARCH-003 6.2).
- **Rationale:** `establish()` needs the user for the role hint and `loginDestination`. Waits on owner approval of D1.
- **Dependencies:** TASK-008
- **Affected Files:**
  - `web/src/lib/api/types/response-schemas.ts` (`authResponses.exchangeOAuthCode = authResultSchema`)
  - `web/src/lib/api/pg-api.ts` (`exchangeOAuthCode(...): Promise<AuthResult>`)
  - `web/src/lib/api/adapters/real.ts` (call `http.json(..., authResultWireSchema)` and return `foldAuthResult(wire)`, exactly as `login`)
  - `web/src/lib/mock/auth/auth-service.ts` (type alignment only: return what `signIn(...)` returns; no new mock behaviour)
  - `web/src/lib/api/README.md`
- **Implementation Notes:** Keep `oauthExchangeInputSchema` (`code` only). Do not change `startGoogleSignIn` or `OAUTH_REDIRECT_HOSTS`. The `pg-api.test.ts` type assertions derive from `authResponses`, so they stay valid.
- **Acceptance Criteria:**
  - [ ] `typecheck`, `lint`, `check:deps` pass.
  - [ ] The resolved type of `exchangeOAuthCode` equals that of `login`.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** pending

### TASK-010: Auth controller and provider `completeOAuth`

- **Owner:** frontend-engineer
- **Goal:** Let the callback screen complete a sign-in through the same path as `login` (ARCH-003 7.3).
- **Rationale:** `establish()` already stores tokens, role hint and sign-in state and returns the single-use return-to; reuse it so OAuth and password sessions are identical.
- **Dependencies:** TASK-009
- **Affected Files:**
  - `web/src/features/auth/auth-controller.ts` (add `completeOAuth: (code: string) => Promise<SignInResult>` to `AuthActions`; widen the `auth` `Pick` to include `'exchangeOAuthCode'`)
  - `web/src/features/auth/AuthProvider.tsx` (**required**: it destructures a frozen action list, so `completeOAuth` must be added or `useAuthActions()` will not expose it)
- **Implementation Notes:** `completeOAuth: async (code) => establish(await auth.exchangeOAuthCode({ code }))`. Same contract as `login`: rejects with `ApiError`, state unchanged.
- **Acceptance Criteria:**
  - [ ] After `completeOAuth`, `useAuthUser()` is the signed-in user and the role hint is written.
  - [ ] `useAuthActions()` exposes `completeOAuth`.
  - [ ] `typecheck`, `lint`, `check:deps` pass.
- **Tests Required:** deferred
- **Risk:** medium
- **Status:** pending

### TASK-011: `/auth/callback` screen and Referrer-Policy

- **Owner:** frontend-engineer
- **Goal:** Replace the placeholder with processing, success and failure states (ARCH-003 7.2, 7.4).
- **Rationale:** Screen 15 of the contract; the only page the user sees after Google.
- **Dependencies:** TASK-010
- **Affected Files:**
  - `web/src/app/(auth)/auth/callback/page.tsx` (keep `routeMetadata('auth-callback')`)
  - `web/src/features/auth/OAuthCallback.tsx` (new, client component)
  - `web/src/features/auth/oauth-flow.ts` (new, pure: slug to copy, exchange failure to copy, query parse)
  - `web/src/lib/security/headers.ts` (add `{ source: '/auth/callback', headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }] }` next to the `/reset-password` rule)
- **Implementation Notes:**
  - Route group `(auth)`, feature folder `web/src/features/auth`; reuse `components/ui` primitives.
  - First render is a neutral processing state (same on server and client). In the mount effect, guarded by a `useRef` flag (StrictMode safe), read `window.location.search`, copy `code` or `error` into a ref, then **immediately** call `window.history.replaceState(null, '', '/auth/callback')` (F-10), before waiting on anything else. Read the captured value from the ref, **not** `useSearchParams`. Do not abort in the effect cleanup; ignore results after a real unmount.
  - Wait until `useAuthStatus()` leaves `loading`. Already signed in: discard the code and `router.replace(loginDestination(user, takeReturnTo(), undefined))`, no exchange.
  - `error` captured: show copy for the slug, no network call. Neither `code` nor `error` (refresh after the strip, direct visit): show the generic "link no longer valid" state. A refresh never retries.
  - Else `completeOAuth(code)` once. Success: `router.replace(loginDestination(user, returnTo, undefined))` using the `SignInResult`. The stored intent from `GoogleSignInButton` survives the round trip in the same tab; a new Google player lands on `/welcome?returnTo=...`.
  - Failure: `AUTH_REQUIRED` with reason `ACCOUNT_SUSPENDED` gives the `suspended` copy; other `AUTH_REQUIRED` and `NOT_FOUND` give "link expired or already used"; `RATE_LIMITED`, network and server errors use `copyFor`. **A failed exchange is final for that code**: no automatic retry and no retry button. Every failure links to `/login`.
  - Closed slug map (`access_denied`, `oauth_failed`, `email_in_use`, `signup_closed`, `suspended`, unknown) with the copy in ARCH-003 7.2; never render a raw query value. Processing is `role="status"`, failure is `role="alert"`, focus moves to the heading on failure.
- **Acceptance Criteria:**
  - [ ] Opening `/auth/callback?code=...` exchanges once, strips the query, and lands on the return-to path or role landing; a new player lands on `/welcome`.
  - [ ] `?error=access_denied` and an unknown `?error=x` both show safe copy and a path to `/login`.
  - [ ] Refreshing the page after the strip does not retry the exchange; React StrictMode does not cause a second exchange.
  - [ ] `typecheck`, `lint`, `check:deps`, `check:tokens` pass.
- **Tests Required:** deferred
- **Risk:** medium
- **Status:** pending

### TASK-012: Admin settings screen: Google switch applies

- **Owner:** frontend-engineer
- **Goal:** Stop marking the Google switch as "not applied" now that the endpoints enforce it (ARCH-003 5.5).
- **Rationale:** `auth.googleSignInEnabled` is in `NOT_APPLIED_KEYS`; the earlier plan missed it.
- **Dependencies:** TASK-005, TASK-008
- **Affected Files:**
  - `web/src/features/admin/settings/settings-meta.ts`
  - `web/src/features/admin/settings/AuthFields.tsx` (optional: disable the switch when `integrations.google` is false)
- **Implementation Notes:** Remove `'auth.googleSignInEnabled'` from `NOT_APPLIED_KEYS`. The optional disable is a nicety; skip it if it needs new API surface. Note: `NEXT_PUBLIC_GOOGLE_AUTH` is a build-time flag, so turning the switch off does not hide the button; a click ends in an error (RISK-G04, accepted).
- **Acceptance Criteria:**
  - [ ] The Google switch no longer shows the "not applied" notice.
  - [ ] `typecheck`, `lint`, `check:deps`, `check:tokens` pass.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** pending

### TASK-013: Docs

- **Owner:** backend-engineer
- **Goal:** Record the endpoints as implemented and how to turn the feature on.
- **Rationale:** `BACKEND_INTEGRATION_STATUS.md`, `ENDPOINTS-IMPLEMENTED.md` and the OpenAPI file still say "stub, 404".
- **Dependencies:** TASK-008, TASK-011
- **Affected Files:**
  - `docs/architecture/pgapi-contract/ENDPOINTS-IMPLEMENTED.md` (A08, A09, A10 rows; the A09 response change)
  - `docs/api/pg-chess-backend.openapi.yaml`
  - `docs/BACKEND_INTEGRATION_STATUS.md`
  - `docs/guides/GOOGLE-OAUTH-SETUP.md` (new, short)
  - `backend/README.md` (one line pointing to the guide)
- **Implementation Notes:** The guide covers: Google Cloud project, OAuth consent screen (External, scopes `openid email profile`, authorised domain, privacy and terms links), one Web application client **per environment**, the **exact** redirect URIs from ARCH-003 11.3 (`https://<FRONTEND_URL host>/api/auth/oauth/google/callback`, and `http://localhost:3000/...` for local full stack; not the API host), env variables (client id and secret on Railway only, `NEXT_PUBLIC_GOOGLE_AUTH=true` on Vercel, build-time), `check_rls --apply`, the admin switch, the build-time web flag limitation (RISK-G04), the Vercel VERIFY items (RISK-G01), the `email_in_use` stop gap, and `WEB_CONCURRENCY`. No `BACKEND_PUBLIC_URL` and no `GOOGLE_OAUTH_REDIRECT_URI`. The Google+ API is not needed. No real secrets or client ids. List the ARCH-001 erratum (ARCH-003 6.2) and the OPS-001 / deployment doc updates for the owner; do not edit ARCH-001.
- **Acceptance Criteria:**
  - [ ] No document still calls A08 to A10 a 404 stub.
  - [ ] The guide's steps work on a fresh local checkout.
- **Tests Required:** none
- **Risk:** low
- **Status:** pending

---

## 5. Critical path and parallel work

**Critical path:** TASK-001 → TASK-006 → TASK-007 → TASK-008 → TASK-009 → TASK-010 → TASK-011 → TASK-013

| Group | Tasks | Notes |
|-------|-------|-------|
| Group A | TASK-001, TASK-002, TASK-004, TASK-005 | No dependencies; `pgchess`/`requirements`, `core`, `accounts/models`, `adminapi` are separate apps and files |
| Group B | TASK-003, TASK-006 | Both need only TASK-001; `content` and `accounts` (new file) |
| Group C | TASK-009 to TASK-012 | Web work starts only after TASK-008 (backend first); TASK-012 can run beside TASK-010 and TASK-011 |

Collision note: TASK-004, TASK-006, TASK-007 and TASK-008 all touch `backend/accounts`. TASK-004 (models) and TASK-006 (new file) do not overlap, but run TASK-007 and TASK-008 in sequence, not in parallel.

## 6. Rollout (ARCH-003 11.6)

1. Merge with `GOOGLE_AUTH_ENABLED=false` and `NEXT_PUBLIC_GOOGLE_AUTH=false` (nothing visible changes). A09's type change needs the backend first.
2. Run `migrate`, then `check_rls --apply` (two new tables).
3. Local walk-through with a Google client whose redirect URI is `http://localhost:3000/api/auth/oauth/google/callback`: new user, returning user, denied consent, reused code, suspended user, existing email with a password (`email_in_use`), sign-ups closed, cookies blocked.
4. Staging with its own Google client. **Confirm the Vercel rewrite passes the 302, `Location` and `Set-Cookie` through** before going on (RISK-G01).
5. Production: separate client with the production redirect URI exactly as registered (scheme, host, path, no trailing slash); set `GOOGLE_AUTH_ENABLED`, client id and secret on Railway; build the web with `NEXT_PUBLIC_GOOGLE_AUTH=true`; publish the consent screen (D3); leave the admin switch as the instant kill switch.
6. **Rollback:** admin switch off (instant, no deploy; the button stays visible and a click ends in an error) or `GOOGLE_AUTH_ENABLED=false`. Existing Google-created users keep working through password reset. Tables stay.
