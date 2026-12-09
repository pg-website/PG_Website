# Google OAuth Integration Plan for PG Chess Website

**Date:** 2026-12-01  
**Status:** Draft  
**Owner:** Development Team  
**Effort:** 34-42 hours (~1 week)

---

## Executive Summary

The PG Chess platform already has OAuth **stubs** in place but they return `404 NOT_FOUND "not enabled"`. This plan provides a complete implementation of Google OAuth 2.0 (Authorization Code flow) for user authentication, maintaining compatibility with the existing email/password system.

---

## Current State Analysis

### ✅ Already Exists (Stubs)
- **Backend routes**: `GET /api/auth/oauth/google/start`, `POST /api/auth/oauth/exchange`, `GET /api/auth/oauth/google/callback`
- **Frontend component**: `GoogleSignInButton.tsx` (dynamically imported)
- **Environment flags**: `NEXT_PUBLIC_GOOGLE_AUTH` (frontend), `GOOGLE_AUTH_ENABLED` (backend)
- **Admin setting**: `auth.googleSignInEnabled` (in settings schema)
- **API contracts**: Methods `startGoogleSignIn()` and `exchangeOAuthCode()` defined
- **Gate function**: `_oauth_gate()` in `backend/accounts/views.py:234`

### ❌ Not Implemented
- Google OAuth flow logic (authorization, token exchange, user creation/linking)
- Google token validation
- Database fields for OAuth identities
- Error handling for OAuth-specific scenarios
- Configuration and environment setup

---

## Implementation Plan

### **Phase 1: Backend Foundation** (Day 1-2)

#### **Task 1.1: Database Schema for OAuth Identities**
**File**: `backend/accounts/migrations/00XX_add_oauth_identities.py`

**Changes needed**:
```python
# New model: OAuthIdentity
class OAuthIdentity(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4)
    user = models.ForeignKey(User, on_delete=models.CASCADE, related_name='oauth_identities')
    provider = models.CharField(max_length=20)  # 'google'
    provider_user_id = models.CharField(max_length=255)  # Google sub claim
    email = models.EmailField()  # Email from provider
    created_at = models.DateTimeField(auto_now_add=True)
    last_used_at = models.DateTimeField(auto_now_add=True)
    
    class Meta:
        unique_together = [('provider', 'provider_user_id')]
        indexes = [
            models.Index(fields=['user', 'provider']),
        ]
```

**Add to User model**:
```python
# backend/accounts/models.py - Add field
oauth_linked = models.BooleanField(default=False)  # For quick filtering
```

**Effort**: Medium (2-3 hours)

---

#### **Task 1.2: Google OAuth Client Module**
**File**: `backend/accounts/google_oauth.py` (new)

**Implementation**:
```python
import requests
import secrets
from django.conf import settings

class GoogleOAuthClient:
    """
    Google OAuth 2.0 client using Authorization Code flow.
    No external library - uses requests only (already in requirements.txt).
    """
    
    AUTHORIZATION_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
    TOKEN_URL = 'https://oauth2.googleapis.com/token'
    USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo'
    
    def __init__(self):
        self.client_id = settings.GOOGLE_OAUTH_CLIENT_ID
        self.client_secret = settings.GOOGLE_OAUTH_CLIENT_SECRET
        self.redirect_uri = settings.GOOGLE_OAUTH_REDIRECT_URI
    
    def generate_auth_url(self, state: str) -> str:
        """Generate Google authorization URL with state parameter."""
        params = {
            'client_id': self.client_id,
            'redirect_uri': self.redirect_uri,
            'response_type': 'code',
            'scope': 'openid email profile',
            'state': state,
            'access_type': 'online',
            'prompt': 'select_account',
        }
        query = '&'.join(f'{k}={requests.utils.quote(str(v))}' for k, v in params.items())
        return f'{self.AUTHORIZATION_URL}?{query}'
    
    def exchange_code(self, code: str) -> dict:
        """Exchange authorization code for access token."""
        data = {
            'code': code,
            'client_id': self.client_id,
            'client_secret': self.client_secret,
            'redirect_uri': self.redirect_uri,
            'grant_type': 'authorization_code',
        }
        response = requests.post(self.TOKEN_URL, data=data, timeout=10)
        response.raise_for_status()
        return response.json()
    
    def get_user_info(self, access_token: str) -> dict:
        """Fetch user profile from Google."""
        headers = {'Authorization': f'Bearer {access_token}'}
        response = requests.get(self.USERINFO_URL, headers=headers, timeout=10)
        response.raise_for_status()
        return response.json()
```

