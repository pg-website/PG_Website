import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { computeStandings, StandingsSection } from '@/features/event-control/pairings/StandingsSection'
import type { AdminRoundsDto, BoardPlayer } from '@/lib/api/types/admin/control-rounds'

const player = (n: number, name: string, ratingDelta?: number | null): BoardPlayer => ({
  registrationId: `00000000-0000-4000-8000-00000000000${n}`,
  name,
  rating: 1500,
  firstTimer: false,
  ...(ratingDelta === undefined ? {} : { ratingDelta }),
})
const no = { allowed: false, reason: 'Locked.' } as const

const data: AdminRoundsDto = {
  serverNow: '2026-12-13T10:00:00Z',
  rounds: [
    {
      id: '00000000-0000-4000-8000-0000000000a1',
      roundNo: 1,
      state: 'completed',
      method: 'swiss',
      pairings: [
        {
          kind: 'game',
          pairingId: '00000000-0000-4000-8000-0000000000b1',
          board: 1,
          white: player(1, 'Alice', 24),
          black: player(2, 'Bob', -24),
          result: { state: 'final', outcome: 'white', decidedBy: 'players', adminReason: null },
          rematch: false,
          capabilities: { canEnterResult: no, canResolveDispute: no },
        },
        { kind: 'bye', pairingId: '00000000-0000-4000-8000-0000000000b2', board: 2, player: player(3, 'Carol') },
      ],
      unresolvedResults: 0,
      pairingVersion: 1,
      candidates: [],
      capabilities: { canEdit: no, canPublish: no, canStart: no, canFinalise: no },
      version: 1,
      updatedAt: '2026-12-13T09:00:00Z',
      publishedAt: '2026-12-13T08:00:00Z',
      finalisedAt: '2026-12-13T09:00:00Z',
      ratingProcessing: { status: 'complete', processedAt: '2026-12-13T09:00:00Z' },
    },
  ],
}

describe('Control Room standings', () => {
  it('carries the event rating change, and null for a player without one', () => {
    const changes = Object.fromEntries(computeStandings(data).map((row) => [row.name, row.ratingDelta]))
    expect(changes).toEqual({ Alice: 24, Bob: -24, Carol: null })
  })

  it('shows the change beside the name', () => {
    const html = renderToStaticMarkup(<StandingsSection data={data} />)
    expect(html).toContain('Rating up 24')
    expect(html).toContain('Rating down 24')
  })
})
