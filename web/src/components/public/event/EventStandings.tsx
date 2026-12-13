import { StandingsTable, toStandingsTableRow } from '@/components/domain/StandingsTable'
import { Eyebrow } from '@/components/ui/Eyebrow'
import { Heading } from '@/components/ui/Heading'
import { EmptyState } from '@/components/ui/feedback/EmptyState'
import type { RatingPool } from '@/lib/api/types/identity'
import type { StandingRow } from '@/lib/api/types/standings'

interface EventStandingsProps {
  id: string
  standings: readonly StandingRow[]
  roundsPlayed: number
  /** Pool the event was rated in; names the rating column ("PG Rapid"). Null for unrated events. */
  pool: RatingPool | null
}

const TITLE_ID = 'event-standings-title'
const POOL_LABEL = { blitz: 'Blitz', rapid: 'Rapid', classical: 'Classical' } as const

/**
 * Final standings (reference screen 04) through the shared StandingsTable: the event's rating change sits beside each
 * name. Public identity only. Empty standings show a calm empty state. Server Component.
 */
export function EventStandings({ id, standings, roundsPlayed, pool }: EventStandingsProps) {
  const heading = roundsPlayed > 0 ? `The room after ${roundsPlayed} ${roundsPlayed === 1 ? 'round' : 'rounds'}.` : 'Final standings'

  return (
    <section id={id} aria-labelledby={TITLE_ID} className="min-w-0">
      <Eyebrow>Final standings</Eyebrow>
      <Heading level={2} size="section" id={TITLE_ID} className="mt-3 mb-6 max-w-2xl">
        {heading}
      </Heading>
      {standings.length === 0 ? (
        <EmptyState title="No standings for this game" framed={false} className="p-6">
          This was a social evening without a results table, or the hosts have not published it.
        </EmptyState>
      ) : (
        <StandingsTable
          caption="Final standings"
          rows={standings.map((row) => ({
            ...toStandingsTableRow(row),
            rounds: row.rounds > 0 ? row.rounds : roundsPlayed,
          }))}
          ratingLabel={pool === null ? undefined : `PG ${POOL_LABEL[pool]}`}
          className="max-w-5xl"
        />
      )}
    </section>
  )
}
