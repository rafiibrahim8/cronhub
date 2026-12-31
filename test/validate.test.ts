import { describe, expect, it } from 'vitest'
import * as jobs from '../worker/api/jobs'
import { preview } from '../worker/api/meta'
import { createJob, getJob, insertRun } from '../worker/lib/db'
import type { Env } from '../worker/lib/env'
import { validateJobInput } from '../worker/lib/validate'
import { input, testDb } from './helpers'

const check = (fields: Record<string, unknown>) => validateJobInput({ ...input(), ...fields }, {} as Env)
const request = (body: unknown) => new Request('http://test/', { method: 'POST', body: JSON.stringify(body) })

describe('validating the delay', () => {
  it('defaults to off', () => {
    const { max_delay_minutes: _omitted, ...rest } = input()
    expect(validateJobInput(rest, {} as Env)).toMatchObject({ ok: true, input: { max_delay_minutes: 0 } })
  })

  it.each([-1, 11, 1.5, '4', true, [], Number.NaN])('refuses %j', (max_delay_minutes) => {
    expect(check({ cron: '0 3 * * *', max_delay_minutes })).toMatchObject({
      ok: false,
      message: expect.stringContaining('from 0 to 10'),
    })
  })

  it('accepts up to one minute short of the gap, and no more', () => {
    expect(check({ max_delay_minutes: 4 })).toMatchObject({ ok: true, input: { max_delay_minutes: 4 } })
    expect(check({ max_delay_minutes: 5 })).toMatchObject({
      ok: false,
      message: 'This schedule has runs 5 minutes apart, so the random delay can be at most 4.',
    })
  })

  it('refuses any delay on an every-minute schedule, but not zero', () => {
    expect(check({ cron: '* * * * *', max_delay_minutes: 0 }).ok).toBe(true)
    expect(check({ cron: '* * * * *', max_delay_minutes: 1 })).toMatchObject({
      ok: false,
      message: expect.stringContaining('leaves no room'),
    })
  })
})

describe('validating everything else', () => {
  const big = (length: number) => 'x'.repeat(length)

  it.each<[string, Record<string, unknown>, string]>([
    ['no name', { name: '  ' }, 'name is required'],
    ['a name that is not text', { name: 5 }, 'name is required'],
    ['a long name', { name: big(101) }, '100 characters'],
    ['no schedule', { cron: '' }, 'Schedule'],
    ['a schedule that is not text', { cron: ['* * * * *'] }, 'Schedule'],
    ['a bad schedule', { cron: '61 * * * *' }, 'outside 0-59'],
    ['a six-field schedule', { cron: '0 * * * * *' }, 'five fields'],
    ['a relative URL', { url: '/path' }, 'absolute URL'],
    ['a URL that is not text', { url: { href: 'https://x/' } }, 'absolute URL'],
    ['a non-http URL', { url: 'ftp://example.com/' }, 'http or https'],
    ['a long URL', { url: `https://example.com/${big(4096)}` }, '4096 characters'],
    ['an unknown method', { method: 'TRACE' }, 'Method must be'],
    ['a method that is not text', { method: ['GET'] }, 'Method must be'],
    ['headers as a list', { headers: ['a'] }, 'name/value pairs'],
    ['a bad header name', { headers: { 'a b': 'x' } }, 'not a valid header name'],
    ['a swallowed header name', { headers: JSON.parse('{"__proto__":"x"}') }, 'not a valid header name'],
    ['a long header name', { headers: { [big(201)]: 'x' } }, '200 characters'],
    ['a header value that is not text', { headers: { a: 1 } }, 'must be a string'],
    ['a line break in a header', { headers: { a: 'x\r\ny: z' } }, 'line breaks'],
    ['a reserved header', { headers: { Host: 'x' } }, 'set by the runtime'],
    ['the same header twice', { headers: { a: '1', A: '2' } }, 'same header'],
    ['too many headers', { headers: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`h${i}`, 'x'])) }, 'at most 50'],
    ['a body on GET', { body: 'x' }, 'cannot carry a body'],
    ['a body sent as an object', { method: 'POST', body: { ref: 'main' } }, 'body must be text'],
    ['an oversized body', { method: 'POST', body: big(64 * 1024 + 1) }, '64 KB'],
    ['a body oversized only in bytes', { method: 'POST', body: '€'.repeat(30_000) }, '64 KB'],
    ['a short timeout', { timeout_ms: 999 }, 'timeout must be'],
    ['a long timeout', { timeout_ms: 30_001 }, 'timeout must be'],
    ['a timeout sent as text', { timeout_ms: '5000' }, 'timeout must be'],
    ['a fractional timeout', { timeout_ms: 1500.6 }, 'timeout must be'],
    ['a null timeout', { timeout_ms: null }, 'timeout must be'],
    ['a null method', { method: null }, 'Method must be'],
    ['null headers', { headers: null }, 'name/value pairs'],
    ['a null delay', { max_delay_minutes: null }, 'random delay must be'],
    ['a header with no name', { headers: { ' ': 'x' } }, 'needs a name'],
    ['a control character in a header', { headers: { a: 'x\u0001' } }, 'control characters'],
    ['notes that are not text', { notes: 5 }, 'Notes must be text'],
    ['long notes', { notes: big(501) }, '500 characters'],
    ['null enabled', { enabled: null }, 'true or false'],
    ['half a surrogate pair', { name: 'a\ud800' }, 'broken character'],
    ['the same in a body', { method: 'POST', body: '\udc00' }, 'broken character'],
    ['enabled sent as text', { enabled: 'false' }, 'true or false'],
    ['a secret that is not set', { url: 'https://x/${CRONHUB_NOPE}' }, 'No secret is set'],
    ['a mistyped secret', { url: 'https://x/${cronhub_token}' }, 'not a secret reference'],
  ])('refuses %s', (_label, fields, message) => {
    expect(check(fields)).toMatchObject({ ok: false, message: expect.stringContaining(message) })
  })

  it.each([null, [], 'job', 5])('refuses %j in place of a job', (raw) => {
    expect(validateJobInput(raw, {} as Env).ok).toBe(false)
  })

  it('accepts emoji', () => {
    expect(check({ name: 'ship \u{1f680}' })).toMatchObject({ ok: true, input: { name: 'ship \u{1f680}' } })
  })

  it('accepts a full job unchanged', () => {
    const full = input({ method: 'POST', headers: { 'x-a': 'b' }, body: '{"ref":"main"}', notes: 'why', max_delay_minutes: 4 })
    expect(validateJobInput(full, {} as Env)).toEqual({ ok: true, input: full })
  })

  it('always allows a pause, but not a resume, of a job the rules now refuse', async () => {
    const { sql, env } = testDb()
    const { job } = (await (await jobs.create(request(input()), env)).json()) as { job: { id: string } }
    const url = `https://example.com/${big(5000)}`
    sql.prepare('UPDATE jobs SET url = ?, max_delay_minutes = 10').run(url)

    const paused = await jobs.update(request({ enabled: false }), env, job.id)
    expect(paused.status).toBe(200)
    expect(await paused.json()).toMatchObject({ job: { enabled: false, url, max_delay_minutes: 10 } })
    expect((await jobs.update(request({ enabled: true }), env, job.id)).status).toBe(400)
    expect((await jobs.update(request({ enabled: false, name: 5 }), env, job.id)).status).toBe(400)
  })

  it('runs on edits too', async () => {
    const { env } = testDb()
    const { job } = (await (await jobs.create(request(input()), env)).json()) as { job: { id: string } }
    for (const bad of [{ body: {} }, { timeout_ms: '5000' }, { notes: 5 }, { cron: 'x' }, { method: 5 }, []]) {
      expect((await jobs.update(request(bad), env, job.id)).status, JSON.stringify(bad)).toBe(400)
    }
  })
})

