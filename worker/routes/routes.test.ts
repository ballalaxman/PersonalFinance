// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { recurringRoutes } from './recurring'
import { transactionRoutes } from './transactions'
import { preferencesRoutes } from './preferences'
import { habitRoutes } from './habits'
import { pushRoutes } from './push'
import { documentRoutes } from './documents'
import { transferRoutes } from './transfers'
import { activityRoutes } from './activity'
import { loanRoutes } from './loans'

interface Executed { sql: string; args: unknown[] }

/** Minimal D1 stand-in: `first` answers come from `rows`, every statement is recorded. */
function fakeDb(rows: Record<string, unknown> = {}, lists: Record<string, unknown[]> = {}) {
  const executed: Executed[] = []
  const statement = (sql: string) => {
    let args: unknown[] = []
    const stmt = {
      bind: (...values: unknown[]) => { args = values; return stmt },
      first: async () => { executed.push({ sql, args }); return Object.entries(rows).find(([k]) => sql.includes(k))?.[1] ?? null },
      all: async () => { executed.push({ sql, args }); return { results: Object.entries(lists).find(([k]) => sql.includes(k))?.[1] ?? [] } },
      run: async () => { executed.push({ sql, args }); return { meta: { changes: 1 } } },
      get sql() { return sql },
      get args() { return args },
    }
    return stmt
  }
  const db = {
    prepare: statement,
    batch: async (stmts: ReturnType<typeof statement>[]) => stmts.map((s) => { executed.push({ sql: s.sql, args: s.args }); return { meta: { changes: 1 } } }),
  }
  return { db, executed }
}

function appWith(path: string, routes: Hono<never>, db: unknown) {
  const app = new Hono()
  app.use('*', async (c, next) => { c.set('user' as never, { id: 'user-1' } as never); await next() })
  app.route(path, routes as never)
  return (url: string, init: RequestInit) => app.request(url, init, { DB: db } as never)
}

const storedSchedule = {
  id: 's1', userId: 'user-1', name: 'Rent', transactionType: 'expense', category: 'Housing', amount: 25000,
  account: null, cadence: 'monthly', startDate: '2026-01-01', dayOfMonth: 1, nextDueDate: '2026-10-01',
  endDate: null, active: 1, notifyDaysBefore: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
}

describe('PATCH /api/recurring/:id', () => {
  it('updates a schedule whose optional columns are NULL in the database', async () => {
    const { db, executed } = fakeDb({ 'FROM recurring_schedules WHERE id': storedSchedule })
    const request = appWith('/api/recurring', recurringRoutes as never, db)
    const res = await request('/api/recurring/s1', { method: 'PATCH', body: JSON.stringify({ active: false }), headers: { 'Content-Type': 'application/json' } })
    expect(res.status).toBe(200)
    const update = executed.find((e) => e.sql.startsWith('UPDATE recurring_schedules'))
    expect(update?.args.slice(0, 11)).toEqual(['Rent', 'expense', 'Housing', 25000, null, 'monthly', '2026-01-01', 1, '2026-10-01', null, 0])
  })

  it('clears an optional field the client sends as null', async () => {
    const { db, executed } = fakeDb({ 'FROM recurring_schedules WHERE id': { ...storedSchedule, endDate: '2027-01-01' } })
    const request = appWith('/api/recurring', recurringRoutes as never, db)
    const res = await request('/api/recurring/s1', { method: 'PATCH', body: JSON.stringify({ endDate: null }), headers: { 'Content-Type': 'application/json' } })
    expect(res.status).toBe(200)
    expect(executed.find((e) => e.sql.startsWith('UPDATE recurring_schedules'))?.args[9]).toBeNull()
  })

  it('rejects impossible dates', async () => {
    const { db } = fakeDb({ 'FROM recurring_schedules WHERE id': storedSchedule })
    const request = appWith('/api/recurring', recurringRoutes as never, db)
    const res = await request('/api/recurring/s1', { method: 'PATCH', body: JSON.stringify({ nextDueDate: '2026-02-30' }), headers: { 'Content-Type': 'application/json' } })
    expect(res.status).toBe(422)
  })
})

