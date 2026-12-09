// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { applyRuleSet } from './rules'
import { isCalendarDate, isValidTimezone } from './validation'
import { anchorDay, firstDueOnOrAfter, nextRecurringDate } from './recurrence'
import { isExpoPushToken, sendExpoPush } from './expoPush'
import { signJWT, verifyJWT } from './crypto'
import { isRegistrationAllowed } from '../routes/auth'
import { loanStatus } from './loans'

describe('applyRuleSet', () => {
  it('applies category rules case-insensitively, later rules winning', () => {
    const rules = [
      { whenText: 'amazon', thenText: 'Shopping' },
      { whenText: 'Amazon Prime', thenText: 'Subscriptions' },
    ]
    expect(applyRuleSet(rules, 'AMAZON PRIME VIDEO', 'Needs review', []).category).toBe('Subscriptions')
    expect(applyRuleSet(rules, 'Amazon Marketplace', 'Needs review', []).category).toBe('Shopping')
  })

  it('adds tags for tag: rules without changing the category', () => {
    const result = applyRuleSet([{ whenText: 'netflix', thenText: 'tag:Streaming' }], 'Netflix', 'Entertainment', ['family'])
    expect(result).toEqual({ category: 'Entertainment', tags: ['family', 'streaming'] })
  })

  it('leaves non-matching merchants untouched', () => {
    expect(applyRuleSet([{ whenText: 'uber', thenText: 'Transportation' }], 'Swiggy', 'Dining', [])).toEqual({ category: 'Dining', tags: [] })
  })
})

describe('isCalendarDate', () => {
  it('accepts real dates and rejects impossible ones', () => {
    expect(isCalendarDate('2024-02-29')).toBe(true)
    expect(isCalendarDate('2026-02-29')).toBe(false)
    expect(isCalendarDate('2026-02-31')).toBe(false)
    expect(isCalendarDate('2026-13-01')).toBe(false)
    expect(isCalendarDate('26-01-01')).toBe(false)
  })
})

describe('isValidTimezone', () => {
  it('validates IANA names', () => {
    expect(isValidTimezone('Asia/Kolkata')).toBe(true)
    expect(isValidTimezone('Mars/Olympus')).toBe(false)
  })
})

describe('nextRecurringDate', () => {
  it('clamps monthly schedules to the month end and restores the preferred day', () => {
    expect(nextRecurringDate('2026-01-31', 'monthly', 31)).toBe('2026-02-28')
    expect(nextRecurringDate('2026-02-28', 'monthly', 31)).toBe('2026-03-31')
  })

  it('handles weekly, quarterly and annual cadences', () => {
    expect(nextRecurringDate('2026-12-28', 'weekly')).toBe('2027-01-04')
    expect(nextRecurringDate('2026-11-15', 'quarterly', 15)).toBe('2027-02-15')
    expect(nextRecurringDate('2024-02-29', 'annual', 29)).toBe('2025-02-28')
  })
})

describe('verifyJWT', () => {
  const secret = 'test-secret'

  it('round-trips a signed token', async () => {
    const token = await signJWT({ sub: 'u1', email: 'a@b.c', name: 'A' }, secret)
    expect((await verifyJWT(token, secret))?.sub).toBe('u1')
  })

  it('returns null for malformed or tampered tokens instead of throwing', async () => {
    expect(await verifyJWT('a.b.%%%', secret)).toBeNull()
    const token = await signJWT({ sub: 'u1', email: 'a@b.c', name: 'A' }, secret)
    expect(await verifyJWT(token, 'other-secret')).toBeNull()
  })

  it('rejects expired tokens', async () => {
    const token = await signJWT({ sub: 'u1', email: 'a@b.c', name: 'A' }, secret, -10)
    expect(await verifyJWT(token, secret)).toBeNull()
  })
})

describe('isRegistrationAllowed', () => {
  it('is open when no allowlist is configured', () => {
    expect(isRegistrationAllowed('anyone@example.com', undefined)).toBe(true)
    expect(isRegistrationAllowed('anyone@example.com', '  ')).toBe(true)
  })

  it('only admits listed emails, ignoring case and spacing', () => {
    const list = 'me@example.com, Partner@Example.com'
    expect(isRegistrationAllowed('partner@example.com', list)).toBe(true)
    expect(isRegistrationAllowed('stranger@example.com', list)).toBe(false)
  })
})