describe('the jobs API', () => {
  it('stores the delay, and refuses a later schedule too tight for it', async () => {
    const { env } = testDb()
    const created = await jobs.create(request(input({ cron: '*/15 * * * *', max_delay_minutes: 10 })), env)
    expect(created.status).toBe(201)
    const { job } = (await created.json()) as { job: { id: string; max_delay_minutes: number } }
    expect(job.max_delay_minutes).toBe(10)

    const patch = (fields: unknown) => jobs.update(request(fields), env, job.id)
    expect((await patch({ cron: '*/5 * * * *' })).status).toBe(400)
    expect((await patch({ cron: '*/5 * * * *', max_delay_minutes: 4 })).status).toBe(200)
    expect((await patch({ max_delay_minutes: 5 })).status).toBe(400)

    // Pausing changes nothing else.
    const before = await getJob(env.DB, job.id)
    const paused = await patch({ enabled: false })
    expect(await paused.json()).toMatchObject({
      job: { cron: '*/5 * * * *', max_delay_minutes: 4, enabled: false, timeout_ms: 10_000 },
    })
    expect(await getJob(env.DB, job.id)).toEqual({ ...before, enabled: false, updated_at: expect.any(Number) })
  })

  it('answers an edit with the last run, not as if it never ran', async () => {
    const { env } = testDb()
    const { id } = await createJob(env.DB, input())
    await insertRun(env.DB, { job_id: id, started_at: 1, duration_ms: 5, status: 200, ok: true, trigger: 'cron', error: null, response_snip: null })
    expect(await (await jobs.update(request({ notes: 'x' }), env, id)).json()).toMatchObject({ job: { last_run: { status: 200 } } })
  })

  /** Runs `between` after the handler has read the job and before it writes. */
  const interleave = (env: Env, body: unknown, id: string, between: () => Promise<unknown>) => {
    const slow = { json: async () => (await between(), body) } as unknown as Request
    return jobs.update(slow, env, id)
  }

  it('does not let a pause undo an edit saved at the same moment', async () => {
    const { env } = testDb()
    const { id } = await createJob(env.DB, input())
    await interleave(env, { enabled: false }, id, () => jobs.update(request({ max_delay_minutes: 3, notes: 'kept' }), env, id))
    expect(await getJob(env.DB, id)).toMatchObject({ enabled: false, max_delay_minutes: 3, notes: 'kept' })
  })

  it('does not let an edit undo a pause made at the same moment', async () => {
    const { env } = testDb()
    const { id } = await createJob(env.DB, input())
    await interleave(env, { notes: 'edited' }, id, () => jobs.update(request({ enabled: false }), env, id))
    expect(await getJob(env.DB, id)).toMatchObject({ enabled: false, notes: 'edited' })
  })
})

describe('the editor preview', () => {
  it.each([
    ['*/5 * * * *', true, 4],
    ['* * * * *', true, 0],
    ['0 3 * * *', true, 10],
    ['nonsense', false, 0],
    ['', false, 0],
  ])('reports what %j allows', async (cron, valid, max_delay_minutes) => {
    const response = await preview(request({ cron }), {} as Env)
    expect(await response.json()).toMatchObject({ cron: { valid, max_delay_minutes } })
  })
})
