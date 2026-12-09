export type Cursor = [date: string, createdAt: string, id: string]

export function encodeCursor(row: { date: string; createdAt: string; id: string }): string {
  return btoa(JSON.stringify([row.date, row.createdAt, row.id]))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

export function decodeCursor(value: string): Cursor | null {
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4)
    const parsed = JSON.parse(atob(padded))
    return Array.isArray(parsed) && parsed.length === 3 && parsed.every((v) => typeof v === 'string')
      ? parsed as Cursor
      : null
  } catch {
    return null
  }
}

export const AFTER_CURSOR = '(date < ? OR (date = ? AND createdAt < ?) OR (date = ? AND createdAt = ? AND id < ?))'

export function cursorValues([date, createdAt, id]: Cursor): string[] {
  return [date, date, createdAt, date, createdAt, id]
}
