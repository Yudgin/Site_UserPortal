// Картка клієнта (/client/380XXXXXXXXX): усе про номер на одній сторінці — заявки, кораблики, профіль, дзвінки
// (хто відповів, резюме ШІ-бота, розшифровка голосової пошти, підсумок оператора, запис розмови), історія з 1С.
// Посилання «картка клієнта» — у кожному повідомленні журналу дзвінків у Telegram-групі (server/callFeed.js).
// Бажання власника 2026-12-02: «ссылку на клиента … чтобы я мог кликнуть и увидеть более расширенную информацию».
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useParams, Link as RouterLink } from 'react-router-dom'
import {
  Box, Container, Paper, Typography, Stack, Chip, Button, IconButton, Alert, CircularProgress, Link, Divider, Tooltip,
} from '@mui/material'
import {
  ArrowBack as BackIcon, Refresh as RefreshIcon, Phone as PhoneIcon, ContentCopy as CopyIcon, PlayArrow as PlayIcon,
  History as HistoryIcon, PhoneInTalk as CallsIcon,
} from '@mui/icons-material'
import { useStaffGate } from '@/hooks/useStaffGate'
import { clientCardApi, type ClientCard, type ClientCardCall, type ClientCardVoicemail } from '@/api/endpoints/clientCard'
import { serviceApi } from '@/api/endpoints/service'

const KYIV_DT = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
const KYIV_D = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric' })
const fmtDT = (iso: string | null) => (iso ? KYIV_DT.format(new Date(iso)) : '')
const fmtD = (iso: string | null) => (iso ? KYIV_D.format(new Date(iso)) : '')
const money = (n: number | null) => (n ? `${n.toLocaleString('uk-UA')} грн` : '')
const CALLS_PAGE = 30

const Section = ({ title, extra, children }: { title: ReactNode; extra?: ReactNode; children: ReactNode }) => (
  <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2 }, mb: 2 }}>
    <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 1 }} gap={1} flexWrap="wrap">
      <Typography variant="h6">{title}</Typography>
      {extra}
    </Stack>
    {children}
  </Paper>
)

