import { cn } from '@/lib/cn'
import { formatRatingDelta } from '@/lib/format/rating'

interface RatingChangeProps {
  /** Net rating movement. Null or undefined (unrated, byes only, hidden rating) renders nothing. */
  delta: number | null | undefined
  className?: string
}

/**
 * Small signed rating movement to sit beside a player's name. The arrow and the sign carry the direction, colour only
 * reinforces it; assistive technology hears "Rating up 12". Server Component.
 */
export function RatingChange({ delta, className }: RatingChangeProps) {
  if (delta === null || delta === undefined) return null
  const spec =
    delta > 0
      ? { arrow: '▲', words: `Rating up ${delta}`, tone: 'bg-success/10 text-success-ink' }
      : delta < 0
        ? { arrow: '▼', words: `Rating down ${Math.abs(delta)}`, tone: 'bg-danger/10 text-danger-ink' }
        : { arrow: null, words: 'Rating unchanged', tone: 'bg-ink/5 text-ink-soft' }
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-public px-1 py-1 font-mono text-xs leading-none whitespace-nowrap tabular-nums',
        spec.tone,
        className,
      )}
    >
      <span className="sr-only">{spec.words}</span>
      {spec.arrow === null ? null : <span aria-hidden="true">{spec.arrow}</span>}
      <span aria-hidden="true">{formatRatingDelta(delta)}</span>
    </span>
  )
}
