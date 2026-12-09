import { Hono } from 'hono'
import { z } from 'zod'
import type { Env } from '../index'
import { newId, now } from '../utils/id'
import { isoDate } from '../utils/validation'

export const transferRoutes = new Hono<{ Bindings: Env }>()

const transferSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  date: isoDate,
  fromAccountId: z.string().min(1),
  toAccountId: z.string().min(1),
  amount: z.number().positive(),
  note: z.string().trim().max(200).default(''),
}).refine((v) => v.fromAccountId !== v.toAccountId, { message: 'Choose two different accounts', path: ['toAccountId'] })

type TransferInput = z.infer<typeof transferSchema>

async function ownsAccounts(db: Env['DB'], userId: string, input: TransferInput): Promise<boolean> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE userId = ?1 AND id IN (?2, ?3)')
    .bind(userId, input.fromAccountId, input.toAccountId).first<{ n: number }>()
  return Number(row?.n ?? 0) === 2
}

transferRoutes.post('/', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const parsed = transferSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 422)
  const db = c.env.DB
  const data = parsed.data

  if (data.id) {
    const saved = await db.prepare('SELECT * FROM transfers WHERE id = ?1').bind(data.id).first<Record<string, unknown>>()
    if (saved && saved.userId === userId) return c.json({ transfer: saved })
    if (saved) return c.json({ error: 'Id already in use' }, 409)
  }
  if (!(await ownsAccounts(db, userId, data))) return c.json({ error: 'Account not found' }, 404)

  const id = data.id ?? newId()
  const createdAt = now()
  await db.prepare(
    'INSERT INTO transfers (id, userId, date, fromAccountId, toAccountId, amount, note, createdAt) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)'
  ).bind(id, userId, data.date, data.fromAccountId, data.toAccountId, data.amount, data.note, createdAt).run()
  return c.json({ transfer: { ...data, id, userId, createdAt } }, 201)
})

transferRoutes.patch('/:id', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const id = c.req.param('id')
  const db = c.env.DB
  const existing = await db.prepare('SELECT * FROM transfers WHERE id = ?1 AND userId = ?2').bind(id, userId).first<Record<string, unknown>>()
  if (!existing) return c.json({ error: 'Not found' }, 404)

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  const parsed = transferSchema.safeParse({ ...existing, ...(body ?? {}), id: undefined })
  if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 422)
  const data = parsed.data
  if (!(await ownsAccounts(db, userId, data))) return c.json({ error: 'Account not found' }, 404)

  await db.prepare('UPDATE transfers SET date = ?1, fromAccountId = ?2, toAccountId = ?3, amount = ?4, note = ?5 WHERE id = ?6 AND userId = ?7')
    .bind(data.date, data.fromAccountId, data.toAccountId, data.amount, data.note, id, userId).run()
  return c.json({ transfer: { ...existing, ...data, id } })
})

transferRoutes.delete('/:id', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const result = await c.env.DB.prepare('DELETE FROM transfers WHERE id = ?1 AND userId = ?2').bind(c.req.param('id'), userId).run()
  if (!result.meta.changes) return c.json({ error: 'Not found' }, 404)
  return c.json({ success: true })
})