describe('DELETE /api/transactions/:id', () => {
  it('unlinks recurring occurrences before deleting the transaction', async () => {
    const { db, executed } = fakeDb({ 'SELECT id FROM transactions': { id: 't1' } })
    const request = appWith('/api/transactions', transactionRoutes as never, db)
    const res = await request('/api/transactions/t1', { method: 'DELETE' })
    expect(res.status).toBe(200)
    const sqls = executed.map((e) => e.sql)
    const unlink = sqls.findIndex((s) => s.startsWith('UPDATE recurring_occurrences SET transactionId = NULL'))
    const del = sqls.findIndex((s) => s.startsWith('DELETE FROM transactions'))
    expect(unlink).toBeGreaterThan(-1)
    expect(del).toBeGreaterThan(unlink)
  })
})

describe('GET /api/transactions search', () => {
  it('escapes LIKE wildcards and declares the escape character', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/transactions', transactionRoutes as never, db)
    await request('/api/transactions?search=50%25_off', { method: 'GET' })
    const query = executed.find((e) => e.sql.includes('LIKE'))
    expect(query?.sql).toContain("ESCAPE '\\'")
    expect(query?.args).toContain('%50\\%\\_off%')
  })
})

describe('PUT /api/preferences', () => {
  it('rejects an invalid timezone', async () => {
    const { db } = fakeDb()
    const request = appWith('/api/preferences', preferencesRoutes as never, db)
    const res = await request('/api/preferences', { method: 'PUT', body: JSON.stringify({ timezone: 'Nowhere/Land' }), headers: { 'Content-Type': 'application/json' } })
    expect(res.status).toBe(422)
  })

  it('rejects malformed budgets', async () => {
    const { db } = fakeDb()
    const request = appWith('/api/preferences', preferencesRoutes as never, db)
    const res = await request('/api/preferences', { method: 'PUT', body: JSON.stringify({ budgets: [{ id: 'b', category: 'Dining', monthlyLimit: -5, active: true }] }), headers: { 'Content-Type': 'application/json' } })
    expect(res.status).toBe(422)
  })
})

describe('habits API', () => {
  const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })

  it('stores daily habits with a 7-day target regardless of input', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits', { method: 'POST', ...json({ name: 'Read', frequency: 'daily', targetPerWeek: 2 }) })
    expect(res.status).toBe(201)
    expect(executed.find((e) => e.sql.startsWith('INSERT INTO habits'))?.args[6]).toBe(7)
  })

  it('rejects an unknown colour', async () => {
    const { db } = fakeDb()
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits', { method: 'POST', ...json({ name: 'Read', frequency: 'daily', color: 'neon' }) })
    expect(res.status).toBe(422)
  })

  it('refuses check-ins for future dates and impossible dates', async () => {
    const { db } = fakeDb({ 'FROM habits WHERE id': { id: 'h1' } })
    const request = appWith('/api/habits', habitRoutes as never, db)
    expect((await request('/api/habits/h1/logs/2999-01-01', { method: 'PUT' })).status).toBe(422)
    expect((await request('/api/habits/h1/logs/2026-02-30', { method: 'PUT' })).status).toBe(422)
  })

  it('returns 404 when checking in to a habit the user does not own', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits/someone-elses/logs/2026-09-01', { method: 'PUT' })
    expect(res.status).toBe(404)
    expect(executed.some((e) => e.sql.includes('INSERT OR IGNORE INTO habit_logs'))).toBe(false)
  })

  it('scopes check-in writes to the signed-in user', async () => {
    const { db, executed } = fakeDb({ 'FROM habits WHERE id': { id: 'h1' } })
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits/h1/logs/2026-09-01', { method: 'PUT' })
    expect(res.status).toBe(200)
    expect(executed.find((e) => e.sql.includes('INSERT OR IGNORE INTO habit_logs'))?.args.slice(0, 3)).toEqual(['h1', 'user-1', '2026-09-01'])
  })
})