**Configuration needed** (`backend/pgchess/settings.py`):
```python
# Google OAuth
GOOGLE_AUTH_ENABLED = env.bool('GOOGLE_AUTH_ENABLED', default=False)
GOOGLE_OAUTH_CLIENT_ID = env.str('GOOGLE_OAUTH_CLIENT_ID', default='')
GOOGLE_OAUTH_CLIENT_SECRET = env.str('GOOGLE_OAUTH_CLIENT_SECRET', default='')
GOOGLE_OAUTH_REDIRECT_URI = env.str('GOOGLE_OAUTH_REDIRECT_URI', 
                                     default='http://localhost:8000/api/auth/oauth/google/callback')
OAUTH_STATE_TTL = 300  # 5 minutes
```

**Add to `.env.example`**:
```bash
GOOGLE_AUTH_ENABLED=false
GOOGLE_OAUTH_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=your-client-secret
GOOGLE_OAUTH_REDIRECT_URI=http://localhost:8000/api/auth/oauth/google/callback
```

**Effort**: Large (4-5 hours)

---

#### **Task 1.3: OAuth Service Layer**
**File**: `backend/accounts/oauth_service.py` (new)

**Implementation**:
```python
import secrets
import logging
from django.core.cache import cache
from django.db import transaction
from django.utils import timezone
from .models import User, OAuthIdentity
from .google_oauth import GoogleOAuthClient

logger = logging.getLogger('pg.oauth')

class OAuthService:
    def __init__(self):
        self.google_client = GoogleOAuthClient()
    
    def generate_state_token(self) -> str:
        """Generate and cache a state token for CSRF protection."""
        state = secrets.token_urlsafe(32)
        cache_key = f'oauth_state:{state}'
        cache.set(cache_key, True, timeout=300)  # 5 minutes
        return state
    
    def verify_state_token(self, state: str) -> bool:
        """Verify and consume state token (single use)."""
        cache_key = f'oauth_state:{state}'
        exists = cache.get(cache_key)
        if exists:
            cache.delete(cache_key)  # Single use
            return True
        return False
    
    @transaction.atomic
    def handle_google_callback(self, code: str, state: str) -> User:
        """
        Process Google OAuth callback:
        1. Verify state token
        2. Exchange code for access token
        3. Fetch user info
        4. Find or create user account
        5. Link OAuth identity
        
        Returns the authenticated User.
        Raises ValueError for invalid flows.
        """
        if not self.verify_state_token(state):
            raise ValueError('Invalid or expired state token')
        
        # Exchange code for tokens
        token_data = self.google_client.exchange_code(code)
        access_token = token_data.get('access_token')
        if not access_token:
            raise ValueError('No access token received')
        
        # Get user info
        user_info = self.google_client.get_user_info(access_token)
        google_id = user_info.get('sub')
        email = user_info.get('email')
        name = user_info.get('name', '')
        email_verified = user_info.get('email_verified', False)
        
        if not google_id or not email:
            raise ValueError('Missing required user info from Google')
        
        if not email_verified:
            raise ValueError('Email not verified with Google')
        
        # Check if OAuth identity already exists
        try:
            oauth_identity = OAuthIdentity.objects.select_related('user').get(
                provider='google',
                provider_user_id=google_id
            )
            user = oauth_identity.user
            oauth_identity.last_used_at = timezone.now()
            oauth_identity.save(update_fields=['last_used_at'])
            logger.info(f'OAuth sign-in: existing user {user.id}')
            return user
            
        except OAuthIdentity.DoesNotExist:
            # Check if user with this email already exists
            try:
                user = User.objects.get(email__iexact=email)
                # Link existing account to Google
                OAuthIdentity.objects.create(
                    user=user,
                    provider='google',
                    provider_user_id=google_id,
                    email=email
                )
                user.oauth_linked = True
                user.save(update_fields=['oauth_linked'])
                logger.info(f'OAuth link: existing user {user.id}')
                return user
                
            except User.DoesNotExist:
                # Create new user account
                user = User.objects.create(
                    email=email,
                    name=name or email.split('@')[0],
                    role='player',
                    status='active',
                    oauth_linked=True,
                )
                OAuthIdentity.objects.create(
                    user=user,
                    provider='google',
                    provider_user_id=google_id,
                    email=email
                )
                logger.info(f'OAuth sign-up: new user {user.id}')
                return user
```

