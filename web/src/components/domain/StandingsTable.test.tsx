import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { StandingsTable, type StandingsTableRow } from '@/components/domain/StandingsTable'

const row = (overrides: Partial<StandingsTableRow> = {}): StandingsTableRow => ({
  place: 1,
  name: 'Asha Rao',
  publicId: null,
  rating: 1720,
  ratingDelta: 38,
  score: 2.5,
  rounds: 3,
  buchholz: 4,
  isYou: false,
  ...overrides,
})
const html = (...rows: StandingsTableRow[]) => renderToStaticMarkup(<StandingsTable caption="Standings" rows={rows} />)

describe('StandingsTable', () => {
  it('shows a signed rating change in words and figures', () => {
    const out = html(row(), row({ ratingDelta: -8 }), row({ ratingDelta: 0 }))
    expect(out).toContain('Rating up 38')
    expect(out).toContain('+38')
    expect(out).toContain('Rating down 8')
    expect(out).toContain('−8')
    expect(out).toContain('Rating unchanged')
  })

  it('shows no change and no note when there is none', () => {
    const out = html(row({ ratingDelta: null }))
    expect(out).not.toContain('Rating up')
    expect(out).not.toContain('rating change')
  })

  it('leaves out columns that have no values', () => {
    const out = html(row({ rating: null, ratingDelta: null, buchholz: null }))
    expect(out).not.toContain('Buchholz')
    expect(out.match(/scope="col"/g)).toHaveLength(3)
  })

  it('marks only the own row, also when the place is shared', () => {
    const out = html(row(), row({ name: 'Dev Menon', isYou: true }))
    expect(out.match(/\(you\)/g)).toHaveLength(1)
  })
})
