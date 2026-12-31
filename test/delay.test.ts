import { describe, expect, it } from 'vitest'
import { matches, parseCron } from '../worker/lib/cron'
import { delayMinutes, firesAt, maxDelayFor, nextFire } from '../worker/lib/delay'
import { withHealth } from '../worker/lib/health'
import { DAY, HOUR, MINUTE, job } from './helpers'

const START = Date.UTC(2027, 0, 4)
const ID = job().id

/** Every minute the tick would fire on, over a span. */
function fires(each: ReturnType<typeof job>, from: number, span: number): number[] {
  const spec = parseCron(each.cron)
  const out: number[] = []
  for (let at = from; at < from + span; at += MINUTE) if (firesAt(each, spec, at)) out.push(at)
  return out
}

describe('delayMinutes', () => {
  it('gives one run the same delay every time', () => {
    expect(delayMinutes(ID, START, 10)).toBe(delayMinutes(ID, START, 10))
  })

  it.each([1, 4, 10])('spreads evenly over 0 to %i, with no pattern between runs', (max) => {
    const runs = 50_000
    const counts = new Array<number>(max + 1).fill(0)
    let repeats = 0
    let previous = -1
    for (let i = 0; i < runs; i += 1) {
      const delay = delayMinutes(ID, START + i * 5 * MINUTE, max)
      counts[delay] += 1
      if (delay === previous) repeats += 1
      previous = delay
    }
    const share = 1 / (max + 1)
    for (const count of counts) expect(count / runs).toBeCloseTo(share, 1.7)
    expect(repeats / runs).toBeCloseTo(share, 1.7)
  })

  it('differs between jobs on the same schedule', () => {
    const slots = Array.from({ length: 50 }, (_, i) => START + i * 5 * MINUTE)
    expect(slots.map((slot) => delayMinutes('a', slot, 4))).not.toEqual(slots.map((slot) => delayMinutes('b', slot, 4)))
  })
})

describe('firesAt', () => {
  it('follows the schedule exactly when the delay is off', () => {
    const each = job({ cron: '*/7 * * * *', updated_at: START + HOUR })
    const spec = parseCron(each.cron)
    for (let at = START; at < START + DAY; at += MINUTE) {
      expect(firesAt(each, spec, at)).toBe(matches(spec, new Date(at)))
    }
  })

  it.each(['*/2 * * * *', '*/5 * * * *', '*/7 * * * *', '0,58 9-17 * * *', '*/15 * * * *', '5-59/10 * * * *'])(
    'at its longest allowed delay, %s sends every run once, in order, before the next is due',
    (cron) => {
      const spec = parseCron(cron)
      const max = maxDelayFor(spec)
      expect(max).toBeGreaterThan(0)
      const slots: number[] = []
      for (let at = START; at < START + 3 * DAY; at += MINUTE) if (matches(spec, new Date(at))) slots.push(at)

      const fired = fires(job({ cron, max_delay_minutes: max, updated_at: START - 1 }), START, 3 * DAY + HOUR).slice(0, slots.length)
      expect(fired).toHaveLength(slots.length)
      fired.forEach((at, i) => {
        expect(at).toBe(slots[i] + delayMinutes(ID, slots[i], max) * MINUTE)
        if (i + 1 < slots.length) expect(at).toBeLessThan(slots[i + 1])
      })
    },
  )

  it('cancels a waiting run when the job is edited', () => {
    const spec = parseCron('0 10 * * *')
    let slot = START + 10 * HOUR
    while (delayMinutes(ID, slot, 10) < 3) slot += DAY
    const due = slot + delayMinutes(ID, slot, 10) * MINUTE
    const each = (updated_at: number) => job({ cron: '0 10 * * *', max_delay_minutes: 10, updated_at })

    expect(firesAt(each(slot - 1), spec, due)).toBe(true)
    expect(firesAt(each(slot + 1), spec, due)).toBe(false)
  })

  it('clamps a hand-edited delay, and treats nonsense as off', () => {
    const at = (max: number) => fires(job({ cron: '0 * * * *', max_delay_minutes: max }), START, DAY)
    expect(at(500)).toEqual(at(10))
    expect(at(-5)).toEqual(at(0))
    expect(at(Number.NaN)).toEqual(at(0))
  })
})

describe('nextFire', () => {
  it.each([
    ['*/5 * * * *', 0],
    ['*/5 * * * *', 4],
    ['*/15 * * * *', 10],
    ['55 23 * * *', 10],
    // Too long to be saved, but a hand-edited row must still be consistent.
    ['*/5 * * * *', 10],
  ])('names the minute the tick will really fire on: %s, up to %i', (cron, max) => {
    const each = job({ cron, max_delay_minutes: max, updated_at: START - 1 })
    const spec = parseCron(cron)
    const all = fires(each, START, 3 * DAY)
    for (let from = START; from < START + DAY; from += MINUTE + 17_000) {
      expect(nextFire(each, spec, from)).toBe(all.find((at) => at > from))
    }
  })

  it('skips a run that an edit cancelled', () => {
    const cron = '0 10 * * *'
    const spec = parseCron(cron)
    let slot = START + 10 * HOUR
    while (delayMinutes(ID, slot, 10) < 3) slot += DAY
    const next = slot + DAY + delayMinutes(ID, slot + DAY, 10) * MINUTE
    expect(nextFire(job({ cron, max_delay_minutes: 10, updated_at: slot + 1 }), spec, slot + 1)).toBe(next)
  })

  it('is null for a schedule that never fires', () => {
    expect(nextFire(job({ max_delay_minutes: 10 }), parseCron('0 0 30 feb *'), START)).toBeNull()
  })
})

describe('the overdue flag', () => {
  const each = job({ cron: '0 * * * *', max_delay_minutes: 10, updated_at: START - 1 })
  const due = nextFire(each, parseCron(each.cron), START - 1) as number

  it('waits for the delayed minute, not the scheduled one', () => {
    expect(withHealth(each, null, due + MINUTE).stale).toBe(false)
  })

  it('is raised once the delayed run is really late', () => {
    expect(withHealth(each, null, due + 4 * MINUTE).stale).toBe(true)
    expect(withHealth({ ...each, last_fired_at: due }, null, due + 4 * MINUTE).stale).toBe(false)
  })
})
