import { type Context, Hono } from 'hono'
import { z } from 'zod'
import type { Env } from '../index'
import { newId, now } from '../utils/id'
import { loanStatus, type LoanEntryKind, type RateType } from '../utils/loans'
import { localDateForTimezone } from '../utils/recurrence'
import { getTimezone } from '../utils/settings'
import { isoDate } from '../utils/validation'

export const loanRoutes = new Hono<{ Bindings: Env }>()

const clientId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)

const termsSchema = z.object({
  name: z.string().trim().min(1).max(80),
  rateType: z.enum(['none', 'monthly', 'yearly']).default('none'),
  rate: z.number().min(0).max(100).default(0),
  dueDate: isoDate.nullable().default(null),
  note: z.string().trim().max(300).default(''),
})

const createSchema = termsSchema.extend({
  id: clientId.optional(),
  direction: z.enum(['lent', 'borrowed']),
  kind: z.enum(['person', 'lender']).default('person'),
  date: isoDate,
  amount: z.number().positive(),
  accountId: z.string().min(1).nullable().default(null),
})

const entrySchema = z.object({
  id: clientId.optional(),
  date: isoDate,
  kind: z.enum(['principal', 'payment']),
  principal: z.number().min(0).default(0),
  interest: z.number().min(0).default(0),
  accountId: z.string().min(1).nullable().default(null),
  note: z.string().trim().max(200).default(''),
}).refine((v) => v.principal + v.interest > 0, { message: 'Enter an amount', path: ['principal'] })
  .refine((v) => v.kind === 'payment' || v.interest === 0, { message: 'Interest belongs to a payment', path: ['interest'] })

const settleSchema = z.object({ date: isoDate })

interface LoanRow {
  id: string; userId: string; direction: 'lent' | 'borrowed'; kind: 'person' | 'lender'; name: string
  rateType: RateType; rate: number; dueDate: string | null; note: string; settledOn: string | null; createdAt: string; updatedAt: string
}

interface EntryRow {
  id: string; loanId: string; date: string; kind: LoanEntryKind; principal: number; interest: number
  accountId: string | null; note: string; createdAt: string
}

type Db = Env['DB']
type Fail = { error: string; status: 404 | 409 | 422 }

const userOf = (c: Context) => (c.get('user' as never) as { id: string }).id
const invalid = (error: z.ZodError) => ({ error: 'Validation failed', details: error.flatten() })

async function today(db: Db, userId: string): Promise<string> {
  return localDateForTimezone(new Date(), await getTimezone(db, userId))
}

function present(loan: LoanRow, entries: EntryRow[], asOf: string) {
  const sorted = [...entries].sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt))
  return {
    id: loan.id,
    direction: loan.direction,
    kind: loan.kind,
    name: loan.name,
    rateType: loan.rateType,
    rate: Number(loan.rate),
    dueDate: loan.dueDate,
    note: loan.note,
    settledOn: loan.settledOn,
    createdAt: loan.createdAt,
    startDate: sorted.length ? sorted[sorted.length - 1].date : loan.createdAt.slice(0, 10),
    entries: sorted.map((e) => ({ ...e, principal: Number(e.principal), interest: Number(e.interest) })),
    status: loanStatus({ rateType: loan.rateType, rate: Number(loan.rate) }, sorted.map((e) => ({ ...e, principal: Number(e.principal), interest: Number(e.interest) })), asOf),
  }
}

async function loadLoan(db: Db, userId: string, id: string) {
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?1 AND userId = ?2').bind(id, userId).first<LoanRow>()
  if (!loan) return null
  const entries = await db.prepare('SELECT * FROM loan_entries WHERE loanId = ?1 AND userId = ?2').bind(id, userId).all<EntryRow>()
  return { loan, entries: entries.results ?? [] }
}

async function ownsAccount(db: Db, userId: string, accountId: string | null): Promise<boolean> {
  if (!accountId) return true
  return Boolean(await db.prepare('SELECT 1 FROM accounts WHERE id = ?1 AND userId = ?2').bind(accountId, userId).first())
}

async function respond(db: Db, userId: string, id: string) {
  const found = await loadLoan(db, userId, id)
  return found ? present(found.loan, found.entries, await today(db, userId)) : null
}

function checkEntry(loan: LoanRow, entries: EntryRow[], entry: z.infer<typeof entrySchema>, asOf: string): Fail | null {
  if (entry.kind !== 'payment') return null
  const status = loanStatus({ rateType: loan.rateType, rate: Number(loan.rate) }, entries, asOf)
  if (entry.principal > status.outstanding + 0.005) return { error: 'This is more than what is pending', status: 422 }
  return null
}