**Effort**: Large (5-6 hours)

---

#### **Task 1.4: Update OAuth Views**
**File**: `backend/accounts/views.py`

**Replace stub implementations** (after line 234):
```python
from django.conf import settings
from django.shortcuts import redirect
from .oauth_service import OAuthService
from core.errors import ServiceUnavailable

def _oauth_gate() -> None:
    """Raise exception if Google OAuth is not enabled."""
    if not settings.GOOGLE_AUTH_ENABLED:
        raise NotFound(detail='OAuth provider not enabled')
    if not runtime_settings.google_auth_enabled():
        raise ServiceUnavailable(detail='Google sign-in is currently disabled')

class OAuthGoogleStartView(PublicView):
    """A08: GET /api/auth/oauth/google/start - Initiate Google OAuth flow."""
    
    def get(self, request):
        _oauth_gate()
        oauth_service = OAuthService()
        state = oauth_service.generate_state_token()
        auth_url = oauth_service.google_client.generate_auth_url(state)
        
        # Validate URL is HTTPS and points to accounts.google.com
        from urllib.parse import urlparse
        parsed = urlparse(auth_url)
        if parsed.scheme != 'https' or parsed.netloc != 'accounts.google.com':
            raise ValidationFailed(detail='Invalid OAuth URL generated')
        
        return ok({'url': auth_url})

class OAuthExchangeView(PublicView):
    """A09: POST /api/auth/oauth/exchange - Exchange OAuth code for session."""
    
    def post(self, request):
        _oauth_gate()
        data = require_object(request.data)
        c = Collector(data)
        c.reject_unknown({'code', 'state'})
        code = c.text('code', min_len=1, max_len=512)
        state = c.text('state', min_len=1, max_len=128)
        c.done()
        
        ip = client_ip(request)
        ratelimit.check_and_hit('oauth-exchange-ip', ip, (10, 600))
        
        try:
            oauth_service = OAuthService()
            user = oauth_service.handle_google_callback(code, state)
            
            if user.status != 'active':
                raise ValidationFailed(detail='Account is suspended')
            
            session = services.issue_session(user, request)
            
            from audit.write import write as audit_write
            audit_write(request, action='auth.oauth_signin', object_type='user', 
                       object_id=str(user.id), after={'provider': 'google'})
            
            return _token_response(session, status=200)
        except ValueError as e:
            logger.warning(f'OAuth exchange failed: {e}')
            raise ValidationFailed(detail=str(e))

class OAuthGoogleCallbackView(PublicView):
    """GET /api/auth/oauth/google/callback - Backend callback from Google."""
    
    def get(self, request):
        _oauth_gate()
        code = request.GET.get('code')
        state = request.GET.get('state')
        error = request.GET.get('error')
        
        from urllib.parse import urlencode
        frontend_callback = f"{settings.SITE_URL}/auth/callback"
        
        if error:
            params = urlencode({'error': error})
            return redirect(f'{frontend_callback}?{params}')
        
        if not code or not state:
            params = urlencode({'error': 'missing_params'})
            return redirect(f'{frontend_callback}?{params}')
        
        params = urlencode({'code': code, 'state': state})
        return redirect(f'{frontend_callback}?{params}')
```

**Update URL routing** (`backend/accounts/urls.py`):
```python
path('oauth/google/start', views.OAuthGoogleStartView.as_view()),
path('oauth/exchange', views.OAuthExchangeView.as_view()),
path('oauth/google/callback', views.OAuthGoogleCallbackView.as_view()),
```

**Effort**: Large (4-5 hours)

---

#### **Task 1.5: Runtime Settings Integration**
**File**: `backend/content/runtime_settings.py`

