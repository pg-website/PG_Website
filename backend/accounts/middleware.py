"""Gate and rate limits in front of django-allauth's URLs (PLAN-015 TASK-004).

allauth is mounted under `/api/_allauth/` (headless) and `/api/accounts/` (provider views), but the Google sign-in
flow needs only two of its endpoints. This middleware answers the envelope NOT_FOUND for every other allauth path and
method, and for all of them while Google sign-in is off (env flag or admin setting). It runs before any view and before
CSRF checks (those happen in `process_view`), so a closed path never reveals itself through a 403 or 405.

Exactly allowed (method and path):
  POST /api/_allauth/browser/v1/auth/provider/redirect   allauth headless RedirectToProviderView (form POST, CSRF checked)
  GET  /api/accounts/google/login/callback              allauth Google OAuth2 callback (A10)

Nothing here logs request data.
"""
from django.conf import settings
from django.core.handlers.exception import response_for_exception
from django.http import HttpResponseRedirect

from content import runtime_settings
from core import ratelimit
from core.clientip import client_ip
from core.errors import RateLimited
from core.views import _envelope_response, not_found

ALLAUTH_PREFIXES = ('/api/_allauth/', '/api/accounts/')
REDIRECT_PATH = '/api/_allauth/browser/v1/auth/provider/redirect'
CALLBACK_PATH = '/api/accounts/google/login/callback'


class GoogleAuthGateMiddleware:
    """Place after `allauth.account.middleware.AccountMiddleware`."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        path = request.path_info
        if not path.startswith(ALLAUTH_PREFIXES):
            return self.get_response(request)
        try:
            response = self._handle(request, path)
        except Exception as exc:  # e.g. the database is down during the gate read: still send the headers below
            response = response_for_exception(request, exc)
        return self._harden(response)

    def _handle(self, request, path):
        method = request.method
        is_redirect = method == 'POST' and path == REDIRECT_PATH
        is_callback = method == 'GET' and path == CALLBACK_PATH
        if not (is_redirect or is_callback):
            return not_found(request)
        if not runtime_settings.google_sign_in_enabled():
            return not_found(request)

        if is_redirect:
            try:
                ratelimit.check_and_hit('oauth-start-ip', client_ip(request), ratelimit.OAUTH_START_PER_IP)
            except RateLimited as exc:
                return _envelope_response(request, exc)
        else:
            try:
                ratelimit.check_and_hit('oauth-callback-ip', client_ip(request), ratelimit.OAUTH_CALLBACK_PER_IP)
            except RateLimited:
                # A browser navigation must never land on JSON.
                return HttpResponseRedirect(settings.FRONTEND_URL + '/auth/callback?error=oauth_failed')
        return self.get_response(request)

    @staticmethod
    def _harden(response):
        response['Cache-Control'] = 'no-store'
        response['Referrer-Policy'] = 'no-referrer'
        return response
