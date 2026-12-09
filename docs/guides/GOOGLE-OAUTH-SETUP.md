# Google sign-in: setup

How to turn on "Continue with Google" (PLAN-015, django-allauth headless). The design and test record are in
`docs/plans/PLAN-015-google-oauth.md` (section 7 has the verified behaviour). No real client ids or secrets belong in
any doc or commit.

## How it works (one paragraph)

The login page calls **A08** (`GET /api/auth/oauth/google/start`), which returns the fields of a hidden form. The
browser POSTs that form to allauth (`/api/_allauth/browser/v1/auth/provider/redirect`), which redirects to Google with
state and PKCE. Google redirects back to allauth's callback, **A10** (`/api/accounts/google/login/callback`). Our
adapter (`backend/accounts/allauth_adapter.py`) applies the account rules, and allauth signs the user into a short-lived
Django session (`pg_sid` cookie, 15 minutes, `Path=/api/`) and redirects to the web page `/auth/callback`. That page
calls **A09** (`POST /api/auth/oauth/exchange`), which ends the Django session and issues the normal PG session.
Everything is same-origin through the web app's `/api` rewrite, so the backend host never appears in the browser.

## 1. Google Cloud

1. Create (or pick) a Google Cloud project for PG.
2. **OAuth consent screen:** User type *External*. Scopes `openid`, `email`, `profile` only. Add the site's domain under
   authorised domains and set the privacy and terms links (`/privacy`, `/terms` on the site). While it is in *Testing*,
   only listed test users can sign in; publish it before launch.
3. **Credentials → Create OAuth client ID → Web application**, one client **per environment** (local, staging,
   production). Each client gets exactly one authorised redirect URI:

   | Environment | Authorised redirect URI |
   |---|---|
   | Local | `http://localhost:3000/api/accounts/google/login/callback` |
   | Staging / production | `https://<FRONTEND_URL host>/api/accounts/google/login/callback` |

   - It is the **web** host (`FRONTEND_URL`), never the Railway API host.
   - **No trailing slash.** Next.js and Vercel redirect a trailing-slash path to the slash-less one (308), and
     the backend has no slashed route. The backend always sends `FRONTEND_URL + /api/accounts/google/login/callback`
     to Google, whatever host a request arrives on, so the registered value must match it exactly.
   - No authorised JavaScript origins are needed.

## 2. Backend (Railway, or `backend/.env` locally)

| Variable | Value |
|---|---|
| `GOOGLE_AUTH_ENABLED` | `true` (master switch; `false` makes every Google path answer 404) |
| `GOOGLE_OAUTH_CLIENT_ID` | the client id from step 1 |
| `GOOGLE_OAUTH_CLIENT_SECRET` | the client secret from step 1 (backend only, never on Vercel) |
| `FRONTEND_URL` | the web origin **users actually end up on**, no path or trailing slash (`http://localhost:3000` locally; in production `https://www.pgchess.in`, because the apex redirects to `www`) |

`FRONTEND_URL` is the only origin the backend's CSRF check trusts for the Google form POST (`CSRF_TRUSTED_ORIGINS`).
If it names the apex while the site is served on `www` (or the reverse), the POST is refused. The Railway log then
shows `google_redirect_csrf_failed reason=Origin checking failed - https://www.… does not match any trusted origins.`
and the user lands on the "couldn't sign you in" page. Register the Google redirect URI on the same host.

With the flag on, startup refuses to run if the id or secret is empty or still a `placeholder…` value, or if
`FRONTEND_URL` is not a bare origin (https outside `DEBUG`). With the flag off the two Google variables are not read.

Do **not** add a `SocialApp` row in Django admin: the provider is configured from the environment, and a row would
conflict with it.

Then migrate and lock down the new tables:

```
python manage.py migrate
python manage.py check_rls --apply
```

On Railway, `migrate` already runs on every deploy (`nixpacks.toml`). `check_rls --apply` does not, so run it once
after the deploy that adds the allauth tables (`account_*`, `socialaccount_*`, `django_session`). On plain local
Postgres it reports "Supabase: no" and changes nothing, which is correct.

Workers: a slow Google call blocks a sync worker for up to 5 s. Production already runs
`gunicorn --workers 5 --threads 4`; keep at least 2 workers if that changes (`WEB_CONCURRENCY`).

## 3. Web (Vercel, or the local dev env)

- `NEXT_PUBLIC_GOOGLE_AUTH=true` shows the button and allows `accounts.google.com` in the login page's CSP
  `form-action`.
- It is a **build-time** flag: Next inlines it, so changing it needs a rebuild and redeploy.
- Locally, `.claude/launch.json` → `web` already sets it, with `API_INTERNAL_URL=http://localhost:8000`.

## 4. Admin switch

Admin → Settings → Auth → **Google sign-in** (`auth.googleSignInEnabled`, default on).
- It is the instant kill switch: off makes A08 to A10 answer 404 at once, with no deploy.
- It can only turn Google off. While `GOOGLE_AUTH_ENABLED` is off, the screen shows the switch off, and saving it on
  is refused with "Not configured on the server".
- Because the web flag is build-time, the button stays visible while the admin switch is off. A click then shows an
  inline "couldn't start Google sign-in" error under the button. To hide the button too, rebuild the web app with `NEXT_PUBLIC_GOOGLE_AUTH=false`.

## 5. Account rules users will meet

| Case | Result (web shows fixed copy for each) |
|---|---|
| New Google account, sign-up open | Account created (no password), signed in, onboarding at `/welcome` |
| Returning Google account | Signed in, also while sign-up is closed |
| Email already used by a password account | Refused, `email_in_use`. **Stop gap:** accounts are not linked automatically; the person signs in with their password (or resets it). |
| New Google account, sign-up closed (`auth.signupOpen=false`) | Refused, `signup_closed` |
| Suspended user | Refused, `suspended` |
| Google says the email is not verified, state mismatch, other errors | Refused, `oauth_failed` |
| User cancels at Google | `access_denied` |

Google-created users can later set a password with "Forgot password?".

## 6. Check it works

1. Start the backend (`python manage.py runserver`) and the web dev server on port 3000.
2. Open `http://localhost:3000/login`, then click **Continue with Google**, choose an account, and expect `/welcome`
   (first time) or the player home.
3. Staging, before production. Confirm the Vercel `/api` rewrite:
   - passes the form POST through;
   - returns the 302s with their `Location` header intact;
   - passes `Set-Cookie` for `csrftoken` and `pg_sid`;
   - delivers `/api/accounts/google/login/callback` to Django without a 308.

## Rollback

- Admin switch off: instant.
- Or set `GOOGLE_AUTH_ENABLED=false` on Railway.
- The tables stay. Users created through Google keep their accounts and can use password reset.

## Owner follow-ups (not done by PLAN-015)

- **ADR DEC-031:** record the move to django-allauth. It replaces DEC-030 decisions 1, 6 and 7, and covers the new
  A08 and A09 contract shapes and the Django session.
- **ARCH-001 erratum:** update contract 2.4 and rows A08, A09 and A10, including A10's new path
  `/api/accounts/google/login/callback`, plus web 12.6.
- **OPS-001 and `docs/deployment/DEPLOY-001-vercel-railway-supabase.md`:**
  - add the three backend variables and `NEXT_PUBLIC_GOOGLE_AUTH=true`;
  - add the one-time `check_rls --apply`;
  - add the staging rewrite checks above.