describe('habit colours and reminders', () => {
  const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
  const storedHabit = { id: 'h1', userId: 'user-1', name: 'Walk', description: '', color: 'violet', frequency: 'daily', targetPerWeek: 7, archived: 0, sortOrder: 0, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z' }
  const reminderSql = (executed: Executed[]) => executed.filter((e) => e.sql.includes('habit_reminders'))

  it('accepts the new colours', async () => {
    const { db } = fakeDb()
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits', { method: 'POST', ...json({ name: 'Read', frequency: 'daily', color: 'teal' }) })
    expect(res.status).toBe(201)
  })

  it('creates a habit and its reminders together, scoped to the user', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits', { method: 'POST', ...json({ name: 'Walk', frequency: 'daily', reminders: [{ time: '07:00', days: 127 }, { time: '19:30', days: 31, enabled: false }] }) })
    expect(res.status).toBe(201)
    const id = executed.find((e) => e.sql.startsWith('INSERT INTO habits'))?.args[0]
    const inserts = executed.filter((e) => e.sql.startsWith('INSERT INTO habit_reminders'))
    expect(inserts.map((e) => e.args.slice(0, 5))).toEqual([[id, 'user-1', '07:00', 127, 1], [id, 'user-1', '19:30', 31, 0]])
  })

  it.each([
    ['a time without a leading zero', [{ time: '7:00', days: 127 }]],
    ['an impossible time', [{ time: '24:00', days: 127 }]],
    ['no days', [{ time: '07:00', days: 0 }]],
    ['too many days', [{ time: '07:00', days: 128 }]],
    ['more than three reminders', ['06:00', '07:00', '08:00', '09:00'].map((time) => ({ time, days: 127 }))],
    ['two reminders at the same time', [{ time: '07:00', days: 1 }, { time: '07:00', days: 2 }]],
  ])('rejects %s without saving anything', async (_label, reminders) => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits', { method: 'POST', ...json({ name: 'Walk', frequency: 'daily', reminders }) })
    expect(res.status).toBe(422)
    expect(executed).toEqual([])
  })

  it('leaves reminders alone when an edit does not send them', async () => {
    const { db, executed } = fakeDb({ 'FROM habits WHERE id': storedHabit })
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits/h1', { method: 'PATCH', ...json({ name: 'Walk 40 minutes' }) })
    expect(res.status).toBe(200)
    expect(reminderSql(executed)).toEqual([])
  })

  it('replaces reminders when an edit sends them, even an empty list', async () => {
    const { db, executed } = fakeDb({ 'FROM habits WHERE id': storedHabit })
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits/h1', { method: 'PATCH', ...json({ reminders: [] }) })
    expect(res.status).toBe(200)
    expect(reminderSql(executed).map((e) => [e.sql.split(' ')[0], ...e.args])).toEqual([['DELETE', 'h1', 'user-1']])
  })

  it('does not touch reminders of a habit the user does not own', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/habits', habitRoutes as never, db)
    const res = await request('/api/habits/h9', { method: 'PATCH', ...json({ reminders: [{ time: '07:00', days: 127 }] }) })
    expect(res.status).toBe(404)
    expect(reminderSql(executed)).toEqual([])
  })

  it('deletes a habit with its reminders', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/habits', habitRoutes as never, db)
    expect((await request('/api/habits/h1', { method: 'DELETE' })).status).toBe(200)
    expect(reminderSql(executed).map((e) => e.args)).toEqual([['h1', 'user-1']])
  })

  it('lists reminders with the habits', async () => {
    const { db } = fakeDb({}, { 'FROM habit_reminders': [{ habitId: 'h1', time: '07:00', days: 127, enabled: 1 }] })
    const request = appWith('/api/habits', habitRoutes as never, db)
    const body = await (await request('/api/habits', { method: 'GET' })).json() as { reminders: unknown[] }
    expect(body.reminders).toEqual([{ habitId: 'h1', time: '07:00', days: 127, enabled: true }])
  })
})

