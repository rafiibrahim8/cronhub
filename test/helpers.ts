import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { Job, JobInput } from '../shared/types'
import type { Env } from '../worker/lib/env'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

type Param = string | number | null

/** The slice of D1 the Worker uses, on real SQLite, with batch atomic as D1's is. */
export function testDb(setup: string[] = ['schema.sql']) {
  const sql = new DatabaseSync(':memory:')
  sql.exec('PRAGMA foreign_keys = ON')
  for (const path of setup) sql.exec(read(path))

  let calls = 0
  const statement = (query: string, params: Param[] = []) => {
    if (params.length > 100) throw new Error('D1_ERROR: too many SQL variables')
    const run = () => ({ meta: { changes: Number(sql.prepare(query).run(...params).changes) } })
    return {
      bind: (...next: Param[]) => statement(query, next),
      rawRun: run,
      run: async () => (calls++, run()),
      all: async () => (calls++, { results: sql.prepare(query).all(...params) }),
      first: async () => (calls++, sql.prepare(query).get(...params) ?? null),
    }
  }
  const db = {
    prepare: (query: string) => statement(query),
    batch: async (statements: Array<ReturnType<typeof statement>>) => {
      calls++
      sql.exec('BEGIN')
      try {
        const results = statements.map((each) => each.rawRun())
        sql.exec('COMMIT')
        return results
      } catch (cause) {
        sql.exec('ROLLBACK')
        throw cause
      }
    },
  }
  return {
    sql,
    env: { DB: db } as unknown as Env,
    /** D1 calls made since the last time this was asked. */
    takeCalls: () => {
      const made = calls
      calls = 0
      return made
    },
  }
}

export const input = (fields: Partial<JobInput> = {}): JobInput => ({
  name: 'job',
  cron: '*/5 * * * *',
  url: 'https://example.com/',
  method: 'GET',
  headers: {},
  body: null,
  timeout_ms: 10_000,
  max_delay_minutes: 0,
  enabled: true,
  notes: null,
  ...fields,
})

export const job = (fields: Partial<Job> = {}): Job => ({
  ...input(),
  id: 'fd81bc69-d7d7-4e32-b3e9-dee0b3c7ec5f',
  last_fired_at: null,
  created_at: 0,
  updated_at: 0,
  ...fields,
})
