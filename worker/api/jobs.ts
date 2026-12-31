import type { Job, JobInput } from '../../shared/types'
import { createJob, deleteJob, getJob, getLastRun, insertRun, listJobsWithLastRun, setJobEnabled, updateJob } from '../lib/db'
import { dispatch } from '../lib/dispatch'
import type { Env } from '../lib/env'
import { badRequest, json, notFound } from '../lib/http'
import { withHealth } from '../lib/health'
import { validateJobInput } from '../lib/validate'

export async function list(env: Env): Promise<Response> {
  const now = Date.now()
  const rows = await listJobsWithLastRun(env.DB)
  return json({ jobs: rows.map(({ job, last_run }) => withHealth(job, last_run, now)) })
}

export async function create(request: Request, env: Env): Promise<Response> {
  const raw = await request.json().catch(() => null)
  const checked = validateJobInput(raw, env)
  if (!checked.ok) return badRequest(checked.message, { missing: checked.missing })

  try {
    const job = await createJob(env.DB, checked.input)
    return json({ job: withHealth(job, null, Date.now()) }, { status: 201 })
  } catch (cause) {
    if (String(cause).includes('UNIQUE')) return badRequest('A job with that name already exists.')
    throw cause
  }
}

/** Partial: merged over what is stored, then validated whole, except a pause. */
export async function update(request: Request, env: Env, id: string): Promise<Response> {
  const existing = await getJob(env.DB, id)
  if (!existing) return notFound('No such job.')

  const patch = await request.json().catch(() => null)
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return badRequest('Expected a job object.')

  const current: JobInput = {
    name: existing.name,
    cron: existing.cron,
    url: existing.url,
    method: existing.method,
    headers: existing.headers,
    body: existing.body,
    timeout_ms: existing.timeout_ms,
    max_delay_minutes: existing.max_delay_minutes,
    enabled: existing.enabled,
    notes: existing.notes,
  }

  // Pausing skips validation: a job saved under looser rules, or whose secret is
  // gone, must still be stoppable.
  const fields = patch as Record<string, unknown>
  const toggleOnly = Object.keys(fields).length === 1 && typeof fields.enabled === 'boolean'
  const checked =
    toggleOnly && fields.enabled === false
      ? { ok: true as const, input: { ...current, enabled: false } }
      : validateJobInput({ ...current, ...fields }, env)
  if (!checked.ok) return badRequest(checked.message, { missing: checked.missing })

  try {
    const job = toggleOnly
      ? await setJobEnabled(env.DB, id, checked.input.enabled)
      : await updateJob(env.DB, id, checked.input, fields.enabled === undefined)
    if (!job) return notFound('No such job.')
    // Not null: passing null reported a healthy job as stale.
    const lastRun = await getLastRun(env.DB, id)
    return json({ job: withHealth(job, lastRun, Date.now()) })
  } catch (cause) {
    if (String(cause).includes('UNIQUE')) return badRequest('A job with that name already exists.')
    throw cause
  }
}

export async function remove(env: Env, id: string): Promise<Response> {
  const deleted = await deleteJob(env.DB, id)
  if (!deleted) return notFound('No such job.')
  return json({ ok: true })
}

/** Ignores the schedule and the enabled flag, but not the allowlist. */
export async function runNow(env: Env, id: string): Promise<Response> {
  const job: Job | null = await getJob(env.DB, id)
  if (!job) return notFound('No such job.')

  const record = await dispatch(job, env, 'manual')
  const run = await insertRun(env.DB, record)
  if (!run) return notFound('The request was sent, but the job was deleted before it finished.')
  return json({ run })
}