**Add function**:
```python
def google_auth_enabled() -> bool:
    """Check if Google OAuth is enabled (server config + admin setting)."""
    from django.conf import settings
    if not settings.GOOGLE_AUTH_ENABLED:
        return False
    
    admin_settings = _admin_settings()
    return admin_settings.get('auth', {}).get('googleSignInEnabled', False)
```

**Update admin settings** (`backend/adminapi/settings_service.py`):
```python
'auth': {
    'signupOpen': (bool, lambda v: v),
    'googleSignInEnabled': (bool, lambda v: v),  # ADD THIS
    'adminSessionHours': (int, lambda v: max(1, min(12, v))),
},
```

**Effort**: Small (1 hour)

---

### **Phase 2: Frontend Integration** (Day 2-3)

#### **Task 2.1: Frontend Callback Route**
**File**: `web/src/app/auth/callback/page.tsx` (new)

**Implementation**:
```typescript
'use client'

import { useEffect, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useAuthActions } from '@/features/auth/useAuth'
import { retrieveReturnTo } from '@/features/auth/return-to'
import { safeReturnTo } from '@/components/ui/feedback/safeReturnTo'

/**
 * OAuth callback handler for Google sign-in.
 * Receives code and state from backend callback redirect,
 * exchanges them for session tokens, then redirects to returnTo or home.
 */
export default function OAuthCallbackPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { exchangeOAuthAndSignIn } = useAuthActions()
  const attempted = useRef(false)

  useEffect(() => {
    if (attempted.current) return
    attempted.current = true

    const code = searchParams.get('code')
    const state = searchParams.get('state')
    const error = searchParams.get('error')

    if (error) {
      router.push(`/login?error=oauth_${error}`)
      return
    }

    if (!code || !state) {
      router.push('/login?error=oauth_failed')
      return
    }

    exchangeOAuthAndSignIn({ code, state })
      .then(() => {
        const returnTo = safeReturnTo(retrieveReturnTo())
        router.push(returnTo || '/')
      })
      .catch(() => {
        router.push('/login?error=oauth_failed')
      })
  }, [searchParams, router, exchangeOAuthAndSignIn])

  return (
    <div className="flex min-h-screen items-center justify-center">
      <div className="text-center">
        <h1 className="text-xl font-semibold">Completing sign-in...</h1>
        <p className="mt-2 text-neutral-600">Please wait</p>
      </div>
    </div>
  )
}
```

**Effort**: Medium (2 hours)

---

#### **Task 2.2: Update Auth Hook**
**File**: `web/src/features/auth/useAuth.ts`

**Add method to auth actions**:
```typescript
// Add to useAuthActions hook
const exchangeOAuthAndSignIn = async (input: OauthExchangeInput) => {
  const tokens = await api.player.auth.exchangeOAuthCode(input)
  controller.signIn(tokens)
}

return {
  // ... existing methods
  exchangeOAuthAndSignIn,
}
```

**Effort**: Small (30 minutes)

---

#### **Task 2.3: Environment Variables**
**File**: `web/.env.example`

**Add**:
```bash
# Google OAuth (optional)
NEXT_PUBLIC_GOOGLE_AUTH=false
```

**Update** `web/src/lib/env/public-schema.ts`:
```typescript
export const publicSchema = z.object({
  // ... existing fields
  NEXT_PUBLIC_GOOGLE_AUTH: z.enum(['true', 'false']).transform(v => v === 'true').default('false'),
})
```

**Effort**: Small (30 minutes)

---

### **Phase 3: Error Handling & Edge Cases** (Day 3)

#### **Task 3.1: Custom Error Codes**

## Configuration Checklist

### Google Cloud Console Setup
1. Create project at https://console.cloud.google.com
2. Enable Google+ API (or Google Identity API)
3. Configure OAuth consent screen:
   - User type: External
   - App name: Pawn's Gambit
   - Authorized domains: `pgchess.in`, `localhost` (dev)
   - Scopes: `openid`, `email`, `profile`
4. Create OAuth 2.0 credentials:
   - Application type: Web application
   - Authorized redirect URIs:
     - Production: `https://api.pgchess.in/api/auth/oauth/google/callback`
     - Staging: `https://api-staging.pgchess.in/api/auth/oauth/google/callback`
     - Local: `http://localhost:8000/api/auth/oauth/google/callback`
