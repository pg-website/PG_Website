---
id: PLAN-015
type: plan
feature_id: FEAT-000
architecture_id: ARCH-003
version: 3
status: draft
date: 2026-12-07
---

# PLAN-015: Google sign-in on django-allauth (contract A08, A09, A10)

Replace the flag-gated 404 stubs for Google sign-in with a working flow, and build the `/auth/callback` screen. The button, the API types and the admin switch already exist.

**What changed in version 3.** The owner chose (2026-12-07) to let a library run the whole OAuth flow, not only the calls to Google. Version 2 used Authlib for the HTTP calls but still wrote its own flow-state table, browser-binding cookie, derived PKCE verifier, one-time login code, Google identity table, find-or-create and first-sign-in race handling. Version 3 hands all of that to **django-allauth** (headless mode, Google provider). What stays ours is small: the on/off gate, the rate limits, the account rules (as allauth adapter hooks), and one bridge endpoint that turns allauth's short-lived Django session into our normal bearer session.

This reverses DEC-030 decisions 1, 6 (partly) and 7, and changes the shape of A08 and A10. Those changes need a new ADR before TASK-007 starts (see "Open items"). ARCH-003 is still the source for the failure copy, gate semantics, the admin inconsistency, the web screen and the rollout; its sections 5.1 to 5.3 and 5.6 (flow table, binding cookie, provider client) are replaced by this plan.

Execution rules (from earlier decisions): backend first, no new mocks; one Django app per task; agents run `manage.py check` plus migrations (backend) and `typecheck`, `lint`, `check:deps`, `check:tokens` (web) only; the owner runs one `next build` per batch; **tests and security review are deferred** until the main pages are done; do not touch the owner's uncommitted files. `feature_id` is `FEAT-000` because no per-feature requirement document exists.

Items marked **VERIFY** are allauth behaviours the docs do not spell out. The implementer confirms each one against the installed allauth source and writes the answer into the task's notes before building on it.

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
| Session issue, cookie-mode CSRF header check, rate limiter | `accounts/services.issue_session(user)`, `views._require_csrf_header`, `views._token_response`, `core/ratelimit.py` |
| `User.save()` assigns `public_slug` on insert | `backend/accounts/models.py:77` (so users created by allauth get one too) |

## 2. Design summary

### 2.1 Who does what

