import type { Job } from '../../shared/types'
import { MAX_DELAY_MINUTES } from '../../shared/types'
import type { CronSpec } from './cron'
import { matches, nextAfter, smallestGap } from './cron'

/**
 * Random delay without stored state: each scheduled minute hashes to its own
 * delay, so a tick can look back and ask which runs land on it. Nothing to
 * clean up, and the next run can be shown exactly.
 */

type Delayed = Pick<Job, 'id' | 'max_delay_minutes' | 'updated_at'>

const MINUTE_MS = 60_000

/** Clamped, because the lookback is CPU and a hand-edited row skips validation. */
const maxDelay = (job: Delayed) => Math.min(Math.max(Math.trunc(job.max_delay_minutes) || 0, 0), MAX_DELAY_MINUTES)

/**
 * The longest delay a schedule allows: always shorter than its smallest gap, so
 * every run fires before the next is due and none merge or swap places.
 */
export function maxDelayFor(spec: CronSpec): number {
  return smallestGap(spec, MAX_DELAY_MINUTES + 1) - 1
}

/**
 * FNV-1a with murmur's finalizer. Not cryptographic, and need not be. The
 * finalizer matters: slots differ by a few digits, and the modulo would
 * otherwise turn that into a visible pattern.
 */
export function delayMinutes(jobId: string, slot: number, max: number): number {
  const key = `${jobId}:${slot / MINUTE_MS}`
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i += 1) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193)
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return ((h ^ (h >>> 16)) >>> 0) % (max + 1)
}

/**
 * Whether the job fires on this minute. Validation keeps runs from overlapping;
 * in a hand-edited row where they do, two landing together fire once.
 * Slots from before the last edit are ignored, so changing or pausing a job
 * cancels a run still waiting out its delay.
 */
export function firesAt(job: Delayed, spec: CronSpec, minute: number): boolean {
  const max = maxDelay(job)
  if (max === 0) return matches(spec, new Date(minute))

  for (let delay = 0; delay <= max; delay += 1) {
    const slot = minute - delay * MINUTE_MS
    if (slot <= job.updated_at) return false
    if (matches(spec, new Date(slot)) && delayMinutes(job.id, slot, max) === delay) return true
  }
  return false
}

/** First fire strictly after `fromMs`, delay included; null if there is none. */
export function nextFire(job: Delayed, spec: CronSpec, fromMs: number): number | null {
  const max = maxDelay(job)
  if (max === 0) return nextAfter(spec, fromMs)

  // Slots already past can still be waiting, and in a hand-edited row a later
  // slot can fire first, so go on until no remaining slot could beat the best.
  let best: number | null = null
  let slot = nextAfter(spec, Math.max(fromMs - (max + 1) * MINUTE_MS, job.updated_at))
  while (slot !== null && (best === null || slot < best)) {
    const fire: number = slot + delayMinutes(job.id, slot, max) * MINUTE_MS
    if (fire > fromMs && (best === null || fire < best)) best = fire
    // Only as far as `best`: a yearly job would search a year to learn nothing.
    slot = best === null ? nextAfter(spec, slot) : nextAfter(spec, slot, best)
  }
  return best
}
