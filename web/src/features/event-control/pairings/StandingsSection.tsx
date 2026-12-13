import { StandingsTable, type StandingsTableRow } from '@/components/domain/StandingsTable'
import { Eyebrow } from '@/components/ui/Eyebrow'
import { Heading } from '@/components/ui/Heading'
import { Surface } from '@/components/ui/Surface'
import { EmptyState } from '@/components/ui/feedback/EmptyState'
import type { AdminRoundsDto, BoardPlayer } from '@/lib/api/types/admin/control-rounds'
import {
  compareStanding,
  computeTieBreaks,
  scoresOf,
  type FinalGame,
  type TieBreaks,
} from '@/features/event-control/pairings/tiebreaks'

/** Compute standings from final pairings in all rounds. Only final results count. Order: points, then tie-breaks. */
export function computeStandings(data: AdminRoundsDto): StandingsTableRow[] {
  const played: Map<string, number> = new Map()
  const names: Map<string, string> = new Map()
  const ratings: Map<string, Pick<StandingsTableRow, 'rating' | 'ratingDelta'>> = new Map()
  const finals: FinalGame[] = []

  const seen = ({ registrationId: id, name, rating, ratingDelta }: BoardPlayer) => {
    names.set(id, name)
    ratings.set(id, { rating, ratingDelta: ratingDelta ?? null })
    played.set(id, played.get(id) ?? 0)
  }

  for (const round of data.rounds) {
    if (round.state === 'void') continue
    for (const pairing of round.pairings) {
      if (pairing.kind === 'bye') {
        const uid = pairing.player.registrationId
        seen(pairing.player)
        played.set(uid, (played.get(uid) ?? 0) + 1)
        finals.push({ white: uid, black: null, outcome: null })
        continue
      }
      const { white, black, result } = pairing
      seen(white)
      seen(black)
      if (result.state !== 'final') continue
      played.set(white.registrationId, (played.get(white.registrationId) ?? 0) + 1)
      played.set(black.registrationId, (played.get(black.registrationId) ?? 0) + 1)
      finals.push({ white: white.registrationId, black: black.registrationId, outcome: result.outcome })
    }
  }

  if (played.size === 0) return []

  const points = scoresOf(finals, played.keys())
  const breaks = computeTieBreaks(finals, points)
  const tbOf = (id: string): TieBreaks =>
    breaks.get(id) ?? { buchholz: 0, buchholzCut1: 0, buchholzCut2: 0, sonnebornBerger: 0 }

  const sorted = [...played.keys()].sort(
    (a, b) =>
      compareStanding({ score: points.get(a) ?? 0, tb: tbOf(a) }, { score: points.get(b) ?? 0, tb: tbOf(b) }) ||
      (names.get(a) ?? '').localeCompare(names.get(b) ?? ''),
  )

  const rows: StandingsTableRow[] = []
  let last: string | null = null
  let lastPlace = 0
  sorted.forEach((uid, index) => {
    const score = points.get(uid) ?? 0
    const tb = tbOf(uid)
    const signature = `${String(score)}|${String(tb.buchholz)}|${String(tb.buchholzCut1)}|${String(tb.buchholzCut2)}|${String(tb.sonnebornBerger)}`
    const place = signature === last ? lastPlace : index + 1
    last = signature
    lastPlace = place
    rows.push({
      place,
      name: names.get(uid) ?? uid,
      publicId: null,
      rating: ratings.get(uid)?.rating ?? null,
      ratingDelta: ratings.get(uid)?.ratingDelta ?? null,
      score,
      rounds: played.get(uid) ?? 0,
      buchholz: tb.buchholz,
      isYou: false,
    })
  })
  return rows
}

interface Props {
  data: AdminRoundsDto
}

/**
 * Live standings computed from finalised results in the admin rounds payload.
 * Updates as results are entered — no separate fetch needed.
 */
export function StandingsSection({ data }: Props) {
  const standings = computeStandings(data)

  const completedRounds = data.rounds.filter((r) => r.state === 'completed').length
  const anyFinal = standings.some((r) => r.rounds > 0)

  const heading =
    completedRounds > 0 ? `After ${completedRounds} ${completedRounds === 1 ? 'round' : 'rounds'}` : 'In progress'

  return (
    <section aria-labelledby="admin-standings-title" className="min-w-0">
      <Eyebrow>Standings</Eyebrow>
      <Heading level={2} size="card" id="admin-standings-title" className="mt-1 mb-4">
        {heading}
      </Heading>
      {anyFinal ? (
        <Surface tone="admin">
          <StandingsTable caption="Current standings" rows={standings} />
        </Surface>
      ) : (
        <EmptyState title="No final results yet" framed={false}>
          Standings appear once the first result is finalised.
        </EmptyState>
      )}
    </section>
  )
}
