// Картка клієнта (/client/380…): усе про номер одним запитом до backend (server/clientCard.js) і запис розмови
// для прослуховування. Доступ — власник і оператор дзвінків.
import axios from 'axios'
import { auth } from '@/api/firebase'

const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || 'http://localhost:3002'
const authHeaders = async (): Promise<Record<string, string>> => {
  const t = await auth?.currentUser?.getIdToken?.()
  return t ? { Authorization: `Bearer ${t}` } : {}
}

export interface ClientCardRequest {
  id: string
  number: string | null
  status: string | null
  statusUk: string
  stage: string | null
  stageUk: string
  boat: string | null
  complaint: string | null
  clientName: string | null
  createdAt: string | null
  updatedAt: string | null
  waybill: string | null
  returnTtn: string | null
}

export interface ClientCardOrder {
  id: string
  status: string | null
  statusUk: string
  total: number | null
  soldAt: string | null
  createdAt: string | null
  serial: string | null
  clientName: string | null
}

export interface ClientCardVoicemail {
  status: string | null
  text: string | null
  durationSec: number | null
  gist: string | null
  next: string | null
  kind: string | null
}

export interface ClientCardCall {
  gcid: string
  at: string
  direction: 'in' | 'out'
  kind: string
  icon: string
  outcome: string
  path: string
  who: string
  line: string | null
  billSec: number
  waitSec: number
  recording: boolean
  summary: string | null
  callback: boolean
  voicemail: ClientCardVoicemail | null
  note: string | null
  requestId: string | null
}

export interface ClientCard {
  phone: string
  shown: string
  name: string | null
  line: string | null
  icon: string
  profile: { name: string | null; email: string | null; google: boolean; boats: number; chats: number; updatedAt: string | null } | null
  requests: ClientCardRequest[]
  orders: ClientCardOrder[]
  calls: ClientCardCall[]
  callsLoaded: boolean
  totalCalls: number
  firstCallAt: string | null
  notes: { at: string | null; text: string; by: string | null }[]
}

type Fail = { ok: false; error: string; status?: number }
const failOf = (e: any, fallback: string): Fail => ({
  ok: false,
  status: e?.response?.status,
  error: e?.response?.data?.error?.message || e?.message || fallback,
})

export const clientCardApi = {
  get: async (phone: string): Promise<{ ok: true; card: ClientCard } | Fail> => {
    try {
      const { data } = await axios.post(`${BACKEND_URL}/api/clients/card`, { phone }, { headers: await authHeaders(), timeout: 40000 })
      if (data?.success) return { ok: true, card: data.data as ClientCard }
      return { ok: false, error: data?.error?.message || 'Помилка' }
    } catch (e: any) {
      return failOf(e, 'Не вдалося завантажити картку клієнта')
    }
  },
  // Запис розмови → blob: URL для <audio> (заголовок авторизації в src аудіо не передати).
  recording: async (gcid: string): Promise<{ ok: true; url: string } | Fail> => {
    try {
      const r = await axios.get(`${BACKEND_URL}/api/clients/recording/${encodeURIComponent(gcid)}`, {
        headers: await authHeaders(), responseType: 'blob', timeout: 90000,
      })
      return { ok: true, url: URL.createObjectURL(r.data as Blob) }
    } catch (e: any) {
      // помилка приходить теж як blob — дістаємо текст повідомлення
      let message = ''
      try { message = JSON.parse(await (e?.response?.data as Blob).text())?.error?.message || '' } catch { /* не JSON */ }
      return { ok: false, status: e?.response?.status, error: message || e?.message || 'Не вдалося завантажити запис' }
    }
  },
}

export default clientCardApi