loanRoutes.get('/', async (c) => {
  const userId = userOf(c)
  const db = c.env.DB
  const [loans, entries, asOf] = await Promise.all([
    db.prepare('SELECT * FROM loans WHERE userId = ?1 ORDER BY settledOn IS NOT NULL, createdAt DESC').bind(userId).all<LoanRow>(),
    db.prepare('SELECT * FROM loan_entries WHERE userId = ?1').bind(userId).all<EntryRow>(),
    today(db, userId),
  ])
  const byLoan = new Map<string, EntryRow[]>()
  for (const e of entries.results ?? []) byLoan.set(e.loanId, [...(byLoan.get(e.loanId) ?? []), e])
  return c.json({ loans: (loans.results ?? []).map((l) => present(l, byLoan.get(l.id) ?? [], asOf)), today: asOf })
})

loanRoutes.post('/', async (c) => {
  const userId = userOf(c)
  const db = c.env.DB
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json(invalid(parsed.error), 422)
  const data = parsed.data

  if (data.id) {
    const saved = await db.prepare('SELECT userId FROM loans WHERE id = ?1').bind(data.id).first<{ userId: string }>()
    if (saved && saved.userId === userId) return c.json({ loan: await respond(db, userId, data.id) })
    if (saved) return c.json({ error: 'Id already in use' }, 409)
  }
  if (!(await ownsAccount(db, userId, data.accountId))) return c.json({ error: 'Account not found' }, 404)

  const id = data.id ?? newId()
  const ts = now()
  await db.batch([
    db.prepare(
      'INSERT INTO loans (id, userId, direction, kind, name, rateType, rate, dueDate, note, settledOn, createdAt, updatedAt) ' +
      'VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10, ?10)'
    ).bind(id, userId, data.direction, data.kind, data.name, data.rateType, data.rateType === 'none' ? 0 : data.rate, data.dueDate, data.note, ts),
    db.prepare(
      "INSERT INTO loan_entries (id, userId, loanId, date, kind, principal, interest, accountId, note, createdAt) VALUES (?1, ?2, ?3, ?4, 'principal', ?5, 0, ?6, '', ?7)"
    ).bind(newId(), userId, id, data.date, data.amount, data.accountId, ts),
  ])
  return c.json({ loan: await respond(db, userId, id) }, 201)
})

loanRoutes.patch('/:id', async (c) => {
  const userId = userOf(c)
  const db = c.env.DB
  const id = c.req.param('id')
  const existing = await db.prepare('SELECT * FROM loans WHERE id = ?1 AND userId = ?2').bind(id, userId).first<LoanRow>()
  if (!existing) return c.json({ error: 'Not found' }, 404)

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  const parsed = termsSchema.safeParse({ ...existing, rate: Number(existing.rate), ...(body ?? {}) })
  if (!parsed.success) return c.json(invalid(parsed.error), 422)
  const data = parsed.data

  await db.prepare('UPDATE loans SET name = ?1, rateType = ?2, rate = ?3, dueDate = ?4, note = ?5, updatedAt = ?6 WHERE id = ?7 AND userId = ?8')
    .bind(data.name, data.rateType, data.rateType === 'none' ? 0 : data.rate, data.dueDate, data.note, now(), id, userId).run()
  return c.json({ loan: await respond(db, userId, id) })
})

loanRoutes.delete('/:id', async (c) => {
  const userId = userOf(c)
  const db = c.env.DB
  const id = c.req.param('id')
  const existing = await db.prepare('SELECT id FROM loans WHERE id = ?1 AND userId = ?2').bind(id, userId).first()
  if (!existing) return c.json({ error: 'Not found' }, 404)
  await db.batch([
    db.prepare('DELETE FROM loan_entries WHERE loanId = ?1 AND userId = ?2').bind(id, userId),
    db.prepare('DELETE FROM loans WHERE id = ?1 AND userId = ?2').bind(id, userId),
  ])
  return c.json({ success: true })
})

loanRoutes.post('/:id/entries', async (c) => {
  const userId = userOf(c)
  const db = c.env.DB
  const id = c.req.param('id')
  const parsed = entrySchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json(invalid(parsed.error), 422)
  const data = parsed.data

  const found = await loadLoan(db, userId, id)
  if (!found) return c.json({ error: 'Not found' }, 404)
  if (data.id && found.entries.some((e) => e.id === data.id)) return c.json({ loan: present(found.loan, found.entries, await today(db, userId)) })
  if (found.loan.settledOn) return c.json({ error: 'This is settled. Reopen it to add entries.' }, 409)
  if (!(await ownsAccount(db, userId, data.accountId))) return c.json({ error: 'Account not found' }, 404)
  const failure = checkEntry(found.loan, found.entries, data, await today(db, userId))
  if (failure) return c.json({ error: failure.error }, failure.status)

  await db.prepare(
    'INSERT INTO loan_entries (id, userId, loanId, date, kind, principal, interest, accountId, note, createdAt) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)'
  ).bind(data.id ?? newId(), userId, id, data.date, data.kind, data.principal, data.interest, data.accountId, data.note, now()).run()
  return c.json({ loan: await respond(db, userId, id) }, 201)
})