| Concern | Version 2 (own code) | Version 3 |
|---|---|---|
| Authorize URL, PKCE (S256), state, token call, profile | Authlib plus our derived verifier | **allauth** Google provider, `OAUTH_PKCE_ENABLED` |
| Flow state and single use | `OAuthFlow` table, conditional `UPDATE` | **allauth**, state kept in the Django session (Postgres `django_session`) |
| Login-CSRF binding to the browser | our binding cookie | **the Django session cookie** (allauth's state lives in it) |
| Callback endpoint (A10) | our view | **allauth's** callback view |
| Google identity storage, unique `(provider, uid)` | `OAuthIdentity` table | **allauth** `SocialAccount` |
| Find-or-create user, first-sign-in race | our service | **allauth**, plus our adapter hooks for the rules |
| Sign-up closed, email already used, suspended, email not verified | our service | **our `SocialAccountAdapter`** |
| One-time login code (A09 input) | our code on the flow row | **none**: A09 reads the allauth session once and ends it |
| Bearer session, refresh cookie | ours | ours (unchanged) |
| Gate and rate limits | ours | ours (a small middleware covers allauth's URLs) |

### 2.2 Flow

1. **A08 start** (`GET /api/auth/oauth/google/start`, ours). Gate, rate limit, then return `{ action, fields }`: `action` is the allauth headless provider-redirect path, `fields` are `provider=google`, `process=login`, `callback_url=/auth/callback` and `csrfmiddlewaretoken` (from `django.middleware.csrf.get_token`, which also sets the `csrftoken` cookie). `Cache-Control: no-store`. **Contract change**: A08 used to return `{ url }`.
2. **Browser** builds a hidden `<form method="post">` from that answer and submits it. This is a top-level navigation, same origin through the Vercel `/api/*` rewrite.
3. **allauth** (`POST /api/_allauth/browser/v1/auth/provider/redirect`) checks CSRF, stores state and the PKCE verifier in the Django session, and redirects to `accounts.google.com`.
4. **Google** redirects to `{FRONTEND_URL}/api/accounts/google/login/callback` (allauth's view; this is **A10**, no longer our code). allauth checks state, exchanges the code with PKCE, reads the profile, runs our adapter hooks, creates or finds the user and `SocialAccount`, logs the user into the **Django session**, and redirects to `/auth/callback`. On failure it redirects to `/auth/callback?error=<code>`; our adapter's refusals redirect to `/auth/callback?error=<our slug>`.
5. **A09 exchange** (`POST /api/auth/oauth/exchange`, ours). The callback page posts with no body fields. The view requires the custom CSRF header, reads the user from the Django session, **flushes the Django session** (so it is single use and lives for seconds), then issues our session with `_token_response(session, {'user': me_dto(user)})`. **Contract change**: no `code` in the body; the response is `{ user, accessToken, refreshToken? }` like login (was D1).

The Django session is used **only** by allauth and A09. `BearerAuthentication` stays the only DRF authentication class, so a Django session never authorises any other endpoint.

### 2.3 Rules (unchanged from version 2, now adapter hooks)

- **Gate:** `GOOGLE_AUTH_ENABLED` env flag is master; the admin setting can only turn it off. Either off: A08, A09 and every allauth path answer 404 `NOT_FOUND`.
- **Account linking is out of scope.** A Google account with no `SocialAccount` whose email already belongs to any user is refused with `email_in_use`; nothing is linked. `SOCIALACCOUNT_EMAIL_AUTHENTICATION` and `..._AUTO_CONNECT` stay `False`. Stop gap pending OQ-12 and OQ-13 (ARCH-003 section 13).
- New Google users: `role=player`, `status=active`, unusable password, `onboardingDone=false`, `signup_open()` respected (existing Google users still sign in when sign-up is closed). The role is never read from the provider; admins are never created or elevated.
- Google must report `email_verified` as the boolean `true` (strict, not a string).
- Suspended users: refused at the callback with `suspended`, and again at A09 with `AUTH_REQUIRED` reason `ACCOUNT_SUSPENDED` (persist, then raise).
- **No provider tokens stored** (`SOCIALACCOUNT_STORE_TOKENS = False`). `SocialAccount.extra_data` is cut down to the `sub` only by the adapter (data minimisation, same intent as version 2's "no email column").
- **No audit row** for sign-in or sign-up; `pg.auth` log lines instead, never with the email, state, code or token.
- **No new error codes.** Fixed redirect slugs: `access_denied`, `oauth_failed`, `email_in_use`, `signup_closed`, `suspended`. Any allauth error value is mapped by the web page to one of these, never shown raw.

### 2.4 Scope

Out of scope: other providers, linking and unlinking, profile sync, provider token storage, allauth's local login, sign-up, password and email-management endpoints (our A01 to A07 stay the only ones).

### 2.5 Open items for the owner

- **New ADR (DEC-031)** replacing DEC-030 decisions 1, 6 and 7 with this design, recording the A08 and A09 contract changes and the new Django session. Recommended before TASK-007. The architect writes it; this plan does not.
- **D1 (changed): approved by the owner on 2026-12-07.** A08 returns `{ action, fields }`; A09 takes no `code` and returns `{ user, tokens }`.
- **D2: confirmed by the owner on 2026-12-07.** Keep the `email_in_use` refusal.
- **Not launched (owner, 2026-12-07):** there are no real users or production data, so there are no backward-compatibility constraints. Contract changes need no deprecation path, and existing local data (stored admin values, test accounts) need no migration or cleanup.
- **D3:** publish the Google consent screen before public launch.
- **New tables:** `django_session`, allauth's `account_emailaddress`, `socialaccount_socialaccount`, `socialaccount_socialapp`, `socialaccount_socialtoken` (empty), plus allauth's other `account` tables. All need RLS via `check_rls --apply`.
- **ARCH-001 erratum:** contract 2.4 and rows A08, A09, A10, and web 12.6, need editing by the owner. Not done by this plan.
- **Gunicorn:** set `WEB_CONCURRENCY` of 2 or more; a slow Google call blocks a sync worker (RISK-G03).
- **Vercel (RISK-G01, high, unverified):** the external rewrite must pass the form POST, the 302s with `Location`, and `Set-Cookie` for the session and CSRF cookies, and must not strip the trailing slash of the allauth callback path. Test on staging before production.
- **allauth version:** pin `>=65.23.1,<66` (current on 2026-12-04; recent releases fixed several OAuth and headless security issues). Re-check the release notes for advisories at TASK-001.

---

## 3. Tasks

| ID | Title | Owner | Depends On | Risk | Status |
|----|-------|-------|-----------|------|--------|
| TASK-001 | allauth dependency, settings, middleware, env example | backend-engineer | none | medium | done |
| TASK-002 | OAuth rate-limit constants | backend-engineer | none | low | done |
| TASK-003 | Runtime gate `google_sign_in_enabled()` | backend-engineer | TASK-001 | low | done |
| TASK-004 | Mount allauth URLs, gate and limit middleware, migrations, RLS | backend-engineer | TASK-001, TASK-002, TASK-003 | medium | done (check_rls --apply on Supabase at deploy) |
| TASK-005 | Admin setting reports the effective Google value | backend-engineer | none | low | done |
| TASK-006 | Social account adapter (account rules) | backend-engineer | TASK-004 | high | done |
| TASK-007 | A08 start, A09 bridge, password-login timing fix | backend-engineer | TASK-006 | high | done |
| TASK-008 | Backend local round trip and VERIFY notes | backend-engineer | TASK-007 | medium | done (Google calls mocked; owner: one real-client round trip) |
| TASK-009 | Web API: new A08 and A09 shapes | frontend-engineer | TASK-008 | low | done |
| TASK-010 | Google button submits the form; controller `completeOAuth` | frontend-engineer | TASK-009 | medium | done |
| TASK-011 | `/auth/callback` screen and Referrer-Policy | frontend-engineer | TASK-010 | medium | done |
| TASK-012 | Admin settings screen: Google switch applies | frontend-engineer | TASK-005, TASK-008 | low | done |
| TASK-013 | Docs: status, OpenAPI, setup guide | backend-engineer | TASK-008, TASK-011 | low | done |

Removed from version 2: the `OAuthFlow` and `OAuthIdentity` models, `accounts/google_oauth.py` (Authlib client), `accounts/oauth_service.py` (flow, claim, redeem, find-or-create, race handling), our A10 view, the binding cookie, the derived PKCE verifier and the one-time login code. Authlib is no longer a dependency.

---

## 4. Task details

### TASK-001: allauth dependency, settings, middleware, env example

- **Owner:** backend-engineer
- **Goal:** Install allauth with only the pieces we use, configured so it cannot open any login path other than Google.
- **Dependencies:** none
- **Affected Files:**
  - `backend/requirements.txt`
  - `backend/pgchess/settings.py`
  - `backend/.env.example`
- **Implementation Notes:**
  - `requirements.txt`: `django-allauth[socialaccount,headless]>=65.23.1,<66`. It supports Django 6.1 and needs Python 3.11 or newer (confirm the runtime version on Railway).
  - `INSTALLED_APPS`: add `django.contrib.sessions`, `django.contrib.messages`, `allauth`, `allauth.account`, `allauth.socialaccount`, `allauth.socialaccount.providers.google`, `allauth.headless`.
  - `MIDDLEWARE` (order matters): `SessionMiddleware` after `SecurityMiddleware`; `CsrfViewMiddleware` after `CommonMiddleware`; then `AuthenticationMiddleware`, `MessageMiddleware`, `allauth.account.middleware.AccountMiddleware`. DRF `APIView`s are CSRF-exempt, and `content/dev_storage.upload` is already `@csrf_exempt`; check that no other plain Django view accepts a POST.
  - `TEMPLATES`: add a minimal Django templates backend with `APP_DIRS=True` and the `request` context processor if allauth's checks or views need it (VERIFY; headless-only may not render any).
  - `AUTHENTICATION_BACKENDS = ['django.contrib.auth.backends.ModelBackend', 'allauth.account.auth_backends.AuthenticationBackend']`. Our password login does not call `django.contrib.auth.authenticate`, so this only affects allauth.
  - Sessions: database backend (default; shared across workers and replicas). `SESSION_COOKIE_NAME` `pg_sid` in `DEBUG`, `__Secure-pg_sid` otherwise; `SESSION_COOKIE_PATH='/api/'`; `SESSION_COOKIE_HTTPONLY=True`; `SESSION_COOKIE_SAMESITE='Lax'` (Google's redirect back is a top-level GET); `SESSION_COOKIE_SECURE=not DEBUG`; `SESSION_COOKIE_AGE=900` (15 minutes); `SESSION_SAVE_EVERY_REQUEST=False`.
  - CSRF: `CSRF_TRUSTED_ORIGINS=[FRONTEND_URL]`; `CSRF_COOKIE_SECURE=not DEBUG`; `CSRF_COOKIE_SAMESITE='Lax'`.
  - allauth: `HEADLESS_ONLY=True`; `HEADLESS_CLIENTS=('browser',)`; `HEADLESS_FRONTEND_URLS={'socialaccount_login_error': FRONTEND_URL + '/auth/callback'}`; `SOCIALACCOUNT_ONLY=True` (no local allauth accounts); `SOCIALACCOUNT_ADAPTER='accounts.allauth_adapter.SocialAccountAdapter'`; `SOCIALACCOUNT_AUTO_SIGNUP=True`; `SOCIALACCOUNT_EMAIL_AUTHENTICATION=False`; `SOCIALACCOUNT_EMAIL_AUTHENTICATION_AUTO_CONNECT=False`; `SOCIALACCOUNT_STORE_TOKENS=False`; `SOCIALACCOUNT_LOGIN_ON_GET=False`; `SOCIALACCOUNT_REQUESTS_TIMEOUT=5`; `ACCOUNT_USER_MODEL_USERNAME_FIELD=None`; `ACCOUNT_LOGIN_METHODS={'email'}`; `ACCOUNT_SIGNUP_FIELDS=['email*']`; `ACCOUNT_EMAIL_VERIFICATION='none'` (Google's verified flag is checked by the adapter; allauth must never send mail); `ACCOUNT_RATE_LIMITS=False` (allauth's limiter uses the cache, which is per process here; ours covers these paths in TASK-004); `ACCOUNT_DEFAULT_HTTP_PROTOCOL='https'` outside `DEBUG`.
  - Google provider in `SOCIALACCOUNT_PROVIDERS['google']`: `APP={'client_id': ..., 'secret': ..., 'key': ''}` from env (no `SocialApp` row), `SCOPE=['openid', 'email', 'profile']`, `AUTH_PARAMS={'access_type': 'online', 'prompt': 'select_account'}`, `OAUTH_PKCE_ENABLED=True`, `FETCH_USERINFO=False` unless the ID token lacks `email_verified` (VERIFY).
  - Env: `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`. Derive `GOOGLE_OAUTH_REDIRECT_URI = FRONTEND_URL + '/api/accounts/google/login/callback'` (for docs and the check in TASK-008; it is not passed to Google by us).
  - When `GOOGLE_AUTH_ENABLED` is true: raise `ImproperlyConfigured` naming the variable (never its value) if the client id or secret is empty or starts with `placeholder`, or if `FRONTEND_URL` is not `https://` outside `DEBUG` or has a path, query or fragment. Flag off: the Google variables are not read, the provider `APP` is left empty, and the app starts with them unset.
  - `.env.example`: client id and secret with placeholder values; note the derived redirect URI and the local value `http://localhost:3000/api/accounts/google/login/callback`.
- **Acceptance Criteria:**
  - [ ] Flag off: the app starts with no Google variables set.
  - [ ] Flag on with a missing, placeholder or malformed value: startup fails with a clear message that does not print values.
  - [ ] `pip install -r requirements.txt` succeeds on a clean venv; `python manage.py check` passes.
  - [ ] The existing auth endpoints (A01 to A07) behave as before (manual smoke: register, login, refresh, logout).
- **Tests Required:** deferred
- **Risk:** medium (global middleware change)
- **Status:** done

### TASK-002: OAuth rate-limit constants

- **Owner:** backend-engineer
- **Goal:** Named limits for the endpoints we gate.
- **Dependencies:** none
- **Affected Files:** `backend/core/ratelimit.py`
- **Implementation Notes:** `OAUTH_START_PER_IP`, `OAUTH_CALLBACK_PER_IP`, `OAUTH_EXCHANGE_PER_IP`, each `Limit(30, MINUTE)`. Scopes `oauth-start-ip`, `oauth-callback-ip`, `oauth-exchange-ip`. `OAUTH_START_PER_IP` covers both A08 and allauth's provider-redirect POST (one sign-in costs two hits on that scope, so use `Limit(60, MINUTE)` for it).
- **Acceptance Criteria:**
  - [ ] Three constants exist and nothing else in the file changes.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** done

### TASK-003: Runtime gate `google_sign_in_enabled()`

- **Owner:** backend-engineer
- **Goal:** One function that answers whether Google sign-in is on.
- **Dependencies:** TASK-001
- **Affected Files:** `backend/content/runtime_settings.py`
- **Implementation Notes:** `return settings.GOOGLE_AUTH_ENABLED and _bool('auth.googleSignInEnabled', True)` using the module's `_bool`.
- **Acceptance Criteria:**
  - [ ] Env flag off returns false regardless of the admin value.
  - [ ] Env on with no stored override returns true; stored `false` returns false.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** done

### TASK-004: Mount allauth URLs, gate and limit middleware, migrations, RLS

- **Owner:** backend-engineer
- **Goal:** Expose only the allauth paths the flow needs, behind our gate and limiter, under `/api/` so the Vercel rewrite carries them.
- **Dependencies:** TASK-001, TASK-002, TASK-003
- **Affected Files:**
  - `backend/pgchess/urls.py`
  - `backend/accounts/middleware.py` (new)
  - `backend/pgchess/settings.py` (add the middleware)
- **Implementation Notes:**
  - URLs, **before** the `^api/.*$` catch-all: `path('api/_allauth/', include('allauth.headless.urls'))` and `path('api/accounts/', include('allauth.urls'))`. allauth's paths keep their trailing slashes; `APPEND_SLASH=False` does not affect them.
  - `GoogleAuthGateMiddleware` (after `AccountMiddleware`): for any path under `/api/_allauth/` or `/api/accounts/`:
    - if `google_sign_in_enabled()` is false, answer the envelope `NOT_FOUND` (same body as `core.views.not_found`);
    - allow-list exactly these and answer `NOT_FOUND` for every other allauth path: `POST /api/_allauth/browser/v1/auth/provider/redirect` and `GET /api/accounts/google/login/callback` (VERIFY exact paths in the installed version; add `GET /api/_allauth/browser/v1/config` only if the redirect needs it);
    - apply `OAUTH_START_PER_IP` to the redirect POST and `OAUTH_CALLBACK_PER_IP` to the callback, using `core.ratelimit` and `client_ip`. A limited redirect POST answers `RATE_LIMITED`; a limited callback redirects to `FRONTEND_URL + '/auth/callback?error=oauth_failed'` (a browser navigation must never land on JSON).
    - add `Cache-Control: no-store` and `Referrer-Policy: no-referrer` to every response on these paths.
  - Migrations: run `migrate` (sessions, account, socialaccount tables), then `python manage.py check_rls --apply`, and confirm `check_rls` passes for every new table.
- **Acceptance Criteria:**
  - [ ] Gate off: every `/api/_allauth/...` and `/api/accounts/...` path answers 404 `NOT_FOUND`.
  - [ ] Gate on: only the allow-listed paths answer; for example `/api/accounts/login/`, `/api/_allauth/browser/v1/auth/login` and `/api/accounts/email/` answer 404.
  - [ ] `migrate` applies and reverses cleanly on the local Postgres; `check_rls` passes.
  - [ ] `python manage.py check` passes.
- **Tests Required:** deferred
- **Risk:** medium
- **Status:** done. migrate run on local Postgres; `core/rls.py` fix verified on a Supabase-like cluster (section 7). Run `check_rls --apply` on Supabase at deploy.

### TASK-005: Admin setting reports the effective Google value

Unchanged from version 2.

- **Owner:** backend-engineer
- **Goal:** Make the admin screen and the endpoints agree (ARCH-003 5.5).
- **Dependencies:** none
- **Affected Files:** `backend/adminapi/settings_service.py`
- **Implementation Notes:** In `read()` set `data['auth']['googleSignInEnabled'] = bool(env flag) and bool(stored or default)`. Make the `googleSignInEnabled` validator reject `true` with `VALIDATION_FAILED` on `auth.googleSignInEnabled` ("Not configured on the server") when `GOOGLE_AUTH_ENABLED` is off. Setting `false` stays allowed. Do not change other keys.
- **Acceptance Criteria:**
  - [ ] Env off plus stored `true`: the admin read shows `false`.
  - [ ] Env off: PATCH `true` is rejected; PATCH `false` succeeds.
  - [ ] `python manage.py check` passes.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** done

### TASK-006: Social account adapter (account rules)

- **Owner:** backend-engineer
- **Goal:** Put our account rules into allauth's hooks so allauth's find-or-create follows them.
- **Dependencies:** TASK-004
- **Affected Files:** `backend/accounts/allauth_adapter.py` (new)
- **Implementation Notes:**
  - `SocialAccountAdapter(DefaultSocialAccountAdapter)`. A refusal raises `ImmediateHttpResponse(HttpResponseRedirect(settings.FRONTEND_URL + '/auth/callback?error=<slug>'))` with a fixed slug. **VERIFY** that headless mode honours `ImmediateHttpResponse` from these hooks; if it does not, use the headless adapter's equivalent and record which.
  - `pre_social_login(request, sociallogin)`:
    - `email_verified` in the provider data must be the boolean `True`, the `sub` (`sociallogin.account.uid`) non-empty, the email at most 254 characters; else `oauth_failed`.
    - Existing `SocialAccount` (`sociallogin.is_existing`): if the user is `suspended`, refuse `suspended`. Otherwise allow, even when sign-up is closed.
    - No `SocialAccount` and a `User` with that email (normalised `strip().lower()`) exists: refuse `email_in_use`. Nothing is linked. This pre-empts allauth's own "pending signup" path for email conflicts.
  - `is_open_for_signup(request, sociallogin)`: return `signup_open()`; when false, refuse with `signup_closed` (raise the redirect so the slug is ours, not allauth's).
  - `populate_user(request, sociallogin, data)`: name is printable characters cut to 80, falling back to the email's local part; email normalised. Never read a role.
  - `save_user(request, sociallogin, form=None)`: inside `transaction.atomic()`, set an unusable password, `role` and `status` from the model defaults, `onboardingDone=False`; call the parent to save the user and `SocialAccount`; then set `sociallogin.account.extra_data = {'sub': uid}` and save, so no email, name or picture is kept. Confirm `User.save()` gives a `public_slug`.
  - `on_authentication_error(...)`: log the error class and allauth's error code to `pg.auth` (never the exception text), then redirect to `/auth/callback?error=access_denied` if the user cancelled at Google, else `oauth_failed`.
  - Concurrent first sign-ins for one `sub`: the unique `(provider, uid)` constraint on `SocialAccount` and the unique user email reject the second insert. Confirm the loser ends in a redirect with `oauth_failed`, not a 500 page, and that exactly one user exists.
  - Log `pg.auth` events (`google_sign_in`, `google_sign_up`, `google_refused` with the slug); never the email, state, code or token. No `audit.write`.
- **Acceptance Criteria:**
  - [ ] A new Google user has an unusable password, role `player`, `onboardingDone=false`, a `public_slug`, and a `SocialAccount` whose `extra_data` holds only the `sub`.
  - [ ] A Google email that matches a password account is refused with `email_in_use`; nothing is created or linked.
  - [ ] Sign-up closed: a new Google user is refused with `signup_closed`; an existing Google user still signs in.
  - [ ] A suspended Google user is refused with `suspended`.
  - [ ] Two parallel first-time sign-ins for one `sub` create exactly one user.
  - [ ] `python manage.py check` passes.
- **Tests Required:** deferred
- **Risk:** high (authentication core)
- **Status:** done (verified in TASK-008)

### TASK-007: A08 start, A09 bridge, password-login timing fix

- **Owner:** backend-engineer
- **Goal:** Our two endpoints around allauth, and remove the stub A10.
- **Dependencies:** TASK-006
- **Affected Files:**
  - `backend/accounts/views.py`
  - `backend/accounts/urls.py` (remove the `oauth/google/callback` route; keep the other two)
  - `backend/accounts/services.py` (only `authenticate_password`)
- **Implementation Notes:**
  - `_oauth_gate()` raises `NotFound` unless `runtime_settings.google_sign_in_enabled()`.
  - **A08** `OAuthStartView.get`: gate, `OAUTH_START_PER_IP`, then `ok({'action': '/api/_allauth/browser/v1/auth/provider/redirect', 'fields': {'provider': 'google', 'process': 'login', 'callback_url': '/auth/callback', 'csrfmiddlewaretoken': get_token(request)}})` with `Cache-Control: no-store`. `get_token` sets the `csrftoken` cookie. **VERIFY** that allauth accepts a relative `callback_url` and redirects to it on the web origin; if it needs an absolute URL, use `FRONTEND_URL + '/auth/callback'` and confirm allauth accepts that host.
  - **A10:** delete `OAuthCallbackView`; allauth's callback replaces it.
  - **A09** `OAuthExchangeView.post`: gate; `Collector.reject_unknown(set())` (empty body); `OAUTH_EXCHANGE_PER_IP`; require the `X-CSRF-Token` header in **both** cookie and body modes (this endpoint is authenticated by a cookie, so the cookie-mode-only `_require_csrf_header` is not enough). Then:
    - read the user with `django.contrib.auth.get_user(request)`; anonymous answers `AUTH_REQUIRED`;
    - call `django.contrib.auth.logout(request)` (flushes the Django session; single use) **before** issuing anything;
    - in one `atomic()`: reload the user; if suspended, remember it; else `issue_session(user)`;
    - after the block: suspended raises `AuthRequired(reason='ACCOUNT_SUSPENDED')`; else return `_token_response(session, {'user': me_dto(user)})`.
    - The response also expires the session cookie (the `logout` does this).
  - `authenticate_password`: also run the dummy hash when the stored password is unusable, so a Google-only account cannot be told apart by timing.
- **Acceptance Criteria:**
  - [ ] Flag off or admin switch off: A08 and A09 return 404 `NOT_FOUND`.
  - [ ] A08 returns the action and fields, sets `csrftoken`, and sends `Cache-Control: no-store`.
  - [ ] A09 without a signed-in Django session, without the CSRF header, or a second time returns 401 `AUTH_REQUIRED`.
  - [ ] Cookie mode sets the refresh cookie exactly like login.
  - [ ] The password login path cannot authenticate a Google-only user, with timing matching a normal failure.
  - [ ] `python manage.py check` passes.
- **Tests Required:** deferred
- **Risk:** high
- **Status:** done (verified in TASK-008)

### TASK-008: Backend local round trip and VERIFY notes

- **Owner:** backend-engineer
- **Goal:** Prove the backend flow end to end before web work starts, and close every VERIFY item.
- **Dependencies:** TASK-007
- **Affected Files:** notes in this plan (append under section 7); code fixes in the files above if a VERIFY item fails
- **Implementation Notes:**
  - Use a Google client whose redirect URI is `http://localhost:3000/api/accounts/google/login/callback` and the web dev server on port 3000 (its `/api` rewrite in front of the backend), or a plain HTML form posting to the backend for a backend-only run.
  - **Callback URL host.** allauth builds the redirect URI from the request. Behind the Vercel external rewrite the backend may see the Railway host, which Google would reject. Confirm what reaches Google. If it is wrong, either trust Vercel's forwarded host (`USE_X_FORWARDED_HOST=True`, only if Vercel sets `X-Forwarded-Host` and the backend is reachable only through Vercel) or subclass the Google OAuth2 adapter to return `settings.GOOGLE_OAUTH_REDIRECT_URI` from `get_callback_url`. Prefer the subclass: it does not trust a header.
  - Record for each VERIFY item: the allauth version, the source file and line read, and the result.
- **Acceptance Criteria:**
  - [ ] A full round trip signs a new user in, A09 returns the user and tokens, and `GET /auth/me` returns them.
  - [ ] Returning user, denied consent (`?error=access_denied` on the page URL), `email_in_use`, `signup_closed` and `suspended` each end at `/auth/callback` with the right slug.
  - [ ] The `redirect_uri` Google receives equals `GOOGLE_OAUTH_REDIRECT_URI` exactly.
  - [ ] After A09, the `django_session` row is gone.
- **Tests Required:** deferred (manual end to end)
- **Risk:** medium
- **Status:** done with the two server-to-Google calls mocked (section 7). Owner: one round trip with a real Google client.

### TASK-009: Web API: new A08 and A09 shapes

- **Owner:** frontend-engineer
- **Goal:** Match the API layer to A08 `{ action, fields }` and A09 `{}` → `{ user, tokens }`.
- **Dependencies:** TASK-008
- **Affected Files:**
  - `web/src/lib/api/types/auth.ts` (`OauthStart` becomes `{ action: string; fields: Record<string, string> }`; `OauthExchangeInput` removed or empty)
  - `web/src/lib/api/types/response-schemas.ts` (start schema; `authResponses.exchangeOAuthCode = authResultSchema`)
  - `web/src/lib/api/pg-api.ts` (`exchangeOAuthCode(...)` renamed `completeGoogleSignIn(opts?)`, returns `Promise<AuthResult>`)
  - `web/src/lib/api/adapters/real.ts` (A08: require `action` to be exactly the allauth redirect path, a same-origin path starting with `/api/_allauth/`, and `fields` to be the four known keys; remove `OAUTH_REDIRECT_HOSTS` and `assertOauthHost`. A09: POST with an empty body and the `X-CSRF-Token` header, then `foldAuthResult(wire)` exactly as `login`)
  - `web/src/lib/mock/auth/auth-service.ts`, `web/src/lib/mock/auth/player-api.ts` (type alignment only; no new mock behaviour)
  - `web/src/lib/api/pg-api.test.ts` (rename only if the method name changed)
  - `web/src/lib/api/README.md`
- **Acceptance Criteria:**
  - [ ] `typecheck`, `lint`, `check:deps` pass.
  - [ ] The resolved type of the A09 method equals that of `login`.
  - [ ] An A08 answer whose `action` is not the expected path is rejected with `BAD_RESPONSE`.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** done

### TASK-010: Google button submits the form; controller `completeOAuth`

- **Owner:** frontend-engineer
- **Goal:** Start sign-in with a form POST, and complete it through the same path as `login`.
- **Dependencies:** TASK-009
- **Affected Files:**
  - `web/src/features/auth/GoogleSignInButton.tsx`
  - `web/src/features/auth/google-redirect.ts` (new: build and submit the hidden form)
  - `web/src/features/auth/auth-controller.ts` (add `completeOAuth: () => Promise<SignInResult>` to `AuthActions`; widen the `auth` `Pick`)
  - `web/src/features/auth/AuthProvider.tsx` (**required**: add `completeOAuth` to the frozen action list)
- **Implementation Notes:**
  - Button: remember `returnTo`, call `startGoogleSignIn()`, then `submitGoogleRedirect(start)`: create a `<form method="post" action={start.action}>` with one hidden input per field, append it to `document.body`, submit. Stays busy while the browser navigates away; errors use `copyFor` as today.
  - `completeOAuth: async () => establish(await auth.completeGoogleSignIn())`. Same contract as `login`: rejects with `ApiError`, state unchanged.
  - **CSP (added during implementation):** Chrome checks `form-action` on every hop of the redirect that follows a form POST, so `form-action 'self'` would block the 302 to Google. `lib/security/csp.ts` adds `https://accounts.google.com` to `form-action` on **every** page (public and client policies) while `NEXT_PUBLIC_GOOGLE_AUTH` is on. It was first scoped to `/login`, which failed in real use: a document keeps the CSP of its first load across client-side navigation, so `/login` reached by a Link from any other page silently blocked the redirect (button stuck loading). The same applies to the referrer policy: after `/auth/callback` (`no-referrer`), the form POST went out with `Origin: null` and Django's CSRF check refused it. The root layout now sets the default `referrer` meta (`strict-origin-when-cross-origin`), which Next swaps in on navigation. F-22 (no third parties on public pages) still holds for every fetch directive; `form-action` loads nothing.
- **Acceptance Criteria:**
  - [ ] Clicking the button posts the form to the allauth path and the browser reaches `accounts.google.com`.
  - [ ] After `completeOAuth`, `useAuthUser()` is the signed-in user and the role hint is written.
  - [ ] `typecheck`, `lint`, `check:deps` pass.
- **Tests Required:** deferred
- **Risk:** medium
- **Status:** done

### TASK-011: `/auth/callback` screen and Referrer-Policy

- **Owner:** frontend-engineer
- **Goal:** Replace the placeholder with processing, success and failure states (ARCH-003 7.2, 7.4).
- **Dependencies:** TASK-010
- **Affected Files:**
  - `web/src/app/(auth)/auth/callback/page.tsx` (keep `routeMetadata('auth-callback')`)
  - `web/src/features/auth/OAuthCallback.tsx` (new, client component)
  - `web/src/features/auth/oauth-flow.ts` (new, pure: error value to slug, slug to copy, exchange failure to copy)
  - `web/src/lib/security/headers.ts` (add `{ source: '/auth/callback', headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }] }` next to the `/reset-password` rule)
- **Implementation Notes:**
  - First render is a neutral processing state (same on server and client). In the mount effect, guarded by a `useRef` flag (StrictMode safe), read `window.location.search`, copy `error` into a ref, then **immediately** `window.history.replaceState(null, '', '/auth/callback')`.
  - Wait until `useAuthStatus()` leaves `loading`. Already signed in: `router.replace(loginDestination(user, takeReturnTo(), undefined))`, no exchange.
  - `error` present: map it to a slug (`access_denied`, `oauth_failed`, `email_in_use`, `signup_closed`, `suspended`; allauth's own values, such as a cancel, map to `access_denied` or `oauth_failed` per TASK-008's notes; anything else is `oauth_failed`), show its copy, no network call.
  - No `error`: call `completeOAuth()` once. There is no code in the URL any more, so a direct visit or a refresh after success simply gets `AUTH_REQUIRED` (the Django session is gone) and shows "link expired or already used".
  - Success: `router.replace(loginDestination(user, returnTo, undefined))`; a new Google player lands on `/welcome?returnTo=...`.
  - Failure: `AUTH_REQUIRED` with reason `ACCOUNT_SUSPENDED` gives the `suspended` copy; other `AUTH_REQUIRED` and `NOT_FOUND` give "link expired or already used"; `RATE_LIMITED`, network and server errors use `copyFor`. No automatic retry and no retry button. Every failure links to `/login`.
  - Never render a raw query value. Processing is `role="status"`, failure is `role="alert"`, focus moves to the heading on failure.
- **Acceptance Criteria:**
  - [ ] After Google, the page exchanges once, strips the query, and lands on the return-to path or role landing; a new player lands on `/welcome`.
  - [ ] `?error=access_denied` and an unknown `?error=x` both show safe copy and a path to `/login`.
  - [ ] Refreshing after success does not sign in again; React StrictMode does not cause a second exchange.
  - [ ] `typecheck`, `lint`, `check:deps`, `check:tokens` pass.
- **Tests Required:** deferred
- **Risk:** medium
- **Status:** done

### TASK-012: Admin settings screen: Google switch applies

Unchanged from version 2.

- **Owner:** frontend-engineer
- **Goal:** Stop marking the Google switch as "not applied" now that the endpoints enforce it.
- **Dependencies:** TASK-005, TASK-008
- **Affected Files:**
  - `web/src/features/admin/settings/settings-meta.ts`
  - `web/src/features/admin/settings/AuthFields.tsx` (optional: disable the switch when `integrations.google` is false)
- **Implementation Notes:** Remove `'auth.googleSignInEnabled'` from `NOT_APPLIED_KEYS`. Skip the optional disable if it needs new API surface. `NEXT_PUBLIC_GOOGLE_AUTH` is a build-time flag, so turning the switch off does not hide the button; a click ends in an error (RISK-G04, accepted).
- **Acceptance Criteria:**
  - [ ] The Google switch no longer shows the "not applied" notice.
  - [ ] `typecheck`, `lint`, `check:deps`, `check:tokens` pass.
- **Tests Required:** deferred
- **Risk:** low
- **Status:** done

### TASK-013: Docs

- **Owner:** backend-engineer
- **Goal:** Record the endpoints as implemented and how to turn the feature on.
- **Dependencies:** TASK-008, TASK-011
- **Affected Files:**
  - `docs/architecture/pgapi-contract/ENDPOINTS-IMPLEMENTED.md` (A08 and A09 new shapes; A10 is allauth's callback)
  - `docs/api/pg-chess-backend.openapi.yaml`
  - `docs/BACKEND_INTEGRATION_STATUS.md`
  - `docs/guides/GOOGLE-OAUTH-SETUP.md` (new, short)
  - `backend/README.md` (one line pointing to the guide)
- **Implementation Notes:** The guide covers: Google Cloud project; OAuth consent screen (External, scopes `openid email profile`, authorised domain, privacy and terms links); one Web application client **per environment**; the **exact** redirect URIs, `https://<FRONTEND_URL host>/api/accounts/google/login/callback` and `http://localhost:3000/api/accounts/google/login/callback` (no trailing slash: Next and Vercel would 308 it to the slash-less path; not the API host); env variables (client id and secret on Railway only; `NEXT_PUBLIC_GOOGLE_AUTH=true` on Vercel, build-time); `migrate` and `check_rls --apply`; the admin switch; the build-time web flag limitation; the Vercel VERIFY items; the `email_in_use` stop gap; `WEB_CONCURRENCY`; that the allauth admin `SocialApp` is not used. No real secrets or client ids. List the ARCH-001 erratum and the OPS-001 and deployment doc updates for the owner; do not edit ARCH-001.
- **Acceptance Criteria:**
  - [ ] No document still calls A08 to A10 a 404 stub, or describes the version 2 flow table or one-time code.
  - [ ] The guide's steps work on a fresh local checkout.
- **Tests Required:** none
- **Risk:** low
- **Status:** done (`docs/guides/GOOGLE-OAUTH-SETUP.md`, ENDPOINTS-IMPLEMENTED, OpenAPI, BACKEND_INTEGRATION_STATUS, backend README). ARCH-001, DEC-031, OPS-001 and DEPLOY-001 are listed in the guide for the owner.

---

## 5. Critical path and parallel work

**Critical path:** TASK-001 → TASK-003 → TASK-004 → TASK-006 → TASK-007 → TASK-008 → TASK-009 → TASK-010 → TASK-011 → TASK-013

| Group | Tasks | Notes |
|-------|-------|-------|
| Group A | TASK-001, TASK-002, TASK-005 | No dependencies; `pgchess`/`requirements`, `core`, `adminapi` are separate files |
| Group B | TASK-003 | Needs TASK-001 |
| Group C | TASK-004 → TASK-006 → TASK-007 → TASK-008 | In sequence: all touch `accounts` or `pgchess` |
| Group D | TASK-009 to TASK-012 | Web work starts only after TASK-008; TASK-012 can run beside TASK-010 and TASK-011 |

## 6. Rollout

1. Merge with `GOOGLE_AUTH_ENABLED=false` and `NEXT_PUBLIC_GOOGLE_AUTH=false`. The new middleware is active but every allauth path answers 404. Smoke-test A01 to A07, since sessions and CSRF middleware are new.
2. Run `migrate`, then `check_rls --apply`.
3. Local walk-through (TASK-008 cases, plus cookies blocked).
4. Staging with its own Google client. **Confirm the Vercel rewrite passes the form POST, the 302s with `Location`, `Set-Cookie` for `csrftoken` and the session cookie, and that the callback path (no trailing slash) reaches Django without a 308** before going on (RISK-G01).
5. Production: separate client with the production redirect URI exactly as registered; set `GOOGLE_AUTH_ENABLED`, client id and secret on Railway; build the web with `NEXT_PUBLIC_GOOGLE_AUTH=true`; publish the consent screen (D3); keep the admin switch as the instant kill switch.
6. **Rollback:** admin switch off (instant; the button stays visible and a click ends in an error) or `GOOGLE_AUTH_ENABLED=false`. Google-created users can still use password reset. Tables stay.

## 7. VERIFY notes

Recorded by TASK-008 on 2026-12-07 against **django-allauth 65.23.1** (paths below are under `site-packages/allauth/`).

**How it was run.** Local Postgres 19 (the owner's dev DB, after `migrate` and the seed commands), backend on :8000, web dev server on :3000 (its `/api` rewrite in front of the backend), `GOOGLE_AUTH_ENABLED=true`, `FRONTEND_URL=http://localhost:3000`. There was no real Google client, so the two server-to-Google calls were mocked in a scratch runserver wrapper (not in the repo): `OAuth2Client.get_access_token` and `google.views._verify_and_decode`. Everything else is real: A08, the form POST, allauth's state and PKCE, the callback, our adapter, A09, the web button and `/auth/callback`. The browser went `/login` → button → allauth → `accounts.google.com` (Google rejected the fake client, as expected); the callback was then replayed in the same browser with the state allauth stored, and the user landed signed in on `/welcome`. **Still to do by the owner:** one round trip with a real Google client, to confirm the two mocked calls (token exchange and ID token claims, including `email_verified`).

| VERIFY item | Source read | Result |
|---|---|---|
| Templates and messages needed? | headless views render no templates | Not needed. `manage.py check` passes and every case below ran with neither installed. |
| `email_verified` without `FETCH_USERINFO` | `socialaccount/providers/google/views.py:85-99` | The ID token is decoded and its claims used; userinfo is fetched only when `picture` is missing. Google's ID token carries `email_verified` for the `email` scope. Confirm on the real round trip. |
| Exact allauth paths | `headless/urls.py`, `socialaccount/providers/google/urls.py` | `POST /api/_allauth/browser/v1/auth/provider/redirect` and `GET /api/accounts/google/login/callback`. `/_allauth/browser/v1/config` is **not** needed. Every other allauth path (config, session, `/api/accounts/login/`, the slashed callback, GET on the redirect) answers 404, gate on or off. |
| **Callback path trailing slash (new)** | Next.js default `trailingSlash: false` | **Failed, then fixed.** Next (and Vercel) answer `/api/accounts/google/login/callback/` with a 308 to the slash-less path, which Django (`APPEND_SLASH=False`) answered 404, so every sign-in would fail. The route, `GOOGLE_OAUTH_REDIRECT_URI`, the middleware allow-list and `.env.example` now use the path **without** a trailing slash. Register it that way in Google Cloud. |
| `ImmediateHttpResponse` from adapter hooks in headless mode | `socialaccount/helpers.py:25-70`, `socialaccount/internal/flows/login.py` | Honoured. Every refusal ended at `/auth/callback?error=<our slug>`. |
| Relative `callback_url` | `headless/socialaccount/forms.py:23-27`, `account/adapter.py:646-679` | Accepted (relative URLs are safe). After the callback, allauth redirects to `http://localhost:3000/auth/callback`. An absolute foreign `callback_url` is rejected → `error=oauth_failed`. |
| Callback URL host | `socialaccount/providers/oauth2/views.py:60-63` | Fixed by `FixedRedirectGoogleOAuth2Adapter`. The authorize request and the token exchange both sent exactly `GOOGLE_OAUTH_REDIRECT_URI`, whichever host the request came in on. PKCE `S256` with a verifier on the exchange. |
| Cancel at Google | `socialaccount/providers/oauth2/views.py:134-140` | `?error=access_denied` → `AuthError.CANCELLED` → `error=access_denied`. |

**Cases (all through :3000):**

- **New user:** a new user is created with no usable password and a `SocialAccount` whose `extra_data` is `{sub}` only. No `SocialToken` is stored. A09 returns 200 with the user and tokens, and `GET /auth/me` with the access token returns the user.
- **A09 replay:** 401 `AUTH_REQUIRED`.
- **Returning user:** same `sub`, signed in, no new rows.
- **Refusals, each ending at `/auth/callback?error=<slug>`:**
  - `email_in_use`: a password account with that email exists; it was not linked.
  - `signup_closed`: `auth.signupOpen=false` and a new `sub`. A returning user still signs in while sign-up is closed.
  - `suspended`
  - `oauth_failed`, any of:
    - Google reports `email_verified=false`. No user is created.
    - The state was tampered with.
    - The redirect POST had no CSRF token.
    - The `callback_url` was foreign.
  - In every refusal case, A09 afterwards gives 401.
- **Gate:**
  - `auth.googleSignInEnabled=false`: A08, the redirect, the callback and A09 all return 404.
  - Back on: works again with no restart.
- **A09 CSRF:**
  - No `X-CSRF-Token` header: 401, and the handoff session is not consumed.
  - Any header value is accepted. This is by design and is the same custom-header rule as cookie-mode refresh: a cross-site page cannot add the header without a CORS preflight, and the session cookie is `SameSite=Lax`.
- **Session cleanup:** the `django_session` row for `pg_sid` exists before A09 and is gone after it. A09 also expires the cookie (`Max-Age=0; Path=/api/`).
- **Caching:** A08 sends `Cache-Control: no-store`.
- **Web:**
  - Signed-in user opening `/auth/callback` client-side: redirected to `/app` with no exchange call.
  - After a full reload (body-mode tokens are memory-only), the page shows "This sign-in link has expired or was already used."
- **RLS (TASK-004):**
  - Plain local Postgres: `check_rls` reports "Supabase: no"; nothing to do.
  - Scratch cluster with `anon` and `authenticated` roles (Supabase-like): `migrate` first failed in `core/rls.py` (`cursor.connection.ops`, an existing bug that would also break `check_rls --apply` on Supabase). Fixed to `cursor.db.ops`. After the fix: 51/51 tables have RLS on, including the allauth tables.
- **Regression:** the existing backend suite passes (320 tests: adminapi, ratings, registrations).
