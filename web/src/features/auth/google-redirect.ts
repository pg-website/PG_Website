'use client'

import type { OauthStart } from '@/lib/api/types/auth'

/**
 * Leaves for Google (PLAN-015 TASK-010). A08 answered the fields of a form that allauth's provider redirect expects; the
 * browser POSTs it as a top-level navigation (same origin through the `/api/*` rewrite), allauth stores the OAuth state
 * in its session cookie and answers 302 to Google. `start` already passed `oauthStartSchema`, so the target and every
 * field are exactly the ones we expect (F-16). Values go in through `.value`, never as markup.
 */
export function submitGoogleRedirect(start: OauthStart): void {
  const form = document.createElement('form')
  form.method = 'post'
  form.action = start.action
  form.hidden = true
  for (const [name, value] of Object.entries(start.fields)) {
    const input = document.createElement('input')
    input.type = 'hidden'
    input.name = name
    input.value = value
    form.append(input)
  }
  document.body.append(form)
  form.submit()
}
