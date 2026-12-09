import type { D1Database } from '@cloudflare/workers-types'
import { getSettings, upsertSettings } from './settings'
import { newId, now } from './id'

export type CategoryType = 'expense' | 'income' | 'investment'
export type AccountKind = 'bank' | 'card' | 'cash'

export const DEFAULT_CATEGORIES: Record<CategoryType, [string, string][]> = {
  expense: [
    ['Food & Dining', 'utensils'],
    ['Groceries', 'shopping-cart'],
    ['Shopping', 'shopping-bag'],
    ['Rent', 'home'],
    ['Bills & Utilities', 'zap'],
    ['Mobile & Internet', 'smartphone'],
    ['Fuel', 'fuel'],
    ['Transport', 'car'],
    ['Travel', 'plane'],
    ['Health', 'heart-pulse'],
    ['Entertainment', 'clapperboard'],
    ['Subscriptions', 'repeat'],
    ['Education', 'graduation-cap'],
    ['Personal Care', 'sparkles'],
    ['EMI & Loans', 'landmark'],
    ['Insurance', 'shield'],
    ['Gifts & Donations', 'gift'],
    ['Family', 'users'],
    ['Others', 'circle'],
  ],
  income: [
    ['Salary', 'briefcase'],
    ['Interest', 'percent'],
    ['Refunds & Cashback', 'rotate-ccw'],
    ['Freelance', 'laptop'],
    ['Others', 'circle'],
  ],
  investment: [
    ['Mutual Funds', 'trending-up'],
    ['Stocks', 'chart-line'],
    ['Fixed Deposit', 'lock'],
    ['Chit Fund', 'handshake'],
    ['PPF', 'piggy-bank'],
    ['EPF', 'building'],
    ['Gold', 'coins'],
    ['Others', 'circle'],
  ],
}

const LEGACY_ICONS: Record<string, string> = {
  Housing: 'home', Dining: 'utensils', Transportation: 'car', Utilities: 'zap', Income: 'briefcase',
  'Mutual Fund SIP': 'trending-up', Bonds: 'file-text', 'Investment Income': 'percent', 'Other Investment': 'circle', Other: 'circle',
}

export function guessAccountKind(name: string): AccountKind {
  const lower = name.toLowerCase()
  if (lower.includes('cash')) return 'cash'
  if (/card|visa|credit|master|amex|rupay/.test(lower)) return 'card'
  return 'bank'
}

export async function ensureAccounts(db: D1Database, userId: string): Promise<void> {
  const existing = await db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE userId = ?1').bind(userId).first<{ n: number }>()
  if (Number(existing?.n ?? 0) > 0) return

  const settings = await getSettings(db, userId)
  const used = await db.prepare('SELECT DISTINCT account AS name FROM transactions WHERE userId = ?1').bind(userId).all<{ name: string }>()
  const fromSettings = Array.isArray(settings.accounts) ? settings.accounts.filter((a): a is string => typeof a === 'string') : []
  const names = [...new Set([...fromSettings, ...(used.results ?? []).map((r) => r.name)])].filter(Boolean)
  if (!names.length) names.push('Cash')

  const ts = now()
  await db.batch(names.map((name, i) => db.prepare(
    'INSERT OR IGNORE INTO accounts (id, userId, name, kind, openingBalance, archived, sortOrder, createdAt, updatedAt) VALUES (?1, ?2, ?3, ?4, 0, 0, ?5, ?6, ?6)'
  ).bind(newId(), userId, name, guessAccountKind(name), i, ts)))
}

export async function ensureCategories(db: D1Database, userId: string): Promise<void> {
  const existing = await db.prepare('SELECT COUNT(*) AS n FROM categories WHERE userId = ?1').bind(userId).first<{ n: number }>()
  if (Number(existing?.n ?? 0) > 0) return

  const rows: { name: string; type: CategoryType; icon: string }[] = []
  for (const type of Object.keys(DEFAULT_CATEGORIES) as CategoryType[]) {
    for (const [name, icon] of DEFAULT_CATEGORIES[type]) rows.push({ name, type, icon })
  }
  const used = await db.prepare(
    "SELECT DISTINCT type, category AS name FROM transactions WHERE userId = ?1 AND category <> 'Needs review'"
  ).bind(userId).all<{ type: CategoryType; name: string }>()
  for (const { type, name } of used.results ?? []) {
    if (!rows.some((r) => r.type === type && r.name === name)) rows.push({ name, type, icon: LEGACY_ICONS[name] ?? 'circle' })
  }

  const ts = now()
  await db.batch(rows.map((row, i) => db.prepare(
    'INSERT OR IGNORE INTO categories (id, userId, name, type, icon, archived, sortOrder, createdAt, updatedAt) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?7)'
  ).bind(newId(), userId, row.name, row.type, row.icon, i, ts)))
  await syncCategoryNames(db, userId)
}

/** Keeps the web app's plain name lists in step with the typed tables. */
export async function syncAccountNames(db: D1Database, userId: string): Promise<void> {
  const rows = await db.prepare('SELECT name FROM accounts WHERE userId = ?1 AND archived = 0 ORDER BY sortOrder, createdAt')
    .bind(userId).all<{ name: string }>()
  await upsertSettings(db, userId, { accounts: (rows.results ?? []).map((r) => r.name) })
}

export async function syncCategoryNames(db: D1Database, userId: string): Promise<void> {
  const rows = await db.prepare('SELECT DISTINCT name FROM categories WHERE userId = ?1 AND archived = 0 ORDER BY type, sortOrder, createdAt')
    .bind(userId).all<{ name: string }>()
  await upsertSettings(db, userId, { categories: [...new Set((rows.results ?? []).map((r) => r.name))] })
}
