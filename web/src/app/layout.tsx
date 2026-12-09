import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import { envPublic } from '@/lib/env/env.public'
import { fontVariables } from '@/lib/fonts/fonts'
import './globals.css'

export const metadata: Metadata = {
  metadataBase: new URL(envPublic.SITE_URL),
  title: { default: "Pawn's Gambit", template: "%s | Pawn's Gambit" },
  // Safe default: non-public groups stay out of the index. (public) overrides this in its own layout (TASK-013).
  robots: { index: false, follow: false },
  // Same value as the site-wide Referrer-Policy header (lib/security/headers.ts), repeated as a meta tag on purpose.
  // /auth/callback and /reset-password override it with no-referrer, and a document keeps its policy across
  // client-side navigation. Without this tag, a later form POST from the same document (the Google button on /login)
  // is sent with `Origin: null`, which Django's CSRF check rejects. Next swaps this tag in on navigation, and the
  // browser then applies it.
  referrer: 'strict-origin-when-cross-origin',
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
}

// Root layout reads no cookies/headers/searchParams so (public) stays prerenderable.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={fontVariables} data-scroll-behavior="smooth">
      <body>{children}</body>
    </html>
  )
}
