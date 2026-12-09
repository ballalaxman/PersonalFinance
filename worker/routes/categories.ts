import { Hono } from 'hono'
import { z } from 'zod'
import type { Env } from '../index'
import { newId, now } from '../utils/id'
import { ensureCategories, syncCategoryNames } from '../utils/catalog'
import { getSettings, upsertSettings } from '../utils/settings'

export const categoryRoutes = new Hono<{ Bindings: Env }>()

const categorySchema = z.object({
  name: z.string().trim().min(1).max(60),
  type: z.enum(['expense', 'income', 'investment']),
  icon: z.string().trim().min(1).max(40).default('circle'),
  archived: z.boolean().default(false),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
})

type CategoryRow = { id: string; name: string; type: string; icon: string; archived: number; sortOrder: number }

categoryRoutes.get('/', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  await ensureCategories(c.env.DB, userId)
  const rows = await c.env.DB.prepare(
    'SELECT id, name, type, icon, archived, sortOrder FROM categories WHERE userId = ?1 ORDER BY type, archived, sortOrder, createdAt'
  ).bind(userId).all<CategoryRow>()
  return c.json({ categories: (rows.results ?? []).map((r) => ({ ...r, archived: Boolean(r.archived) })) })
})

categoryRoutes.post('/', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const parsed = categorySchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 422)
  const db = c.env.DB
  const data = parsed.data
  const taken = await db.prepare('SELECT id FROM categories WHERE userId = ?1 AND type = ?2 AND name = ?3').bind(userId, data.type, data.name).first()
  if (taken) return c.json({ error: 'This category already exists' }, 409)

  const last = await db.prepare('SELECT MAX(sortOrder) AS n FROM categories WHERE userId = ?1 AND type = ?2').bind(userId, data.type).first<{ n: number | null }>()
  const sortOrder = Number(last?.n ?? -1) + 1
  const id = newId()
  const ts = now()
  await db.prepare(
    'INSERT INTO categories (id, userId, name, type, icon, archived, sortOrder, createdAt, updatedAt) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?7)'
  ).bind(id, userId, data.name, data.type, data.icon, sortOrder, ts).run()
  await syncCategoryNames(db, userId)
  return c.json({ category: { id, ...data, archived: false, sortOrder } }, 201)
})

categoryRoutes.patch('/:id', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const id = c.req.param('id')
  const db = c.env.DB
  const existing = await db.prepare('SELECT * FROM categories WHERE id = ?1 AND userId = ?2').bind(id, userId).first<CategoryRow>()
  if (!existing) return c.json({ error: 'Not found' }, 404)

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  const parsed = categorySchema.safeParse({ ...existing, archived: Boolean(existing.archived), ...(body ?? {}), type: existing.type })
  if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 422)
  const data = parsed.data

  const renamed = data.name !== existing.name
  if (renamed) {
    const taken = await db.prepare('SELECT id FROM categories WHERE userId = ?1 AND type = ?2 AND name = ?3 AND id <> ?4')
      .bind(userId, data.type, data.name, id).first()
    if (taken) return c.json({ error: 'This category already exists' }, 409)
  }

  await db.batch([
    db.prepare('UPDATE categories SET name = ?1, icon = ?2, archived = ?3, sortOrder = ?4, updatedAt = ?5 WHERE id = ?6 AND userId = ?7')
      .bind(data.name, data.icon, data.archived ? 1 : 0, data.sortOrder, now(), id, userId),
    ...(renamed ? [
      db.prepare('UPDATE transactions SET category = ?1 WHERE userId = ?2 AND type = ?3 AND category = ?4').bind(data.name, userId, data.type, existing.name),
      db.prepare('UPDATE recurring_schedules SET category = ?1 WHERE userId = ?2 AND transactionType = ?3 AND category = ?4').bind(data.name, userId, data.type, existing.name),
    ] : []),
  ])

  if (renamed && data.type === 'expense') {
    const settings = await getSettings(db, userId)
    const budgets = Array.isArray(settings.budgets) ? settings.budgets as { category: string }[] : []
    if (budgets.some((b) => b.category === existing.name)) {
      await upsertSettings(db, userId, { budgets: budgets.map((b) => b.category === existing.name ? { ...b, category: data.name } : b) })
    }
  }
  await syncCategoryNames(db, userId)
  return c.json({ category: { id, ...data } })
})

/** Removes an unused category; one with history is hidden instead so past entries keep their label. */
categoryRoutes.delete('/:id', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const id = c.req.param('id')
  const db = c.env.DB
  const category = await db.prepare('SELECT name, type FROM categories WHERE id = ?1 AND userId = ?2').bind(id, userId).first<{ name: string; type: string }>()
  if (!category) return c.json({ error: 'Not found' }, 404)

  const used = await db.prepare('SELECT 1 FROM transactions WHERE userId = ?1 AND type = ?2 AND category = ?3 LIMIT 1')
    .bind(userId, category.type, category.name).first()
  if (used) {
    await db.prepare('UPDATE categories SET archived = 1, updatedAt = ?1 WHERE id = ?2 AND userId = ?3').bind(now(), id, userId).run()
  } else {
    await db.prepare('DELETE FROM categories WHERE id = ?1 AND userId = ?2').bind(id, userId).run()
  }
  await syncCategoryNames(db, userId)
  return c.json({ success: true, archived: Boolean(used) })
})
