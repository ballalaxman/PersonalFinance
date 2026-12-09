import { Hono } from 'hono'
import { z } from 'zod'
import type { Env } from '../index'
import { hashPassword, verifyPassword, signJWT } from '../utils/crypto'
import { initEmptyState } from '../utils/settings'
import { newId, now } from '../utils/id'
import { requireAuth } from '../middleware/auth'

export const authRoutes = new Hono<{ Bindings: Env }>()
authRoutes.use('/me', requireAuth)
authRoutes.use('/refresh', requireAuth)

const WEB_SESSION = 60 * 60 * 24 * 7
const MOBILE_SESSION = 60 * 60 * 24 * 60

/** Phones stay signed in longer and lock with the device's own biometrics instead. */
function sessionToken(user: { id: string; email: string; name: string }, client: 'mobile' | undefined, secret: string) {
  return signJWT(
    { sub: user.id, email: user.email, name: user.name, ...(client ? { client } : {}) },
    secret,
    client === 'mobile' ? MOBILE_SESSION : WEB_SESSION,
  )
}

// ─── Validation schemas ──────────────────────────────────────────────────────

const registerSchema = z.object({
  name: z.string().min(1).max(100).trim(),
  email: z.string().email().toLowerCase().trim(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
})

const loginSchema = z.object({
  email: z.string().email().toLowerCase().trim(),
  password: z.string().min(1),
  client: z.enum(['web', 'mobile']).optional(),
})

/**
 * When ALLOWED_EMAILS is set (comma-separated), only those addresses may
 * register. Unset keeps registration open, e.g. for local development.
 */
export function isRegistrationAllowed(email: string, allowList: string | undefined): boolean {
  if (!allowList?.trim()) return true
  return allowList.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean).includes(email.toLowerCase())
}

// ─── POST /api/auth/register ─────────────────────────────────────────────────

authRoutes.post('/register', async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400)
  }

  const parsed = registerSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 422)
  }

  const { name, email, password } = parsed.data
  const db = c.env.DB

  if (!isRegistrationAllowed(email, c.env.ALLOWED_EMAILS)) {
    return c.json({ error: 'Registration is restricted for this FinTrack instance' }, 403)
  }

  // Check for existing account — use same error message to prevent email enumeration
  const existing = await db
    .prepare('SELECT id FROM users WHERE email = ?1')
    .bind(email)
    .first<{ id: string }>()

  if (existing) {
    return c.json({ error: 'An account with this email already exists' }, 409)
  }

  const id = newId()
  const passwordHash = await hashPassword(password)
  const createdAt = now()

  try {
    await db
      .prepare('INSERT INTO users (id, email, name, passwordHash, createdAt) VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(id, email, name, passwordHash, createdAt)
      .run()
  } catch (error) {
    // Two concurrent sign-ups with the same email: the UNIQUE constraint wins.
    if (String(error).toLowerCase().includes('unique')) {
      return c.json({ error: 'An account with this email already exists' }, 409)
    }
    throw error
  }

  // Seed default settings for the new user
  await initEmptyState(db, id)

  const secret = c.env.JWT_SECRET
  if (!secret) return c.json({ error: 'Server configuration error' }, 500)

  const token = await signJWT({ sub: id, email, name }, secret)

  return c.json({
    token,
    user: { id, email, name, createdAt },
  }, 201)
})

// ─── POST /api/auth/login ────────────────────────────────────────────────────

authRoutes.post('/login', async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400)
  }

  const parsed = loginSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Invalid email or password' }, 401)
  }

  const { email, password } = parsed.data
  const db = c.env.DB

  const user = await db
    .prepare('SELECT id, email, name, passwordHash, createdAt FROM users WHERE email = ?1')
    .bind(email)
    .first<{ id: string; email: string; name: string; passwordHash: string; createdAt: string }>()

  // Always run verifyPassword even on missing user to prevent timing attacks
  const dummyHash = 'pbkdf2:100000:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
  const isValid = user
    ? await verifyPassword(password, user.passwordHash)
    : await verifyPassword(password, dummyHash).then(() => false)

  if (!user || !isValid) {
    return c.json({ error: 'Invalid email or password' }, 401)
  }

  const secret = c.env.JWT_SECRET
  if (!secret) return c.json({ error: 'Server configuration error' }, 500)

  const token = await sessionToken(user, parsed.data.client === 'mobile' ? 'mobile' : undefined, secret)

  return c.json({
    token,
    user: { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt },
  })
})

// ─── GET /api/auth/me ────────────────────────────────────────────────────────
// Lightweight token-check endpoint — returns the current user from the JWT.
// The requireAuth middleware (applied in index.ts) handles verification.

authRoutes.get('/me', async (c) => {
  // user is injected by requireAuth middleware
  const user = c.get('user' as never) as { id: string; email: string; name: string } | undefined
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  return c.json({ user })
})

// ─── POST /api/auth/refresh ──────────────────────────────────────────────────

authRoutes.post('/refresh', async (c) => {
  const user = c.get('user' as never) as { id: string; email: string; name: string; client?: 'mobile' } | undefined
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  const row = await c.env.DB.prepare('SELECT id, email, name, createdAt FROM users WHERE id = ?1')
    .bind(user.id).first<{ id: string; email: string; name: string; createdAt: string }>()
  if (!row) return c.json({ error: 'Unauthorized' }, 401)
  const token = await sessionToken(row, user.client, c.env.JWT_SECRET)
  return c.json({ token, user: row })
})