loanRoutes.patch('/:id/entries/:entryId', async (c) => {
  const userId = userOf(c)
  const db = c.env.DB
  const { id, entryId } = c.req.param()
  const found = await loadLoan(db, userId, id)
  const entry = found?.entries.find((e) => e.id === entryId)
  if (!found || !entry || entry.kind === 'writeoff') return c.json({ error: 'Not found' }, 404)

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  const parsed = entrySchema.safeParse({ ...entry, principal: Number(entry.principal), interest: Number(entry.interest), ...(body ?? {}), id: undefined, kind: entry.kind })
  if (!parsed.success) return c.json(invalid(parsed.error), 422)
  const data = parsed.data
  if (!(await ownsAccount(db, userId, data.accountId))) return c.json({ error: 'Account not found' }, 404)
  const failure = checkEntry(found.loan, found.entries.filter((e) => e.id !== entryId), data, await today(db, userId))
  if (failure) return c.json({ error: failure.error }, failure.status)

  await db.prepare('UPDATE loan_entries SET date = ?1, principal = ?2, interest = ?3, accountId = ?4, note = ?5 WHERE id = ?6 AND userId = ?7')
    .bind(data.date, data.principal, data.interest, data.accountId, data.note, entryId, userId).run()
  return c.json({ loan: await respond(db, userId, id) })
})

loanRoutes.delete('/:id/entries/:entryId', async (c) => {
  const userId = userOf(c)
  const db = c.env.DB
  const { id, entryId } = c.req.param()
  const found = await loadLoan(db, userId, id)
  const entry = found?.entries.find((e) => e.id === entryId)
  if (!found || !entry) return c.json({ error: 'Not found' }, 404)
  if (entry.kind === 'principal' && found.entries.filter((e) => e.kind === 'principal').length === 1) {
    return c.json({ error: 'This is the first amount. Delete the whole record instead.' }, 409)
  }
  await db.prepare('DELETE FROM loan_entries WHERE id = ?1 AND userId = ?2').bind(entryId, userId).run()
  return c.json({ loan: await respond(db, userId, id) })
})

/** Closes the record; whatever is still pending on that date is let go. */
loanRoutes.post('/:id/settle', async (c) => {
  const userId = userOf(c)
  const db = c.env.DB
  const id = c.req.param('id')
  const parsed = settleSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json(invalid(parsed.error), 422)
  const found = await loadLoan(db, userId, id)
  if (!found) return c.json({ error: 'Not found' }, 404)
  if (found.loan.settledOn) return c.json({ loan: present(found.loan, found.entries, await today(db, userId)) })

  const status = loanStatus({ rateType: found.loan.rateType, rate: Number(found.loan.rate) }, found.entries, parsed.data.date)
  const ts = now()
  await db.batch([
    ...(status.outstanding > 0 || status.interestDue > 0 ? [db.prepare(
      "INSERT INTO loan_entries (id, userId, loanId, date, kind, principal, interest, accountId, note, createdAt) VALUES (?1, ?2, ?3, ?4, 'writeoff', ?5, ?6, NULL, '', ?7)"
    ).bind(newId(), userId, id, parsed.data.date, status.outstanding, Math.max(0, status.interestDue), ts)] : []),
    db.prepare('UPDATE loans SET settledOn = ?1, updatedAt = ?2 WHERE id = ?3 AND userId = ?4').bind(parsed.data.date, ts, id, userId),
  ])
  return c.json({ loan: await respond(db, userId, id) })
})

loanRoutes.post('/:id/reopen', async (c) => {
  const userId = userOf(c)
  const db = c.env.DB
  const id = c.req.param('id')
  const existing = await db.prepare('SELECT id FROM loans WHERE id = ?1 AND userId = ?2').bind(id, userId).first()
  if (!existing) return c.json({ error: 'Not found' }, 404)
  await db.batch([
    db.prepare("DELETE FROM loan_entries WHERE loanId = ?1 AND userId = ?2 AND kind = 'writeoff'").bind(id, userId),
    db.prepare('UPDATE loans SET settledOn = NULL, updatedAt = ?1 WHERE id = ?2 AND userId = ?3').bind(now(), id, userId),
  ])
  return c.json({ loan: await respond(db, userId, id) })
})