5. Copy Client ID and Client Secret

### Environment Configuration

**Backend** (`.env`):
```bash
GOOGLE_AUTH_ENABLED=true
GOOGLE_OAUTH_CLIENT_ID=123456789-abcdefg.apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=GOCSPX-your-secret-here
GOOGLE_OAUTH_REDIRECT_URI=http://localhost:8000/api/auth/oauth/google/callback
SITE_URL=http://localhost:3000
```

**Frontend** (`.env.local`):
```bash
NEXT_PUBLIC_GOOGLE_AUTH=true
NEXT_PUBLIC_API_BASE_URL=/api
NEXT_PUBLIC_SITE_URL=http://localhost:3000
```

**Admin Settings**:
```python
from content.models import AdminSettings
settings = AdminSettings.get_instance()
settings.auth['googleSignInEnabled'] = True
settings.save()
```

---

## Security Considerations

### ✅ Implemented Safeguards
1. **State token CSRF protection**: Generated, cached, single-use
2. **Backend token validation**: Exchange happens server-side only
3. **Rate limiting**: OAuth exchange limited by IP (10 per 10 minutes)
4. **Email verification**: Only verified Google emails accepted
5. **Secure redirects**: Frontend callback URL validated
6. **Audit logging**: OAuth sign-ins logged
7. **Session security**: Uses existing token system (httpOnly cookies in production)
8. **No client secret exposure**: All OAuth flows server-side

### ⚠️ Additional Recommendations
1. Use Redis for state token cache in production
2. Monitor OAuth failure rates and sign-in metrics
3. Set up Google Cloud Console alerts
4. Rotate OAuth secrets periodically
5. Add CAPTCHA if abuse detected

---

## Rollout Strategy

### Development
1. Enable feature flags
2. Configure Google OAuth with localhost redirect
3. Test full flow manually
4. Run automated tests

### Staging
1. Create staging OAuth credentials
2. Enable flags in staging environment
3. QA testing
4. Load testing (rate limits)

### Production
1. Create production OAuth credentials
2. Deploy backend + frontend together
3. Enable `GOOGLE_AUTH_ENABLED` server flag
4. Admin enables `auth.googleSignInEnabled` setting
5. Monitor error rates and sign-in metrics
6. Gradual rollout (can disable if issues arise)

---

## Effort Estimation

| Phase | Tasks | Estimated Time |

## Dependencies

### Backend Requirements
- No new Python packages required (uses existing `requests` library)
- Optional: `PyJWT` for ID token verification (can be added later)

### Frontend Requirements
- No new npm packages required
- Uses existing Next.js dynamic imports and React patterns

### Infrastructure
- Google Cloud Console project with OAuth 2.0 credentials
- Redis or Django cache backend for state tokens
- SSL certificates for production OAuth callback URLs
- Domain configuration for authorized redirect URIs

---

## Risks & Mitigations

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| Google API downtime | High | Low | Graceful error handling, fallback to email/password |
| State token cache issues | Medium | Low | Use Redis in production, monitoring |
| Duplicate account creation | Medium | Low | Email matching logic, transaction atomicity |
| OAuth abuse/spam accounts | Medium | Medium | Rate limiting, email verification, CAPTCHA if needed |
| Configuration errors | Low | Medium | Comprehensive documentation, startup validation |
| Session hijacking | High | Low | Existing token security, HTTPS only, secure cookies |

---

## Future Enhancements (Out of Scope)

1. **Multiple OAuth providers** (GitHub, Microsoft, Apple)
2. **Account unlinking** (`DELETE /api/me/oauth/{provider}`)
3. **Admin dashboard metrics** (OAuth usage, provider breakdown)
4. **Passwordless OAuth-only accounts** (prompt to set password for account recovery)
5. **OAuth token refresh** (for future Google API integrations)
6. **Social profile sync** (auto-update name/photo from Google)
7. **OAuth account merging** (link multiple OAuth providers to one account)

---

## Approval & Sign-off

