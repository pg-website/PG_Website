"""Our account rules as django-allauth hooks, and the fixed Google redirect URI (PLAN-015 TASK-006).

allauth (65.x, headless only) runs the Google OAuth flow; these hooks decide who may sign in or sign up:

- the login must come from the headless provider-redirect form with `process=login` (no `connect`);
- Google must report `email_verified` as the boolean `true`, a non-empty `sub` and a valid email of at most 254 chars;
- an existing Google account (a `SocialAccount` with that `sub`) signs in unless the user is suspended, also while
  sign-up is closed;
- a new Google account whose email already belongs to a user is refused with `email_in_use`; nothing is linked
  (OQ-12 / OQ-13 stop gap);
- a new Google account while sign-up is closed is refused with `signup_closed`;
- a new user gets an unusable password, the model's default role and status, and `onboarding_done=False`;
- `SocialAccount.extra_data` keeps only `{'sub': uid}`; no email, name or picture is stored there.

A refusal is an `ImmediateHttpResponse` redirect to the relative `/auth/callback?error=<slug>`. allauth's OAuth2
callback view returns that response as is (allauth/socialaccount/providers/oauth2/views.py:111-116), and
`render_authentication_error` returns the one raised from `on_authentication_error` (socialaccount/helpers.py:35-54),
before allauth's own headless error redirect runs. Slugs: access_denied, oauth_failed, email_in_use, signup_closed,
suspended.

Logs go to `pg.auth` as key=value lines: never the email, name, state, code or token.
"""
import logging
from urllib.parse import urlencode

from allauth.core.exceptions import ImmediateHttpResponse
from allauth.socialaccount.adapter import DefaultSocialAccountAdapter
from allauth.socialaccount.models import SocialAccount
from allauth.socialaccount.providers.base.constants import AuthError, AuthProcess
from allauth.socialaccount.providers.google.provider import GoogleProvider
from allauth.socialaccount.providers.google.views import GoogleOAuth2Adapter
from allauth.socialaccount.providers.oauth2.views import OAuth2CallbackView
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from django.db import IntegrityError, transaction
from django.http import HttpResponseRedirect

from content import runtime_settings

from .models import User

logger = logging.getLogger('pg.auth')

ACCESS_DENIED = 'access_denied'
OAUTH_FAILED = 'oauth_failed'
EMAIL_IN_USE = 'email_in_use'
SIGNUP_CLOSED = 'signup_closed'
SUSPENDED = 'suspended'

EMAIL_MAX_LENGTH = 254
NAME_MAX_LENGTH = 80


def callback_redirect(slug: str) -> HttpResponseRedirect:
    """The browser lands on the web callback page with one of our fixed slugs, never a raw value.

    Relative on purpose: the browser resolves it against the host it is on (behind the Vercel rewrite), so the user
    stays on the same origin even when FRONTEND_URL names another host (apex vs www). An absolute URL on another
    origin is blocked by the page's CSP `form-action 'self'` after the form POST, which left the button spinning."""
    return HttpResponseRedirect(f"/auth/callback?{urlencode({'error': slug})}")


def _refuse(request, slug: str):
    """Ends the flow with our redirect. The Django session is flushed so nothing from this attempt outlives it."""
    logger.info('google_refused slug=%s', slug)
    session = getattr(request, 'session', None)
    if session is not None:
        session.flush()
    raise ImmediateHttpResponse(callback_redirect(slug))


def _normalise_email(value) -> str:
    return value.strip().lower() if isinstance(value, str) else ''


def _clean_name(value) -> str:
    if not isinstance(value, str):
        return ''
    printable = ''.join(ch for ch in value if ch.isprintable())
    return ' '.join(printable.split())[:NAME_MAX_LENGTH].strip()


