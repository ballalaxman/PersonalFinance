import { Hono } from 'hono'
import type { Env } from '../index'
import { AFTER_CURSOR, cursorValues, decodeCursor, encodeCursor } from '../utils/cursor'
import { isCalendarDate } from '../utils/validation'

export const activityRoutes = new Hono<{ Bindings: Env }>()

const TYPES = ['expense', 'income', 'investment', 'transfer']

interface Part { conditions: string[]; values: unknown[]; included: boolean }

function part(userId: string): Part {
  return { conditions: ['userId = ?'], values: [userId], included: true }
}

function where(p: Part): string {
  return p.conditions.join(' AND ')
}

const LOAN_MOVES =
  'SELECT e.id, e.userId, e.date, e.createdAt, e.principal + e.interest AS amount, e.accountId, e.note, e.loanId, l.name AS loanName, ' +
  "CASE WHEN (l.direction = 'lent' AND e.kind = 'principal') OR (l.direction = 'borrowed' AND e.kind = 'payment') THEN 'out' ELSE 'in' END AS flow " +
  "FROM loan_entries e JOIN loans l ON l.id = e.loanId WHERE e.accountId IS NOT NULL AND e.kind <> 'writeoff'"

/** Transactions, transfers and loan money through accounts in one newest-first list, with totals for the filtered transactions. */
activityRoutes.get('/', async (c) => {
  const { id: userId } = c.get('user' as never) as { id: string }
  const db = c.env.DB
  const q = (key: string) => c.req.query(key)?.trim() || undefined

  const requested = Number(q('limit') ?? 50)
  const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.trunc(requested))) : 50
  const cursorValue = q('cursor')
  const cursor = cursorValue ? decodeCursor(cursorValue) : null
  if (cursorValue && !cursor) return c.json({ error: 'Invalid cursor' }, 400)

  const startDate = q('startDate')
  const endDate = q('endDate')
  if ((startDate && !isCalendarDate(startDate)) || (endDate && !isCalendarDate(endDate))) return c.json({ error: 'Invalid date range' }, 400)
  const type = q('type')
  if (type && !TYPES.includes(type)) return c.json({ error: 'Invalid type' }, 400)

  const tx = part(userId)
  const tr = part(userId)
  const ln = part(userId)
  const both = (sql: string, value: unknown) => {
    for (const p of [tx, tr, ln]) { p.conditions.push(sql); p.values.push(value) }
  }
  if (startDate) both('date >= ?', startDate)
  if (endDate) both('date <= ?', endDate)

  const accountId = q('accountId')
  if (accountId) {
    const account = await db.prepare('SELECT name FROM accounts WHERE id = ?1 AND userId = ?2').bind(accountId, userId).first<{ name: string }>()
    if (!account) return c.json({ error: 'Account not found' }, 404)
    tx.conditions.push('account = ?'); tx.values.push(account.name)
    tr.conditions.push('(fromAccountId = ? OR toAccountId = ?)'); tr.values.push(accountId, accountId)
    ln.conditions.push('accountId = ?'); ln.values.push(accountId)
  }

  const category = q('category')
  if (category) { tx.conditions.push('category = ?'); tx.values.push(category); tr.included = false; ln.included = false }
  if (type) ln.included = false
  if (type === 'transfer') tx.included = false
  else if (type) { tx.conditions.push('type = ?'); tx.values.push(type); tr.included = false }

  const search = q('search')
  if (search) {
    const pattern = `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
    tx.conditions.push("(merchant LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')"); tx.values.push(pattern, pattern)
    tr.conditions.push("note LIKE ? ESCAPE '\\'"); tr.values.push(pattern)
    ln.conditions.push("(loanName LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')"); ln.values.push(pattern, pattern)
  }

  const selects: string[] = []
  const values: unknown[] = []
  if (tx.included) {
    selects.push(`SELECT 'transaction' AS kind, id, date, createdAt, merchant, category, amount, type, account, NULL AS fromAccountId, NULL AS toAccountId, NULL AS note, NULL AS loanId FROM transactions WHERE ${where(tx)}`)
    values.push(...tx.values)
  }
  if (tr.included) {
    selects.push(`SELECT 'transfer' AS kind, id, date, createdAt, NULL AS merchant, NULL AS category, amount, 'transfer' AS type, NULL AS account, fromAccountId, toAccountId, note, NULL AS loanId FROM transfers WHERE ${where(tr)}`)
    values.push(...tr.values)
  }
  if (ln.included) {
    selects.push(
      "SELECT 'loan' AS kind, id, date, createdAt, loanName AS merchant, NULL AS category, amount, 'loan' AS type, NULL AS account, " +
      "CASE WHEN flow = 'out' THEN accountId END AS fromAccountId, CASE WHEN flow = 'in' THEN accountId END AS toAccountId, note, loanId " +
      `FROM (${LOAN_MOVES}) WHERE ${where(ln)}`
    )
    values.push(...ln.values)
  }

  const outer = cursor ? `WHERE ${AFTER_CURSOR}` : ''
  if (cursor) values.push(...cursorValues(cursor))
  values.push(limit + 1)

  const [rows, totals] = await Promise.all([
    db.prepare(`SELECT * FROM (${selects.join(' UNION ALL ')}) ${outer} ORDER BY date DESC, createdAt DESC, id DESC LIMIT ?`)
      .bind(...values).all<Record<string, unknown>>(),
    tx.included
      ? db.prepare(
        "SELECT COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income, " +
        "COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense, " +
        "COALESCE(SUM(CASE WHEN type = 'investment' THEN amount ELSE 0 END), 0) AS investment " +
        `FROM transactions WHERE ${where(tx)}`
      ).bind(...tx.values).first<{ income: number; expense: number; investment: number }>()
      : Promise.resolve(null),
  ])

  const results = rows.results ?? []
  const hasMore = results.length > limit
  const page = results.slice(0, limit).map((row) => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)))
  const last = page[page.length - 1] as { date: string; createdAt: string; id: string } | undefined

  return c.json({
    items: page,
    nextCursor: hasMore && last ? encodeCursor(last) : null,
    totals: {
      income: Number(totals?.income ?? 0),
      expense: Number(totals?.expense ?? 0),
      investment: Number(totals?.investment ?? 0),
    },
  })
})