- [ ] Architecture reviewed and approved
- [ ] Security review completed
- [ ] Timeline and effort approved
- [ ] Google Cloud Console access arranged
- [ ] Production credentials obtained
- [ ] Deployment plan reviewed
- [ ] Rollback plan documented

---

## References

- **Google OAuth 2.0 Documentation**: https://developers.google.com/identity/protocols/oauth2
- **Backend Contract**: `docs/architecture/ARCH-001-backend-contract.md`
- **Frontend Architecture**: `docs/architecture/ARCH-001-web-frontend.md`
- **Existing Auth Flow**: `backend/accounts/views.py`, `web/src/features/auth/`
- **Security Review**: `docs/reviews/SEC-001-arch-001-web-frontend.md`

---

## Notes

This plan provides a complete, production-ready Google OAuth integration that:
- Maintains the security and architectural patterns already established in the PG Chess codebase
- Works seamlessly with the existing email/password authentication system
- Provides a solid foundation for future OAuth provider additions
- Follows Django REST Framework and Next.js best practices
- Includes comprehensive error handling and edge case coverage
- Can be safely toggled on/off without code changes

The implementation leverages existing stubs and infrastructure, minimizing risk and maximizing code reuse.

|-------|-------|----------------|
| Phase 1: Backend Foundation | 1.1 - 1.5 | 16-18 hours |
| Phase 2: Frontend Integration | 2.1 - 2.3 | 5-6 hours |
| Phase 3: Error Handling | 3.1 - 3.2 | 1-2 hours |
| Phase 4: Testing & Docs | 4.1 - 4.3 | 12-16 hours |
| **Total** | | **34-42 hours** (~1 week) |

---

## Success Criteria

- ✅ Users can sign in with Google from login/signup pages
- ✅ New Google users get accounts created automatically
- ✅ Existing email users can link Google accounts seamlessly
- ✅ OAuth sessions work identically to email/password sessions
- ✅ Feature can be toggled via admin setting
- ✅ All error cases handled gracefully
- ✅ Zero Google client secrets in frontend code
- ✅ 100% test coverage for OAuth flows
- ✅ Documentation complete and accurate

---


**Backend** (`backend/core/errors.py`):
```python
class OAuthProviderError(ApiError):
    status_code = 502
    error_code = 'OAUTH_PROVIDER_ERROR'
    default_detail = 'OAuth provider is unavailable'

class OAuthStateMismatch(ApiError):
    status_code = 400
    error_code = 'OAUTH_STATE_MISMATCH'
    default_detail = 'Invalid OAuth state token'
```

**Frontend** (`web/src/lib/api/types/error-codes.ts`):
```typescript
export const ERROR_CODES = [
  // ... existing codes
  'OAUTH_PROVIDER_ERROR',
  'OAUTH_STATE_MISMATCH',
] as const
```

**Effort**: Small (1 hour)

---

#### **Task 3.2: Edge Cases**

**Scenarios handled**:

1. ✅ Email already exists → Link OAuth identity to existing user
2. ✅ User denies Google permission → Redirect to login with error
3. ✅ State token expired/invalid → Return validation error
4. ✅ Google API down → Catch exceptions, return OAUTH_PROVIDER_ERROR
5. ✅ Account suspended → Check user.status after authentication
6. ✅ Multiple OAuth providers → OAuthIdentity.provider supports multiple
7. ⚠️ Account unlinking → Future enhancement (not in MVP)

**Effort**: Included in implementation tasks

---

### **Phase 4: Testing & Documentation** (Day 4)

#### **Task 4.1: Backend Tests**
**File**: `backend/accounts/tests/test_oauth.py` (new)

**Test coverage**:
- OAuth start generates valid Google URL with state
- OAuth disabled returns NOT_FOUND
- Exchange creates new user on first sign-in
- Exchange links existing email to OAuth
- Exchange signs in returning OAuth user
- Invalid state token is rejected
- Exchange is rate-limited by IP
- Backend callback redirects to frontend

**Effort**: Large (6-8 hours)

---

#### **Task 4.2: Frontend Tests**
**File**: `web/src/features/auth/GoogleSignInButton.test.tsx`

**Test coverage**:
- Button renders when flag is enabled
- Clicking calls API and navigates
- Error states display correctly
- Return-to intent is preserved