class SocialAccountAdapter(DefaultSocialAccountAdapter):
    """settings.SOCIALACCOUNT_ADAPTER."""

    def pre_social_login(self, request, sociallogin):
        # Runs after allauth's `sociallogin.lookup()` (socialaccount/internal/flows/login.py:35-39). With email
        # authentication off, `lookup` only finds a user through an existing SocialAccount (models.py:334-369).
        account = sociallogin.account
        data = account.extra_data if isinstance(account.extra_data, dict) else {}
        uid = account.uid if isinstance(account.uid, str) else ''
        email = _normalise_email(data.get('email'))
        # Data minimisation first: for an existing account allauth has just written the whole ID token payload back
        # to extra_data (models.py:351-359). Keep only the sub, in memory and in the row.
        account.extra_data = {'sub': uid}
        if account.pk is not None:
            SocialAccount.objects.filter(pk=account.pk).update(extra_data={'sub': uid})

        if sociallogin.state.get('process') != AuthProcess.LOGIN:  # the form also accepts `connect`; we never link
            _refuse(request, OAUTH_FAILED)
        if data.get('email_verified') is not True:  # strict: the JSON boolean true, not "true"
            _refuse(request, OAUTH_FAILED)
        if not uid.strip() or not email or len(email) > EMAIL_MAX_LENGTH:
            _refuse(request, OAUTH_FAILED)
        try:
            validate_email(email)
        except ValidationError:
            _refuse(request, OAUTH_FAILED)
        # allauth's sign-up decides on its own cleaned copy (google/provider.py:90-98, flows/signup.py:55-91); if
        # it lost the address, it would park the login as a pending signup instead of creating the user.
        addresses = [a for a in sociallogin.email_addresses if isinstance(a.email, str) and a.email.lower() == email]
        if not addresses or len(addresses) != len(sociallogin.email_addresses):
            _refuse(request, OAUTH_FAILED)
        for address in addresses:
            address.email = email  # the EmailAddress row allauth stores matches users.email (lowercase)

        if sociallogin.is_existing:
            if account.pk is None:  # a user found some other way (email authentication); never link it
                _refuse(request, EMAIL_IN_USE)
            if sociallogin.user.status == 'suspended':
                _refuse(request, SUSPENDED)
            logger.info('google_sign_in user=%s', sociallogin.user.pk)
            return
        if User.objects.filter(email=email).exists():
            _refuse(request, EMAIL_IN_USE)
        sociallogin.user.email = email  # the address checked above is the one a new user is created with

    def is_open_for_signup(self, request, sociallogin):
        # Only reached for a new Google account (flows/signup.py:109-111). Raising keeps the slug ours.
        if not runtime_settings.signup_open():
            _refuse(request, SIGNUP_CLOSED)
        return True

    def is_auto_signup_allowed(self, request, sociallogin):
        # False here, or an email conflict found by allauth, would park the login as a "pending provider signup"
        # (flows/signup.py:44-52, 115-116), which has no endpoint under HEADLESS_ONLY. Re-check the conflict here,
        # right before allauth's own check, so that path is never taken.
        # extra_data is already cut to the sub here; pre_social_login put the checked email on the unsaved user.
        email = _normalise_email(sociallogin.user.email)
        if not email or not sociallogin.email_addresses:
            _refuse(request, OAUTH_FAILED)
        if User.objects.filter(email=email).exists():
            _refuse(request, EMAIL_IN_USE)
        return True

    def can_authenticate_by_email(self, login, email):
        return False  # never sign a Google identity into an account it does not own (no linking)

    def populate_user(self, request, sociallogin, data):
        # `data` holds allauth's common fields (email, first_name, last_name); the full name is in the ID token.
        user = sociallogin.user
        extra = sociallogin.account.extra_data if isinstance(sociallogin.account.extra_data, dict) else {}
        email = _normalise_email(data.get('email') or extra.get('email'))
        name = _clean_name(extra.get('name'))
        if not name:
            parts = (data.get('first_name'), data.get('last_name'))
            name = _clean_name(' '.join(p for p in parts if isinstance(p, str)))
        if not name:
            name = _clean_name(email.partition('@')[0])
        user.email = email
        user.name = name or 'Player'
        return user  # the role is never read from the provider

    def save_user(self, request, sociallogin, form=None):
        user = sociallogin.user
        user.set_unusable_password()
        user.role = User._meta.get_field('role').get_default()
        user.status = User._meta.get_field('status').get_default()
        user.onboarding_done = False
        account = sociallogin.account
        account.extra_data = {'sub': account.uid}
        try:
            with transaction.atomic():
                # Saves the user (User.save assigns public_slug), the SocialAccount and allauth's EmailAddress row.
                super().save_user(request, sociallogin, form)
        except IntegrityError:
            # A parallel first sign-in for the same sub or email won the unique constraint; exactly one user exists.
            _refuse(request, OAUTH_FAILED)
        logger.info('google_sign_up user=%s', user.pk)
        return user

    def on_authentication_error(self, request, provider, error=None, exception=None, extra_context=None):
        # Cancel at Google arrives as AuthError.CANCELLED (oauth2/views.py:134-140); state mismatch, token and profile
        # errors as AuthError.UNKNOWN. Log the allauth code and exception class only, never the message.
        logger.info('google_auth_error error=%s exc=%s', error if isinstance(error, str) else '-',
                    type(exception).__name__ if exception is not None else '-')
        _refuse(request, ACCESS_DENIED if error == AuthError.CANCELLED else OAUTH_FAILED)


# ---- Fixed redirect URI (PLAN-015 TASK-008 "callback URL host") ----
class FixedRedirectGoogleOAuth2Adapter(GoogleOAuth2Adapter):
    """allauth builds redirect_uri from the request host (oauth2/views.py:60-63). Behind the Vercel rewrite that can
    be the backend host, which Google rejects. Always send the URI registered with Google instead; no header is
    trusted."""

    def get_callback_url(self, request, app):
        return settings.GOOGLE_OAUTH_REDIRECT_URI


class FixedRedirectGoogleProvider(GoogleProvider):
    """Installed through SOCIALACCOUNT_PROVIDERS['google']['provider_class']
    (socialaccount/providers/__init__.py:47-54). Used by the provider-redirect POST (oauth2/provider.py:104-131) to
    build the authorize URL."""

    oauth2_adapter_class = FixedRedirectGoogleOAuth2Adapter
    # Keep allauth's Google URL module (urls.py:24 imports `<package>.urls`); without this it would be `accounts`.
    package = 'allauth.socialaccount.providers.google'


# The token exchange must send the same redirect_uri. allauth's own callback view is bound to the stock adapter
# (google/views.py:122), so this view must be routed at `api/accounts/google/login/callback` ahead of
# `include('allauth.urls')` in pgchess/urls.py.
google_oauth_callback = OAuth2CallbackView.adapter_view(FixedRedirectGoogleOAuth2Adapter)
