import { Hono } from 'hono'
import { z } from 'zod'
import type { Env } from '../index'
import { newId, now } from '../utils/id'
import { ensureAccounts, syncAccountNames } from '../utils/catalog'

export const accountRoutes = new Hono<{ Bindings: Env }>()

const accountSchema = z.object({
  name: z.string().trim().min(1).max(60),
  kind: z.enum(['bank', 'card', 'cash']),
  openingBalance: z.number().finite().default(0),
  archived: z.boolean().default(false),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
})

type AccountRow = { id: string; name: string; kind: string; openingBalance: number; archived: number; sortOrder: number }

accountRoutes.get('/', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const db = c.env.DB
  await ensureAccounts(db, userId)

  const [accounts, byName, moves] = await Promise.all([
    db.prepare('SELECT id, name, kind, openingBalance, archived, sortOrder FROM accounts WHERE userId = ?1 ORDER BY archived, sortOrder, createdAt')
      .bind(userId).all<AccountRow>(),
    db.prepare("SELECT account, SUM(CASE WHEN type = 'income' THEN amount ELSE -amount END) AS net FROM transactions WHERE userId = ?1 GROUP BY account")
      .bind(userId).all<{ account: string; net: number }>(),
    db.prepare(
      'SELECT fromAccountId AS id, -SUM(amount) AS net FROM transfers WHERE userId = ?1 GROUP BY fromAccountId ' +
      'UNION ALL SELECT toAccountId AS id, SUM(amount) AS net FROM transfers WHERE userId = ?1 GROUP BY toAccountId ' +
      "UNION ALL SELECT e.accountId AS id, SUM(CASE WHEN (l.direction = 'lent' AND e.kind = 'principal') OR (l.direction = 'borrowed' AND e.kind = 'payment') THEN -(e.principal + e.interest) ELSE e.principal + e.interest END) AS net " +
      "FROM loan_entries e JOIN loans l ON l.id = e.loanId WHERE e.userId = ?1 AND e.accountId IS NOT NULL AND e.kind <> 'writeoff' GROUP BY e.accountId"
    ).bind(userId).all<{ id: string; net: number }>(),
  ])

  const txNet = new Map((byName.results ?? []).map((r) => [r.account, Number(r.net)]))
  const transferNet = new Map<string, number>()
  for (const r of moves.results ?? []) transferNet.set(r.id, (transferNet.get(r.id) ?? 0) + Number(r.net))

  return c.json({
    accounts: (accounts.results ?? []).map((a) => ({
      ...a,
      archived: Boolean(a.archived),
      balance: Math.round((Number(a.openingBalance) + (txNet.get(a.name) ?? 0) + (transferNet.get(a.id) ?? 0)) * 100) / 100,
    })),
  })
})

accountRoutes.post('/', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const parsed = accountSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 422)
  const db = c.env.DB
  const data = parsed.data
  const taken = await db.prepare('SELECT id FROM accounts WHERE userId = ?1 AND name = ?2').bind(userId, data.name).first()
  if (taken) return c.json({ error: 'An account with this name already exists' }, 409)

  const id = newId()
  const ts = now()
  await db.prepare(
    'INSERT INTO accounts (id, userId, name, kind, openingBalance, archived, sortOrder, createdAt, updatedAt) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)'
  ).bind(id, userId, data.name, data.kind, data.openingBalance, data.archived ? 1 : 0, data.sortOrder, ts).run()
  await syncAccountNames(db, userId)
  return c.json({ account: { id, ...data, balance: data.openingBalance } }, 201)
})

accountRoutes.patch('/:id', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const id = c.req.param('id')
  const db = c.env.DB
  const existing = await db.prepare('SELECT * FROM accounts WHERE id = ?1 AND userId = ?2').bind(id, userId).first<AccountRow>()
  if (!existing) return c.json({ error: 'Not found' }, 404)

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  const parsed = accountSchema.safeParse({ ...existing, archived: Boolean(existing.archived), ...(body ?? {}) })
  if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 422)
  const data = parsed.data

  const renamed = data.name !== existing.name
  if (renamed) {
    const taken = await db.prepare('SELECT id FROM accounts WHERE userId = ?1 AND name = ?2 AND id <> ?3').bind(userId, data.name, id).first()
    if (taken) return c.json({ error: 'An account with this name already exists' }, 409)
  }

  await db.batch([
    db.prepare('UPDATE accounts SET name = ?1, kind = ?2, openingBalance = ?3, archived = ?4, sortOrder = ?5, updatedAt = ?6 WHERE id = ?7 AND userId = ?8')
      .bind(data.name, data.kind, data.openingBalance, data.archived ? 1 : 0, data.sortOrder, now(), id, userId),
    ...(renamed ? [
      db.prepare('UPDATE transactions SET account = ?1 WHERE userId = ?2 AND account = ?3').bind(data.name, userId, existing.name),
      db.prepare('UPDATE recurring_schedules SET account = ?1 WHERE userId = ?2 AND account = ?3').bind(data.name, userId, existing.name),
    ] : []),
  ])
  await syncAccountNames(db, userId)
  return c.json({ account: { id, ...data } })
})

accountRoutes.delete('/:id', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const id = c.req.param('id')
  const db = c.env.DB
  const account = await db.prepare('SELECT name FROM accounts WHERE id = ?1 AND userId = ?2').bind(id, userId).first<{ name: string }>()
  if (!account) return c.json({ error: 'Not found' }, 404)

  const [tx, transfers, loans] = await Promise.all([
    db.prepare('SELECT 1 FROM transactions WHERE userId = ?1 AND account = ?2 LIMIT 1').bind(userId, account.name).first(),
    db.prepare('SELECT 1 FROM transfers WHERE userId = ?1 AND (fromAccountId = ?2 OR toAccountId = ?2) LIMIT 1').bind(userId, id).first(),
    db.prepare('SELECT 1 FROM loan_entries WHERE userId = ?1 AND accountId = ?2 LIMIT 1').bind(userId, id).first(),
  ])
  if (tx || transfers || loans) return c.json({ error: 'This account has entries. Hide it instead.', inUse: true }, 409)

  await db.prepare('DELETE FROM accounts WHERE id = ?1 AND userId = ?2').bind(id, userId).run()
  await syncAccountNames(db, userId)
  return c.json({ success: true })
})
