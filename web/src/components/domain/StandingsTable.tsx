import Link from 'next/link'
import { RatingChange } from '@/components/domain/RatingChange'
import { Avatar } from '@/components/ui/Avatar'
import type { StandingRow } from '@/lib/api/types/standings'
import { cn } from '@/lib/cn'
import { NO_VALUE } from '@/lib/format/placeholder'
import { playerProfileHref } from '@/lib/routes/routes'

/** One line of any standings table, whatever the source (public archive, Event Room, Control Room). */
export interface StandingsTableRow {
  place: number
  name: string
  /** Public profile id; null renders the name unlinked. */
  publicId: string | null
  rating: number | null
  /** Net rating change over this event; null when there is none to show. */
  ratingDelta: number | null
  score: number
  rounds: number
  /** First tie-break; null when the source does not have it (older archives). */
  buchholz: number | null
  isYou: boolean
}

export function toStandingsTableRow(row: StandingRow): StandingsTableRow {
  return {
    place: row.place,
    name: row.identity.displayName,
    publicId: row.identity.publicId,
    rating: row.rating?.value ?? null,
    ratingDelta: row.ratingDelta ?? null,
    score: row.score,
    rounds: row.rounds,
    buchholz: row.buchholz ?? null,
    isYou: row.isYou ?? false,
  }
}

interface StandingsTableProps {
  /** Names the table for assistive technology. */
  caption: string
  rows: readonly StandingsTableRow[]
  /** Header of the rating column ("PG Rapid"). */
  ratingLabel?: string
  className?: string
}

const MEDAL_CLASS: Readonly<Record<number, string>> = {
  1: 'bg-copper-dark text-warm-white',
  2: 'bg-stone text-ink',
  3: 'bg-copper-pale text-copper-ink',
}

const HEAD_CLASS = 'border-b border-ink/30 px-1 py-3 type-eyebrow font-normal text-muted sm:px-4'
const CELL_CLASS = 'px-1 py-3 sm:px-4'
const WIDE_ONLY = 'hidden text-right sm:table-cell'

const num = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1))

/**
 * Standings as one real table at every width: place, player with the event's rating change beside the name, and score.
 * Rating and Buchholz are columns from 720px and a line under the name below it (exactly one is displayed). A column
 * without any value is left out. Places 1 to 3 carry a filled marker once points are on the board. Server Component.
 */
export function StandingsTable({ caption, rows, ratingLabel = 'Rating', className }: StandingsTableProps) {
  const hasRating = rows.some((row) => row.rating !== null)
  const hasBuchholz = rows.some((row) => row.buchholz !== null)
  const hasChange = rows.some((row) => row.ratingDelta !== null)
  const notes = [
    hasChange ? 'The figure beside a name is the rating change from this event.' : null,
    hasBuchholz ? 'Players level on points are ordered by Buchholz, the sum of their opponents’ scores.' : null,
  ].filter((note) => note !== null)

  return (
    <div className={cn('min-w-0', className)}>
      <table className="w-full border-collapse">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col" className={cn(HEAD_CLASS, 'w-10 text-center sm:w-16')}>
              <span aria-hidden="true">#</span>
              <span className="sr-only">Place</span>
            </th>
            <th scope="col" className={cn(HEAD_CLASS, 'text-left')}>
              Player
            </th>
            {hasRating ? (
              <th scope="col" className={cn(HEAD_CLASS, WIDE_ONLY)}>
                {ratingLabel}
              </th>
            ) : null}
            {hasBuchholz ? (
              <th scope="col" className={cn(HEAD_CLASS, WIDE_ONLY)}>
                Buchholz
              </th>
            ) : null}
            <th scope="col" className={cn(HEAD_CLASS, 'text-right')}>
              Score
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const medal = row.score > 0 ? MEDAL_CLASS[row.place] : undefined
            const details = [
              row.rating === null ? null : String(row.rating),
              row.buchholz === null ? null : `Buchholz ${num(row.buchholz)}`,
            ].filter((part) => part !== null)
            return (
              // Rows have no id, and two hidden players can share a name and a place, so the position is the key.
              <tr key={index} className={cn('border-b border-line', row.isYou && 'bg-copper/10')}>
                <td className={cn(CELL_CLASS, 'text-center', row.isYou && 'shadow-step-active')}>
                  <span className={cn('inline-grid size-8 place-items-center rounded-public font-mono text-sm', medal)}>
                    {row.place}
                  </span>
                </td>
                <th scope="row" className={cn(CELL_CLASS, 'text-left font-normal')}>
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar name={row.name} size="sm" decorative className="max-xs:hidden" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-strong wrap-anywhere">
                          {row.publicId === null ? (
                            row.name
                          ) : (
                            <Link
                              href={playerProfileHref(row.publicId)}
                              className="tap underline-offset-4 hover:underline"
                            >
                              {row.name}
                            </Link>
                          )}
                          {row.isYou ? ' (you)' : null}
                        </span>
                        <RatingChange delta={row.ratingDelta} />
                      </div>
                      {details.length === 0 ? null : (
                        <p className="mt-1 text-sm text-muted sm:hidden">{details.join(' · ')}</p>
                      )}
                    </div>
                  </div>
                </th>
                {hasRating ? (
                  <td className={cn(CELL_CLASS, WIDE_ONLY, 'font-mono text-sm')}>{row.rating ?? NO_VALUE}</td>
                ) : null}
                {hasBuchholz ? (
                  <td className={cn(CELL_CLASS, WIDE_ONLY, 'font-mono text-sm text-muted')}>
                    {row.buchholz === null ? NO_VALUE : num(row.buchholz)}
                  </td>
                ) : null}
                <td className={cn(CELL_CLASS, 'text-right whitespace-nowrap')}>
                  <span className="font-display text-2xl leading-none">{num(row.score)}</span>
                  <span className="text-sm text-muted">
                    <span className="sr-only"> out of </span>
                    <span aria-hidden="true"> /</span>
                    {row.rounds}
                  </span>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {notes.length === 0 ? null : <p className="mt-4 max-w-2xl text-sm text-muted">{notes.join(' ')}</p>}
    </div>
  )
}
