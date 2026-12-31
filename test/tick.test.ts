import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withHealth } from '../worker/lib/health'
import { createJob, getJob, listEnabledJobs, pruneRuns } from '../worker/lib/db'
import { tick } from '../worker/lib/tick'
import { DAY, HOUR, MINUTE, input, testDb } from './helpers'

const START = Date.UTC(2027, 0, 4)
let sent: string[] = []

beforeEach(() => {
  sent = []
  vi.stubGlobal('fetch', async (url: string) => {
    sent.push(url)
    return new Response('ok')
  })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('tick', () => {
  it('sends each delayed run once, on the minute the dashboard promised', async () => {
    const { sql, env } = testDb()
    for (const [name, cron, max_delay_minutes] of [
      ['off', '*/5 * * * *', 0],
      ['five', '*/5 * * * *', 4],
      ['quarter', '*/15 * * * *', 10],
    ] as const) {
      await createJob(env.DB, input({ name, cron, max_delay_minutes, url: `https://${name}.test/` }))
    }
    sql.exec(`UPDATE jobs SET updated_at = ${START - 1}`)

    const counts: Record<string, number> = { off: 0, five: 0, quarter: 0 }
    for (let at = START; at < START + DAY; at += MINUTE) {
      const before = (await listEnabledJobs(env.DB)).map((job) => withHealth(job, null, at - 1))
      sent = []
      await tick(at + 1_500, env)
      for (const job of before) {
        const fired = sent.filter((url) => url === job.url).length
        expect(job.stale).toBe(false)
        expect(fired).toBe(job.next_run === at ? 1 : 0)
        counts[job.name] += fired
      }
    }
    expect(counts.off).toBe(288)
    // The day's last run may still be waiting at midnight.
    expect(counts.five).toBeGreaterThanOrEqual(287)
    expect(counts.quarter).toBeGreaterThanOrEqual(95)
  }, 60_000)

  it('makes no database calls for a waiting run', async () => {
    const { sql, env, takeCalls } = testDb()
    const { id } = await createJob(env.DB, input({ cron: '0 * * * *', max_delay_minutes: 10 }))
    sql.exec(`UPDATE jobs SET updated_at = ${START - 1}`)
    const due = withHealth((await getJob(env.DB, id))!, null, START - 1).next_run as number
    takeCalls()

    for (let at = START + MINUTE; at < START + 11 * MINUTE; at += MINUTE) {
      await tick(at, env)
      // One read, plus one batch on the minute it fires.
      expect(takeCalls()).toBe(at === due ? 2 : 1)
    }
  })
})

describe('pruning', () => {
  const add = (sql: ReturnType<typeof testDb>['sql'], id: string, times: number[]) => {
    const insert = sql.prepare(`INSERT INTO runs (job_id, started_at, ok, trigger) VALUES (?, ?, 1, 'cron')`)
    for (const at of times) insert.run(id, at)
  }

  it('keeps the newest runs of a sparse job and trims a busy one by age', async () => {
    const { sql, env } = testDb()
    const make = async (name: string) => (await createJob(env.DB, input({ name, cron: '0 0 1 * *' }))).id
    const [monthly, stopped, hourly] = [await make('monthly'), await make('stopped'), await make('hourly')]
    add(sql, monthly, [30, 60, 90].map((days) => START - days * DAY))
    add(sql, stopped, Array.from({ length: 25 }, (_, i) => START - (20 + i) * DAY))
    add(sql, hourly, Array.from({ length: 480 }, (_, i) => START - i * HOUR))

    await pruneRuns(env.DB, START - 14 * DAY, 20)

    const left = (id: string) => sql.prepare('SELECT COUNT(*) AS n, MIN(started_at) AS oldest FROM runs WHERE job_id = ?').get(id)
    expect(left(monthly)).toMatchObject({ n: 3 })
    expect(left(stopped)).toMatchObject({ n: 20, oldest: START - 39 * DAY })
    expect(left(hourly)).toMatchObject({ oldest: START - 14 * DAY })
  })
})

describe('the migration', () => {
  it('leaves existing jobs with the delay off', async () => {
    const { sql, env } = testDb([])
    const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
    const before = schema.replace(/^\s*max_delay_minutes.*\n/m, '')
    expect(before).not.toBe(schema)
    sql.exec(before)
    sql.exec(`INSERT INTO jobs (id, name, cron, url, created_at, updated_at) VALUES ('old', 'old', '* * * * *', 'https://x/', 0, 0)`)

    sql.exec(readFileSync(new URL('../migrations/0002-max-delay-minutes.sql', import.meta.url), 'utf8'))
    expect(await getJob(env.DB, 'old')).toMatchObject({ max_delay_minutes: 0 })
  })
})
