import { StandingsTable, toStandingsTableRow } from '@/components/domain/StandingsTable'
import { Eyebrow } from '@/components/ui/Eyebrow'
import { Heading } from '@/components/ui/Heading'
import { Surface } from '@/components/ui/Surface'
import { Text } from '@/components/ui/Text'
import type { StandingRow } from '@/lib/api/types/standings'

/** Standings below the essentials (mobile: after the board). The caller's own row is marked by the server (`isYou`). */
export function StandingsList({ rows }: { rows: readonly StandingRow[] }) {
  return (
    <Surface as="section" aria-labelledby="standings-heading">
      <Eyebrow>STANDINGS</Eyebrow>
      <Heading level={2} size="panel" id="standings-heading" className="mt-1">
        Where everyone stands
      </Heading>
      {rows.length === 0 ? (
        <Text className="mt-3">Standings appear after the first round is scored.</Text>
      ) : (
        <StandingsTable caption="Standings" rows={rows.map(toStandingsTableRow)} className="mt-4" />
      )}
    </Surface>
  )
}
