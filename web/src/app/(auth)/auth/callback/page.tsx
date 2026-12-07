import type { Metadata } from 'next'
import { AuthLayout } from '@/components/layout/AuthLayout'
import { OAuthCallback } from '@/features/auth/OAuthCallback'
import { routeMetadata } from '@/lib/routes/metadata'

// Screen 15 (PLAN-015 TASK-011). Where allauth sends the browser back from Google. noindex and dynamic rendering come
// from the (auth) layout. The query is read and removed by the client island; nothing from it is passed as a prop.
// `Referrer-Policy: no-referrer` for this path is set in lib/security/headers.ts, and repeated in the document here.
export const metadata: Metadata = { ...routeMetadata('auth-callback'), referrer: 'no-referrer' }

export default function Page() {
  return (
    <AuthLayout>
      <OAuthCallback />
    </AuthLayout>
  )
}