const Quote = ({ label, children, italic = false }: { label?: string; children: ReactNode; italic?: boolean }) => (
  <Box sx={{ borderLeft: 3, borderColor: 'divider', pl: 1.5, my: 0.75, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
    {label && <Typography variant="caption" color="text.secondary" display="block">{label}</Typography>}
    <Typography variant="body2" sx={{ fontStyle: italic ? 'italic' : 'normal' }}>{children}</Typography>
  </Box>
)

function VoicemailBlock({ vm }: { vm: ClientCardVoicemail }) {
  if (vm.status === 'pending') return <Typography variant="body2" color="text.secondary">Розшифровка повідомлення ще готується…</Typography>
  if (vm.status === 'empty') {
    return <Typography variant="body2" color="text.secondary">{vm.kind === 'auto' ? 'Людина нічого не сказала — лише автовідповідь оператора зв’язку' : 'У повідомленні немає слів'}</Typography>
  }
  if (vm.status !== 'done') return <Typography variant="body2" color="text.secondary">Розшифрувати повідомлення не вдалося — прослухайте запис</Typography>
  return (
    <>
      {vm.gist && <Quote label="Голосове повідомлення">{`Суть: ${vm.gist}${vm.next ? `\nДалі: ${vm.next}` : ''}`}</Quote>}
      {vm.text && <Quote label={`Дослівно${vm.durationSec ? ` (${Math.round(vm.durationSec)} с)` : ''}`} italic>{vm.text}</Quote>}
    </>
  )
}

function CallRow({ c, audioUrl, busy, error, onPlay }: { c: ClientCardCall; audioUrl?: string; busy: boolean; error?: string; onPlay: () => void }) {
  const where = c.direction === 'out' ? c.who : c.line
  return (
    <Box sx={{ py: 1.25 }}>
      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
        <Typography component="span" sx={{ fontSize: 18, lineHeight: 1 }}>{c.icon}</Typography>
        <Typography fontWeight={600}>{fmtDT(c.at)}</Typography>
        <Typography color="text.secondary">{c.direction === 'out' ? 'Вихідний' : 'Вхідний'}{where ? ` · ${where}` : ''}</Typography>
        {c.callback && <Chip size="small" color="warning" label="Потрібен передзвін" />}
        {c.requestId && (
          <Chip size="small" variant="outlined" clickable component={RouterLink} to={`/service-request/${encodeURIComponent(c.requestId)}`} label="Заявка" />
        )}
      </Stack>
      <Typography sx={{ mt: 0.5 }}>{c.outcome}</Typography>
      {c.path && <Typography variant="body2" color="text.secondary">{c.path}</Typography>}
      {c.summary && <Quote label="Резюме ШІ">{c.summary}</Quote>}
      {c.voicemail && <VoicemailBlock vm={c.voicemail} />}
      {c.note && <Quote label="Підсумок оператора">{c.note}</Quote>}
      {c.recording && (audioUrl
        ? <audio controls autoPlay src={audioUrl} style={{ width: '100%', marginTop: 6 }} />
        : (
          <Button size="small" sx={{ mt: 0.5 }} startIcon={busy ? <CircularProgress size={14} /> : <PlayIcon />} disabled={busy} onClick={onPlay}>
            Прослухати
          </Button>
        ))}
      {error && <Typography variant="body2" color="error">{error}</Typography>}
    </Box>
  )
}

export default function ClientCardPage() {
  const gate = useStaffGate((a) => a.canCalls, 'Доступ лише для власника або оператора дзвінків.')
  const navigate = useNavigate()
  const { phone: param = '' } = useParams()
  const phone = `+${param.replace(/\D/g, '')}`
  const [card, setCard] = useState<ClientCard | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [shown, setShown] = useState(CALLS_PAGE)
  const [audio, setAudio] = useState<Record<string, string>>({})
  const [audioBusy, setAudioBusy] = useState('')
  const [audioError, setAudioError] = useState<Record<string, string>>({})
  const [hist, setHist] = useState<{ Desc: string; Date: string }[] | null>(null)
  const [histLoading, setHistLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  const audioRef = useRef(audio)
  audioRef.current = audio
  const allowed = !gate

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    const r = await clientCardApi.get(phone)
    if (r.ok) setCard(r.card)
    else setError(r.error)
    setLoading(false)
  }, [phone])
  useEffect(() => { if (allowed) load() }, [allowed, load])
  useEffect(() => () => { Object.values(audioRef.current).forEach((u) => URL.revokeObjectURL(u)) }, [])
  useEffect(() => {
    if (card) document.title = `Клієнт ${card.name || card.shown} — RunFerry`
  }, [card])

  if (gate) return gate

  const play = async (gcid: string) => {
    setAudioBusy(gcid)
    setAudioError((e) => ({ ...e, [gcid]: '' }))
    const r = await clientCardApi.recording(gcid)
    if (r.ok) setAudio((a) => ({ ...a, [gcid]: r.url }))
    else setAudioError((e) => ({ ...e, [gcid]: r.error }))
    setAudioBusy('')
  }
  const loadHistory = async () => {
    setHistLoading(true)
    const r = await serviceApi.getRepairHistory(card?.phone || phone) // 1С чекає 380XXXXXXXXX — беремо канонічний номер із картки
    setHist(r.success && r.data ? r.data : [])
    setHistLoading(false)
  }
  const copyPhone = async () => {
    try { await navigator.clipboard.writeText(card?.phone || phone); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* без буфера */ }
  }
  const back = () => (window.history.length > 1 ? navigate(-1) : navigate('/'))

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'background.default' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', p: { xs: 1, sm: 2 }, gap: 1, flexWrap: 'wrap' }}>
        <Stack direction="row" alignItems="center" gap={1}>
          <IconButton onClick={back} aria-label="Назад"><BackIcon /></IconButton>
          <Typography variant="h5">Картка клієнта</Typography>
        </Stack>
        <Stack direction="row" gap={1}>
          <Button startIcon={<CallsIcon />} onClick={() => navigate('/calls')}>Журнал дзвінків</Button>
          <Button startIcon={<RefreshIcon />} onClick={load} disabled={loading}>Оновити</Button>
        </Stack>
      </Box>

      <Container maxWidth="md" sx={{ pb: 6, px: { xs: 1, sm: 2 } }}>
        {loading && !card && <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}><CircularProgress /></Box>}
        {error && <Alert severity="error" sx={{ mb: 2 }} action={<Button color="inherit" size="small" onClick={load}>Ще раз</Button>}>{error}</Alert>}

        {card && (
          <>
            <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2 }, mb: 2 }}>
              <Typography variant="h5" sx={{ wordBreak: 'break-word' }}>{card.name || card.shown}</Typography>
              <Stack direction="row" alignItems="center" gap={1} sx={{ mt: 0.5 }} flexWrap="wrap">
                <Link href={`tel:${card.phone}`} underline="hover" sx={{ fontSize: 18 }}>{card.shown}</Link>
                <Tooltip title={copied ? 'Скопійовано' : 'Копіювати номер'}>
                  <IconButton size="small" onClick={copyPhone} aria-label="Копіювати номер"><CopyIcon fontSize="small" /></IconButton>
                </Tooltip>
                <Button size="small" variant="contained" startIcon={<PhoneIcon />} href={`tel:${card.phone}`}>Подзвонити</Button>
              </Stack>
              {card.line && <Typography sx={{ mt: 1 }}>{card.icon} {card.line}</Typography>}
              {card.profile && (
                <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                  {[card.profile.email, card.profile.google ? 'входить через Google' : '', card.profile.boats ? `кораблик у застосунку: ${card.profile.boats}` : '']
                    .filter(Boolean).join(' · ') || 'Профіль клієнта без контактів'}
                </Typography>
              )}
            </Paper>

            <Section title={`Ремонти${card.requests.length ? ` (${card.requests.length})` : ''}`}>
              {card.requests.length === 0 && <Typography color="text.secondary">Заявок у порталі немає</Typography>}
              {card.requests.map((r, i) => (
                <Box key={r.id}>
                  {i > 0 && <Divider />}
                  <Box component={RouterLink} to={`/service-request/${encodeURIComponent(r.id)}`} sx={{ display: 'block', py: 1, color: 'inherit', textDecoration: 'none', '&:hover': { bgcolor: 'action.hover' } }}>
                    <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
                      <Typography fontWeight={600}>№{r.number || '—'}</Typography>
                      {r.statusUk && <Chip size="small" label={r.statusUk} color={r.status === 'done' ? 'success' : r.status === 'cancelled' ? 'default' : 'primary'} />}
                      {r.stageUk && <Chip size="small" variant="outlined" label={r.stageUk} />}
                      <Typography variant="body2" color="text.secondary">{fmtD(r.createdAt)}</Typography>
                    </Stack>
                    {(r.boat || r.complaint) && <Typography variant="body2">{[r.boat, r.complaint].filter(Boolean).join(' — ')}</Typography>}
                  </Box>
                </Box>
              ))}
            </Section>

            {card.orders.length > 0 && (
              <Section title={`Кораблики (${card.orders.length})`}>
                {card.orders.map((o, i) => (
                  <Box key={o.id}>
                    {i > 0 && <Divider />}
                    <Box component={RouterLink} to={`/boat-orders/${encodeURIComponent(o.id)}`} sx={{ display: 'block', py: 1, color: 'inherit', textDecoration: 'none', '&:hover': { bgcolor: 'action.hover' } }}>
                      <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
                        <Typography fontWeight={600}>Замовлення</Typography>
                        {o.statusUk && <Chip size="small" label={o.statusUk} />}
                        <Typography variant="body2" color="text.secondary">{[fmtD(o.soldAt || o.createdAt), money(o.total), o.serial].filter(Boolean).join(' · ')}</Typography>
                      </Stack>
                    </Box>
                  </Box>
                ))}
              </Section>
            )}

            <Section
              title={`Дзвінки${card.callsLoaded ? ` (${card.totalCalls}${card.firstCallAt ? ` з ${fmtD(card.firstCallAt)}` : ''})` : ''}`}
            >
              {!card.callsLoaded && (
                <Alert severity="warning" action={<Button color="inherit" size="small" onClick={load}>Ще раз</Button>}>
                  АТС не відповіла — дзвінки не завантажено
                </Alert>
              )}
              {card.callsLoaded && card.calls.length === 0 && <Typography color="text.secondary">Дзвінків з цього номера не було</Typography>}
              {card.calls.slice(0, shown).map((c, i) => (
                <Box key={c.gcid}>
                  {i > 0 && <Divider />}
                  <CallRow c={c} audioUrl={audio[c.gcid]} busy={audioBusy === c.gcid} error={audioError[c.gcid]} onPlay={() => play(c.gcid)} />
                </Box>
              ))}
              {card.calls.length > shown && (
                <Button onClick={() => setShown((n) => n + CALLS_PAGE)} sx={{ mt: 1 }}>Показати ще ({card.calls.length - shown})</Button>
              )}
            </Section>

            {card.notes.length > 0 && (
              <Section title="Підсумки оператора без дзвінка">
                {card.notes.map((n, i) => (
                  <Box key={`${n.at}-${i}`} sx={{ py: 0.75 }}>
                    <Typography variant="body2" color="text.secondary">{fmtDT(n.at)}{n.by ? ` · ${n.by}` : ''}</Typography>
                    <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>{n.text}</Typography>
                  </Box>
                ))}
              </Section>
            )}

            <Section
              title="Історія з 1С"
              extra={hist === null && (
                <Button size="small" startIcon={histLoading ? <CircularProgress size={14} /> : <HistoryIcon />} disabled={histLoading} onClick={loadHistory}>
                  Показати
                </Button>
              )}
            >
              {hist === null && <Typography variant="body2" color="text.secondary">Дзвінки, коментарі, SMS, ТТН і продажі з картки клієнта в 1С</Typography>}
              {hist !== null && hist.length === 0 && <Typography color="text.secondary">У 1С історії немає або вона не завантажилась</Typography>}
              {hist?.map((h, i) => (
                <Box key={i} sx={{ py: 0.75 }}>
                  <Typography variant="body2" color="text.secondary">{h.Date}</Typography>
                  <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>{h.Desc}</Typography>
                </Box>
              ))}
            </Section>
          </>
        )}
      </Container>
    </Box>
  )
}
