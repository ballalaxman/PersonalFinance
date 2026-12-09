export type RateType = 'none' | 'monthly' | 'yearly'
export type LoanEntryKind = 'principal' | 'payment' | 'writeoff'

export interface LoanTerms { rateType: RateType; rate: number }

export interface LoanEntryAmounts {
  date: string
  kind: LoanEntryKind
  principal: number
  interest: number
  createdAt?: string
}

export interface LoanStatus {
  given: number
  returned: number
  outstanding: number
  interestAccrued: number
  interestPaid: number
  interestDue: number
  payoff: number
  perMonth: number
}

const round2 = (n: number) => Math.round(n * 100) / 100

function days(from: string, to: string): number {
  return Math.max(0, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000))
}

/** Simple interest per day: "per ₹100 a month" counts a month as 30 days; a yearly rate uses 365. */
export function dailyRate(terms: LoanTerms): number {
  if (terms.rateType === 'monthly') return terms.rate / 100 / 30
  if (terms.rateType === 'yearly') return terms.rate / 100 / 365
  return 0
}

export function monthlyInterest(terms: LoanTerms, amount: number): number {
  if (terms.rateType === 'monthly') return round2(amount * terms.rate / 100)
  if (terms.rateType === 'yearly') return round2(amount * terms.rate / 1200)
  return 0
}

export function loanStatus(terms: LoanTerms, entries: LoanEntryAmounts[], asOf: string): LoanStatus {
  const sorted = [...entries].sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
  const perDay = dailyRate(terms)
  let outstanding = 0
  let accrued = 0
  let settledInterest = 0
  let paid = 0
  let given = 0
  let returned = 0
  let from: string | null = null

  for (const entry of sorted) {
    if (from && entry.date > from) {
      accrued += outstanding * perDay * days(from, entry.date < asOf ? entry.date : asOf)
    }
    if (!from || entry.date > from) from = entry.date
    if (entry.kind === 'principal') {
      outstanding += entry.principal
      given += entry.principal
    } else {
      outstanding -= entry.principal
      settledInterest += entry.interest
      if (entry.kind === 'payment') {
        returned += entry.principal
        paid += entry.interest
      }
    }
  }
  if (from && asOf > from) accrued += outstanding * perDay * days(from, asOf)

  const left = Math.max(0, round2(outstanding))
  const due = round2(accrued - settledInterest)
  return {
    given: round2(given),
    returned: round2(returned),
    outstanding: left,
    interestAccrued: round2(accrued),
    interestPaid: round2(paid),
    interestDue: due,
    payoff: round2(left + Math.max(0, due)),
    perMonth: monthlyInterest(terms, left),
  }
}