describe('push subscriptions', () => {
  const body = (endpoint: string) => ({ body: JSON.stringify({ endpoint, keys: { p256dh: 'k', auth: 'a' } }), headers: { 'Content-Type': 'application/json' } })

  it('accepts a browser push service endpoint', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/push', pushRoutes as never, db)
    const res = await request('/api/push/subscribe', { method: 'POST', ...body('https://fcm.googleapis.com/fcm/send/abc') })
    expect(res.status).toBe(201)
    expect(executed.some((e) => e.sql.startsWith('INSERT INTO push_subscriptions'))).toBe(true)
  })

  it('refuses arbitrary URLs so the Worker never posts to them', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/push', pushRoutes as never, db)
    const res = await request('/api/push/subscribe', { method: 'POST', ...body('https://attacker.example/collect') })
    expect(res.status).toBe(422)
    expect(executed.length).toBe(0)
  })

  it('reports when the server has no VAPID keys for a test send', async () => {
    const { db } = fakeDb()
    const request = appWith('/api/push', pushRoutes as never, db)
    expect((await request('/api/push/test', { method: 'POST' })).status).toBe(503)
  })
})

describe('look-alike transactions', () => {
  const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
  const tea = { date: '2026-09-01', merchant: 'Tea Stall', category: 'Dining', amount: 20, type: 'expense', account: 'Cash' }
  const baseFingerprint = '2026-09-01|tea stall|20.00|cash'

  it('refuses a look-alike until the user chooses to save anyway', async () => {
    const { db, executed } = fakeDb({ 'SELECT id FROM transactions WHERE userId': { id: 't0' } })
    const request = appWith('/api/transactions', transactionRoutes as never, db)

    const refused = await request('/api/transactions', { method: 'POST', ...json(tea) })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ duplicate: true })
    expect(executed.some((e) => e.sql.startsWith('INSERT INTO transactions'))).toBe(false)

    const saved = await request('/api/transactions', { method: 'POST', ...json({ ...tea, allowDuplicate: true }) })
    expect(saved.status).toBe(201)
    const stored = executed.find((e) => e.sql.startsWith('INSERT INTO transactions'))?.args[11] as string
    expect(stored.startsWith(`${baseFingerprint}|`)).toBe(true)
  })

  it('keeps the stored fingerprint when only the category changes', async () => {
    const kept = `${baseFingerprint}|t1`
    const { db, executed } = fakeDb({
      'FROM transactions t WHERE id': { id: 't1', ...tea, tags: '[]', receipt: 0, fingerprint: kept },
      'AND id <>': { id: 't0' },
    })
    const request = appWith('/api/transactions', transactionRoutes as never, db)
    const res = await request('/api/transactions/t1', { method: 'PATCH', ...json({ category: 'Groceries' }) })
    expect(res.status).toBe(200)
    expect(executed.find((e) => e.sql.startsWith('UPDATE transactions'))?.args[8]).toBe(kept)
  })

  it('asks again when an edit turns a transaction into a look-alike', async () => {
    const { db } = fakeDb({
      'FROM transactions t WHERE id': { id: 't1', ...tea, amount: 30, tags: '[]', receipt: 0, fingerprint: 'x' },
      'AND id <>': { id: 't0' },
    })
    const request = appWith('/api/transactions', transactionRoutes as never, db)
    expect((await request('/api/transactions/t1', { method: 'PATCH', ...json({ amount: 20 }) })).status).toBe(409)
    expect((await request('/api/transactions/t1', { method: 'PATCH', ...json({ amount: 20, allowDuplicate: true }) })).status).toBe(200)
  })
})

