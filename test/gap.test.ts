import { describe, expect, it } from 'vitest'
import { matches, parseCron, smallestGap } from '../worker/lib/cron'
import { maxDelayFor } from '../worker/lib/delay'
import { DAY, MINUTE } from './helpers'

describe('maxDelayFor', () => {
  it.each([
    ['* * * * *', 0],
    ['*/2 * * * *', 1],
    ['*/5 * * * *', 4],
    ['*/10 * * * *', 9],
    ['*/11 * * * *', 4], // 55 -> 0
    ['*/15 * * * *', 10],
    ['0 * * * *', 10],
    ['0 3 * * *', 10],
    ['0 0 1 * *', 10],
    // The step is not the gap: 56 -> 0.
    ['*/7 * * * *', 3],
    // Lists, in any order.
    ['0,2 * * * *', 1],
    ['30,0,28 * * * *', 1],
    // Ranges.
    ['0-10 * * * *', 0],
    ['0-30/10 * * * *', 9],
    ['5-59/10 * * * *', 9],
    ['*/15 9-17 * * 1-5', 10],
    // The hour wrap only counts when the next hour also runs.
    ['0,58 9-17 * * *', 1],
    ['0,58 9 * * *', 10],
    ['0,58 9,11 * * *', 10],
    ['0,58 */2 * * *', 10],
    ['0,58 22,23 * * *', 1],
    // The midnight wrap only counts when the next day also runs.
    ['0,58 0,23 * * *', 1],
    ['0,58 0,23 1 * *', 10],
    ['0,58 0,23 1,2 * *', 1],
    ['0,58 0,23 * * mon', 10],
    ['0,58 0,23 * * 1-5', 1],
    ['0,58 0,23 * * sat,sun', 1],
    ['0,58 0,23 * * 6,7', 1],
    ['0,58 0,23 */2 * *', 1], // the 31st, then the 1st
    ['0,58 0,23 1,31 * *', 1],
    ['0,58 0,23 1,31 feb *', 10],
    ['0,58 0,23 1,31 jan,dec *', 1], // across the year end
    ['0,58 0,23 28,29 feb *', 1], // leap years only
    ['0,58 0,23 1,28 feb,mar *', 1], // the other years only
    ['0,58 0,23 15 * mon', 1], // either day field matches
  ])('%s allows %i', (cron, allowed) => {
    expect(maxDelayFor(parseCron(cron))).toBe(allowed)
  })

  it('agrees with walking every minute of a year', () => {
    // Seeded, so a failure is reproducible.
    let seed = 42
    const random = (below: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return Math.floor((seed / 2 ** 32) * below)
    }
    const list = (min: number, max: number, count: number) =>
      Array.from({ length: count }, () => min + random(max - min + 1)).join(',')
    const minuteField = () => [`*/${1 + random(30)}`, list(0, 59, 1 + random(4)), `${random(20)}-59/${1 + random(20)}`][random(3)]
    const hourField = () => ['*', '0,23', `*/${1 + random(6)}`, list(0, 23, 1 + random(3))][random(4)]
    // To 28 and in every month, so one year holds every pairing with a weekday.
    const domField = () => ['*', list(1, 28, 1 + random(3))][random(2)]
    const dowField = () => ['*', list(0, 7, 1 + random(2))][random(2)]

    // Built once: making half a million dates per schedule was most of the time.
    const start = Date.UTC(2027, 0, 1)
    const year = Array.from({ length: (366 * DAY) / MINUTE }, (_, i) => new Date(start + i * MINUTE))
    for (let round = 0; round < 40; round += 1) {
      const cron = `${minuteField()} ${hourField()} ${domField()} * ${dowField()}`
      const spec = parseCron(cron)
      let walked = 11
      let last = -Infinity
      for (let i = 0; i < year.length; i += 1) {
        if (!matches(spec, year[i])) continue
        walked = Math.min(walked, i - last)
        last = i
      }
      expect(smallestGap(spec, 11), cron).toBe(walked)
    }
  }, 60_000)
})
