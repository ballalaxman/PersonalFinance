import type { PushMessage } from './reminderPlan'

const EXPO_SEND_URL = 'https://exp.host/--/api/v2/push/send'

export function isExpoPushToken(token: string): boolean {
  return /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,200}\]$/.test(token)
}

export interface ExpoSendResult { sent: number; failed: number; gone: string[] }

interface Ticket { status: 'ok' | 'error'; details?: { error?: string } }

export async function sendExpoPush(tokens: string[], message: PushMessage, fetcher: typeof fetch = fetch): Promise<ExpoSendResult> {
  const result: ExpoSendResult = { sent: 0, failed: 0, gone: [] }
  if (!tokens.length) return result

  const res = await fetcher(EXPO_SEND_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(tokens.map((to) => ({
      to,
      title: message.title,
      body: message.body,
      data: { url: message.url },
      sound: 'default',
      channelId: 'reminders',
    }))),
  })
  if (!res.ok) return { ...result, failed: tokens.length }

  const { data } = await res.json() as { data?: Ticket[] }
  tokens.forEach((token, i) => {
    const ticket = data?.[i]
    if (ticket?.status === 'ok') result.sent++
    else if (ticket?.details?.error === 'DeviceNotRegistered') result.gone.push(token)
    else result.failed++
  })
  return result
}