**Effort**: Medium (3-4 hours)

---

Task 4.3: Documentation
Files to create/update:

docs/guides/GOOGLE-OAUTH-SETUP.md (new)

Google Cloud Console setup
OAuth consent screen configuration
Credentials creation
Callback URL configuration
Environment variables
backend/README.md (update)

Add OAuth section to Auth documentation
Document new endpoints and flows
web/src/lib/api/README.md (update)

Document OAuth methods
Effort: Medium (3-4 hours)

Configuration Checklist
Google Cloud Console Setup
Create project at https://console.cloud.google.com
Enable Google+ API
Configure OAuth consent screen:
User type: External
App name: Pawn's Gambit
Authorized domains: pgchess.in, localhost (dev)
Scopes: openid, email, profile
Create OAuth 2.0 credentials:
Application type: Web application
Authorized redirect URIs:
Production: https://api.pgchess.in/api/auth/oauth/google/callback
Staging: https://api-staging.pgchess.in/api/auth/oauth/google/callback
Local: http://localhost:8000/api/auth/oauth/google/callback
Copy Client ID and Client Secret
Environment Configuration
Backend (.env):


GOOGLE_AUTH_ENABLED=true
GOOGLE_OAUTH_CLIENT_ID=123456789-abcdefg.apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=GOCSPX-your-secret-here
GOOGLE_OAUTH_REDIRECT_URI=http://localhost:8000/api/auth/oauth/google/callback
SITE_URL=http://localhost:3000
Frontend (.env.local):


NEXT_PUBLIC_GOOGLE_AUTH=true
NEXT_PUBLIC_API_BASE_URL=/api
NEXT_PUBLIC_SITE_URL=http://localhost:3000
Admin Settings (via Django shell or admin panel):


from content.models import AdminSettings
settings = AdminSettings.get_instance()
settings.auth['googleSignInEnabled'] = True
settings.save()
Security Considerations
✅ Implemented Safeguards
State token CSRF protection: Generated, cached, single-use
Backend token validation: Exchange happens server-side only
Rate limiting: OAuth exchange limited by IP
Email verification: Only verified Google emails accepted
Secure redirects: Frontend callback URL validated
Audit logging: OAuth sign-ins logged
Session security: Uses existing token system (httpOnly cookies in production)
No client secret exposure: All OAuth flows server-side
⚠️ Additional Recommendations
Use Redis for state token cache in production (instead of default cache)
Monitor OAuth failure rates
Set up Google Cloud Console alerts
Rotate OAuth secrets periodically
Add CAPTCHA if abuse detected
Rollout Strategy
Development
Enable feature flags
Configure Google OAuth with localhost redirect
Test full flow manually
Run automated tests
Staging
Create staging OAuth credentials
Enable flags in staging environment
QA testing
Load testing (rate limits)
Production
Create production OAuth credentials
Deploy backend + frontend together
Enable GOOGLE_AUTH_ENABLED server flag
Admin enables auth.googleSignInEnabled setting
Monitor error rates and sign-in metrics
Gradual rollout (can disable admin setting if issues arise)
Effort Estimation
Phase	Tasks	Estimated Time
Phase 1: Backend Foundation	1.1 - 1.5	16-18 hours
Phase 2: Frontend Integration	2.1 - 2.3	5-6 hours
Phase 3: Error Handling	3.1 - 3.2	1-2 hours
Phase 4: Testing & Docs	4.1 - 4.3	12-16 hours
Total		34-42 hours (~1 week)
Success Criteria
✅ Users can sign in with Google from login/signup pages
✅ New Google users get accounts created automatically
✅ Existing email users can link Google accounts
✅ OAuth sessions work identically to email/password sessions
✅ Feature can be disabled via admin setting
✅ All error cases handled gracefully
✅ Zero Google client secrets in frontend code
✅ 100% test coverage for OAuth flows
✅ Documentation complete
Future Enhancements (Out of Scope)
Multiple OAuth providers (GitHub, Microsoft, Apple)
Account unlinking (DELETE /api/me/oauth/{provider})
Admin view of OAuth usage (dashboard metrics)
Passwordless OAuth-only accounts (prompt to set password)
OAuth token refresh (for future API integrations)