describe('anchorDay', () => {
  it('keeps quarterly and annual schedules on their start day', () => {
    expect(anchorDay('quarterly', null, '2026-01-31')).toBe(31)
    expect(anchorDay('annual', undefined, '2024-02-29')).toBe(29)
    expect(anchorDay('monthly', 5, '2026-01-31')).toBe(5)
    expect(anchorDay('weekly', null, '2026-01-31')).toBeNull()
  })

  it('stops a 31st quarterly bill from drifting to the 30th', () => {
    const day = anchorDay('quarterly', null, '2026-01-31')
    const apr = nextRecurringDate('2026-01-31', 'quarterly', day)
    expect(apr).toBe('2026-04-30')
    expect(nextRecurringDate(apr, 'quarterly', day)).toBe('2026-07-31')
  })
})

describe('firstDueOnOrAfter', () => {
  it('skips the dates missed while a schedule was paused', () => {
    expect(firstDueOnOrAfter('2026-06-01', 'weekly', null, '2026-09-10')).toBe('2026-09-14')
    expect(firstDueOnOrAfter('2026-06-05', 'monthly', 5, '2026-09-05')).toBe('2026-09-05')
    expect(firstDueOnOrAfter('2026-12-01', 'monthly', 1, '2026-09-05')).toBe('2026-12-01')
  })
})

describe('expo push', () => {
  it('accepts only Expo push tokens', () => {
    expect(isExpoPushToken('ExponentPushToken[abcdefghij12345]')).toBe(true)
    expect(isExpoPushToken('https://attacker.example')).toBe(false)
  })

  it('reports delivered, failed and unregistered phones', async () => {
    const fetcher = async () => new Response(JSON.stringify({ data: [
      { status: 'ok' }, { status: 'error', details: { error: 'DeviceNotRegistered' } }, { status: 'error', details: { error: 'MessageRateExceeded' } },
    ] }))
    const result = await sendExpoPush(['a', 'b', 'c'], { title: 't', body: 'b', url: '/', tag: 'x' }, fetcher as typeof fetch)
    expect(result).toEqual({ sent: 1, failed: 1, gone: ['b'] })
  })
})

describe('loanStatus', () => {
  const lent = (date: string, amount: number) => ({ date, kind: 'principal' as const, principal: amount, interest: 0 })
  const paid = (date: string, principal: number, interest: number) => ({ date, kind: 'payment' as const, principal, interest })
  const twoPer100 = { rateType: 'monthly' as const, rate: 2 }

  it('charges ₹2 per ₹100 a month as simple interest', () => {
    const status = loanStatus(twoPer100, [lent('2026-01-01', 150000)], '2026-01-31')
    expect(status).toMatchObject({ outstanding: 150000, interestDue: 3000, payoff: 153000, perMonth: 3000 })
  })

  it('works interest out on the lower amount after part of it comes back', () => {
    const entries = [lent('2026-01-01', 150000), paid('2026-01-31', 7000, 3000)]
    expect(loanStatus(twoPer100, entries, '2026-01-31')).toMatchObject({ outstanding: 143000, interestDue: 0, returned: 7000, interestPaid: 3000 })
    expect(loanStatus(twoPer100, entries, '2026-03-02').interestDue).toBe(2860)
  })

  it('adds interest on money given later only from that day', () => {
    const status = loanStatus(twoPer100, [lent('2026-01-01', 50000), lent('2026-01-16', 50000)], '2026-01-31')
    expect(status).toMatchObject({ given: 100000, outstanding: 100000, interestDue: 1500 })
  })

  it('uses a yearly rate for a gold loan', () => {
    const status = loanStatus({ rateType: 'yearly', rate: 9 }, [lent('2026-01-01', 100000)], '2027-01-01')
    expect(status).toMatchObject({ interestDue: 9000, perMonth: 750, payoff: 109000 })
  })

  it('charges nothing on a hand loan without interest', () => {
    const status = loanStatus({ rateType: 'none', rate: 0 }, [lent('2026-01-01', 5000), paid('2026-02-01', 2000, 0)], '2026-06-01')
    expect(status).toMatchObject({ outstanding: 3000, interestDue: 0, payoff: 3000 })
  })

  it('clears everything once settled', () => {
    const entries = [lent('2026-01-01', 50000), { date: '2026-02-01', kind: 'writeoff' as const, principal: 50000, interest: 1033.33 }]
    expect(loanStatus(twoPer100, entries, '2026-05-01')).toMatchObject({ outstanding: 0, payoff: 0, returned: 0 })
  })

  it('shows interest paid ahead as a negative amount due', () => {
    const status = loanStatus(twoPer100, [lent('2026-01-01', 10000), paid('2026-01-01', 0, 400)], '2026-01-31')
    expect(status.interestDue).toBe(-200)
    expect(loanStatus(twoPer100, [lent('2026-01-01', 10000), paid('2026-01-01', 0, 400)], '2026-01-16').interestDue).toBe(-300)
  })
})