describe('receipt upload', () => {
  const upload = (db: unknown, transactionId: string) => {
    const stored: string[] = []
    const bucket = { put: async (key: string) => { stored.push(key) }, delete: async () => {} }
    const app = new Hono()
    app.use('*', async (c, next) => { c.set('user' as never, { id: 'user-1' } as never); await next() })
    app.route('/api/documents', documentRoutes as never)
    const form = new FormData()
    form.append('files', new File(['x'], 'bill.pdf', { type: 'application/pdf' }))
    form.append('transactionId', transactionId)
    return { stored, res: app.request('/api/documents', { method: 'POST', body: form }, { DB: db, BUCKET: bucket } as never) }
  }

  it('stores nothing when the transaction is not the user\'s', async () => {
    const { db } = fakeDb()
    const { res, stored } = upload(db, 'someone-elses')
    expect((await res).status).toBe(404)
    expect(stored).toEqual([])
  })

  it('links the file to the transaction and marks it as having a receipt', async () => {
    const { db, executed } = fakeDb({ 'SELECT id FROM transactions WHERE id': { id: 't1' } })
    const { res } = upload(db, 't1')
    expect((await res).status).toBe(201)
    const link = executed.find((e) => e.sql.includes('INTO transaction_receipts'))
    expect(link?.args[0]).toBe('t1')
    expect(link?.args[2]).toBe('user-1')
    expect(executed.some((e) => e.sql.startsWith('UPDATE transactions SET receipt = 1'))).toBe(true)
  })
})

describe('recurring schedules: pause and drift', () => {
  const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })

  it('moves a resumed schedule to its next date instead of back-filling the pause', async () => {
    const paused = { ...storedSchedule, cadence: 'weekly', dayOfMonth: null, nextDueDate: '2020-01-06', active: 0 }
    const { db, executed } = fakeDb({ 'FROM recurring_schedules WHERE id': paused })
    const request = appWith('/api/recurring', recurringRoutes as never, db)
    const res = await request('/api/recurring/s1', { method: 'PATCH', ...json({ active: true }) })
    expect(res.status).toBe(200)
    const update = executed.find((e) => e.sql.startsWith('UPDATE recurring_schedules'))
    expect(String(update?.args[8]) >= new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10)).toBe(true)
  })

  it('stores the start day for a quarterly schedule', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/recurring', recurringRoutes as never, db)
    const res = await request('/api/recurring', { method: 'POST', ...json({
      name: 'Insurance', transactionType: 'expense', category: 'Insurance', amount: 3000,
      cadence: 'quarterly', startDate: '2026-01-31', nextDueDate: '2026-01-31',
    }) })
    expect(res.status).toBe(201)
    expect(executed.find((e) => e.sql.startsWith('INSERT INTO recurring_schedules'))?.args[9]).toBe(31)
  })
})

describe('mobile transactions', () => {
  const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
  const tea = { id: 'phone-entry-0001', date: '2026-09-01', merchant: 'Tea Stall', category: 'Food & Dining', amount: 20, type: 'expense', account: 'Cash', applyRules: false }

  it('returns the saved entry when a phone retries the same id', async () => {
    const saved = { ...tea, userId: 'user-1', tags: '[]', receipt: 0 }
    const { db, executed } = fakeDb({ 'FROM transactions t WHERE id = ?1': saved })
    const request = appWith('/api/transactions', transactionRoutes as never, db)
    const res = await request('/api/transactions', { method: 'POST', ...json(tea) })
    expect(res.status).toBe(200)
    expect(executed.some((e) => e.sql.startsWith('INSERT INTO transactions'))).toBe(false)
  })

  it('keeps the chosen category when rules are switched off', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/transactions', transactionRoutes as never, db)
    const res = await request('/api/transactions', { method: 'POST', ...json(tea) })
    expect(res.status).toBe(201)
    expect(executed.some((e) => e.sql.includes('FROM rules'))).toBe(false)
    expect(executed.find((e) => e.sql.startsWith('INSERT INTO transactions'))?.args[0]).toBe('phone-entry-0001')
  })
})

describe('transfers and activity', () => {
  const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })

  it('refuses a transfer into the same account', async () => {
    const { db } = fakeDb()
    const request = appWith('/api/transfers', transferRoutes as never, db)
    const res = await request('/api/transfers', { method: 'POST', ...json({ date: '2026-09-01', fromAccountId: 'a', toAccountId: 'a', amount: 10 }) })
    expect(res.status).toBe(422)
  })

  it('refuses accounts the user does not own', async () => {
    const { db } = fakeDb({ 'FROM accounts WHERE userId': { n: 1 } })
    const request = appWith('/api/transfers', transferRoutes as never, db)
    const res = await request('/api/transfers', { method: 'POST', ...json({ date: '2026-09-01', fromAccountId: 'a', toAccountId: 'b', amount: 10 }) })
    expect(res.status).toBe(404)
  })

  it('lists only transfers, with named columns, when asked for transfers', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/activity', activityRoutes as never, db)
    const res = await request('/api/activity?type=transfer&startDate=2026-09-01&endDate=2026-09-30', { method: 'GET' })
    expect(res.status).toBe(200)
    const list = executed.find((e) => e.sql.includes('FROM transfers'))
    expect(list?.sql).toContain("'transfer' AS type")
    expect(list?.sql).not.toContain('FROM transactions')
  })
})

describe('lending and borrowing', () => {
  const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
  const storedLoan = {
    id: 'loan-1', userId: 'user-1', direction: 'lent', kind: 'person', name: 'Ravi', rateType: 'monthly', rate: 2,
    dueDate: null, note: '', settledOn: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  }

  it('records the first amount with the loan and leaves accounts alone by default', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/loans', loanRoutes as never, db)
    const res = await request('/api/loans', { method: 'POST', ...json({ direction: 'borrowed', name: 'Kiran', date: '2026-09-01', amount: 5000 }) })
    expect(res.status).toBe(201)
    expect(executed.find((e) => e.sql.startsWith('INSERT INTO loans'))?.args.slice(2, 8)).toEqual(['borrowed', 'person', 'Kiran', 'none', 0, null])
    const first = executed.find((e) => e.sql.startsWith('INSERT INTO loan_entries'))
    expect(first?.args.slice(3, 6)).toEqual(['2026-09-01', 5000, null])
  })

  it('refuses a repayment larger than what is pending', async () => {
    const { db, executed } = fakeDb({ 'FROM loans WHERE id': storedLoan })
    const request = appWith('/api/loans', loanRoutes as never, db)
    const res = await request('/api/loans/loan-1/entries', { method: 'POST', ...json({ date: '2026-09-01', kind: 'payment', principal: 1000 }) })
    expect(res.status).toBe(422)
    expect(executed.some((e) => e.sql.startsWith('INSERT INTO loan_entries'))).toBe(false)
  })

  it('refuses interest on money given', async () => {
    const { db } = fakeDb({ 'FROM loans WHERE id': storedLoan })
    const request = appWith('/api/loans', loanRoutes as never, db)
    const res = await request('/api/loans/loan-1/entries', { method: 'POST', ...json({ date: '2026-09-01', kind: 'principal', principal: 1000, interest: 50 }) })
    expect(res.status).toBe(422)
  })

  it('shows loan money in the list only when no type or category filter is set', async () => {
    const { db, executed } = fakeDb()
    const request = appWith('/api/activity', activityRoutes as never, db)
    await request('/api/activity', { method: 'GET' })
    expect(executed.find((e) => e.sql.includes('UNION ALL'))?.sql).toContain('FROM loan_entries e JOIN loans l')
    executed.length = 0
    await request('/api/activity?type=expense', { method: 'GET' })
    expect(executed.some((e) => e.sql.includes('loan_entries'))).toBe(false)
  })
})
