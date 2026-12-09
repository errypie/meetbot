// Клиент meetbot API (см. ../openapi.yaml). Все времена от сервера — ISO в UTC.

export interface Person { email: string; name: string; response?: string }
export interface Me { email: string; name?: string; fake: boolean; working_hours?: WorkingHours }
export interface OnlineLink { url: string; kind: 'jazz' | 'teams' | 'zoom' | 'webex'; label: string }
export interface DirectoryPerson extends Person { title?: string; department?: string; source?: 'contacts' | 'outlook' | 'address' }

export interface CalEvent {
  id: string | null
  subject: string
  start: string
  end: string
  all_day: boolean
  location: string
  organizer: string
  organizer_name: string
  my_response: string
  free_busy: string
  cancelled: boolean
  is_meeting: boolean
  type: string
  recurring: boolean
  categories: string[]
  private: boolean
  /** Ссылка на видеовстречу (Jazz первым); location тогда без длинного адреса, исходное место — location_raw */
  online?: OnlineLink | null
  location_raw?: string
  /** Категория meetbot по правилам и её цвет */
  category?: string | null
  color?: string | null
  /** Встреча из календаря коллеги (адрес владельца): ответить на неё нельзя, только посмотреть */
  owner?: string
  /** Напоминание за N минут до начала (null — без напоминания) */
  reminder?: number | null
}

export interface Attachment { id: string; name: string; size: number; content_type: string }
export interface Recurrence { freq: 'daily' | 'weekly' | 'monthly'; interval?: number; count?: number; until?: string; weekdays?: number[] }

export interface EventDetail extends CalEvent {
  body: string
  /** Описание в виде Outlook для iframe srcdoc, картинки из интернета включены */
  doc: string | null
  blocked: number
  attachments?: Attachment[]
  required: Person[]
  optional: Person[]
  rooms: Person[]
  series_id: string | null
}

export interface WorkingHours {
  days: number[]
  start: string
  end: string
  periods: { days: number[]; start: string; end: string }[]
  utc_offset: number
  source?: 'outlook' | 'settings'
  outlook_missing?: boolean
}

export interface PersonBusy { blocks?: BusyBlock[]; error?: string; working_hours?: WorkingHours | null; work?: Slot[] }

export interface Conflict { id: string | null; subject: string; start: string; end: string }
export interface Slot { start: string; end: string }
export interface BusyBlock { start: string; end: string; busy_type: string; subject?: string; location?: string }

export type InviteStatus = 'new' | 'seen' | 'done'

export interface Invite {
  id: number
  status: InviteStatus
  kind: 'request' | 'cancel'
  subject: string
  sender: string
  sender_name: string
  received_at: string
  body: string
  start?: string
  end?: string
  all_day?: boolean
  location?: string
  organizer?: string
  organizer_name?: string
  calendar_id?: string | null
  my_response?: string
  allow_new_time?: boolean
  recurring?: boolean
  required: Person[]
  optional: Person[]
  conflicts: Conflict[] | null
  answered?: {
    answer: Answer
    at: string
    message: string | null
    proposed_start: string | null
    proposed_end: string | null
    by?: 'me' | 'auto'
    /** false — принято без отправки ответа организатору */
    sent?: boolean
  } | null
  online?: OnlineLink | null
  category?: string | null
  category_color?: string | null
  category_reason?: string | null
  decision?: Decision | null
  auto_error?: string
}

export interface Decision {
  answer: Answer
  send?: boolean
  proposed: Slot | null
  message: string
  auto: boolean
  reason: string
}

export interface Category {
  name: string
  color: string
  outlook: string[]
  words: string[]
  organizers: string[]
  prompt: string
  when_free: '' | 'accept' | 'accept_silent' | 'tentative'
  when_busy: '' | 'accept_silent' | 'tentative' | 'decline' | 'propose'
  mode: 'suggest' | 'auto'
  message: string
}

/** Встреча на странице категорий: куда попадает по черновику правил */
export interface CategoryItem {
  kind: 'invite' | 'event'
  invite_id: number | null
  event_id: string | null
  subject: string
  start: string
  end: string
  organizer: string
  organizer_name: string
  categories: string[]
  answered: boolean | null
  model_category: string | null
  all_day?: boolean
  mine?: boolean
  /** номер категории в черновике, который забирает встречу */
  category: number | null
  why: string
  /** категории ниже по списку, которым встреча тоже подходит */
  also: { index: number; why: string }[]
}
export type RuleCounts = Record<'outlook' | 'organizers' | 'words', Record<string, number>>
export interface CategoryPreview {
  days: number
  items: CategoryItem[]
  counts: RuleCounts[]
  outlook: { value: string; count: number }[]
  organizers: { email: string; name: string; count: number }[]
  variables: { name: string; title: string }[]
}
export interface CategoryTest {
  kind: 'invite' | 'event'
  subject: string
  start: string
  end: string
  organizer_name: string
  category: number | null
  why: string
  by: 'rules' | 'model' | 'none'
  llm_prompt: string | null
  llm_error: string
  busy: boolean | null
  conflicts: { subject: string; start: string; end: string }[]
  decision: { answer: Answer; send: boolean; proposed: Slot | null; message: string; auto: boolean; reason: string } | null
  auto_reply: boolean
}

export type Answer = 'accept' | 'tentative' | 'decline'
export type FreeBusy = 'Free' | 'Tentative' | 'Busy' | 'OOF' | 'WorkingElsewhere'

export interface NewMeeting {
  subject: string
  start: string
  end: string
  attendees: string[]
  optional?: string[]
  room?: string
  location?: string
  body?: string
  /** Видеовстреча Jazz: моя ссылка из настроек попадёт в место и текст */
  online?: boolean
  all_day?: boolean
  free_busy?: FreeBusy
  private?: boolean
  reminder?: number | null
  categories?: string[]
  recurrence?: Recurrence | null
}

export interface EventPatch extends Partial<NewMeeting> {
  id: string
  scope?: 'occurrence' | 'series'
}

export interface ParsedLLM {
  used_llm: boolean
  subject?: string
  duration?: number
  attendees?: string[]
  optional?: string[]
  from_date?: string
  days?: number
  all_day?: boolean
  online?: boolean
  body?: string
  recurrence?: Recurrence | null
}

export interface InviteDetail extends Invite {
  attendees_busy: { email: string; name?: string; error: string | null; conflicts: BusyBlock[] }[]
  free_slots: Slot[]
}

/** Встроенный клиент GigaCode: вход по ссылке в браузере, дальше токен обновляется сам. */
export interface LLMCheck {
  state: 'ready' | 'needs_login' | 'not_configured' | 'error' | 'idle'
  ready: boolean
  reachable: boolean
  base: string | null
  login: string | null
  model: string | null
  models: string[] | null
  /** каталог моделей контура; label — понятное имя, если контур его прислал */
  model_list?: { id: string; label: string }[] | null
  login_url: string | null
  seconds_left: number | null
  error: string | null
  hint: string | null
  latency_ms?: number
}

export interface Health {
  exchange: {
    state: 'ok' | 'connecting' | 'error' | 'not_configured'
    fake: boolean
    server: string | null
    email: string | null
    polling: boolean
    last_poll: string | null
    last_ok: string | null
    error: string | null
    hint: string | null
  }
  llm: LLMCheck
  invites: Record<string, number>
  errors_24h: Record<string, number>
  uptime_s: number
}

export interface Settings {
  ews_server: string
  ews_email: string
  ca_bundle: string
  polling_enabled: boolean
  poll_seconds: number
  initial_days: number
  work_start: string
  work_end: string
  work_days: number[]
  work_hours_source: 'outlook' | 'settings'
  auto_reply: boolean
  jazz_link: string
  free_slots_count: number
  slot_search_days: number
  llm_base: string
  llm_login: string
  /** корневой сертификат компании для GigaCode; пусто — тот же, что для Exchange */
  llm_ca_file: string
  debug_log: boolean
  llm_model: string
  llm_timeout: number
}

export interface RoomList { email: string; name: string; rooms: { email: string; name: string }[] }

export interface SlotsResult {
  slots: Slot[]
  attendees: { email: string; ok: boolean; error: string | null; busy_count: number; working_hours?: WorkingHours | null }[]
}

export interface AssistantDraft {
  subject: string
  body?: string
  duration: number
  slots: (Slot & { room_name?: string })[]
  attendees: (Person & { tz?: string })[]
  online: boolean
  committed: boolean
  event_id?: string | null
  committed_slot?: Slot
}
export interface StatsTotals {
  count: number
  minutes: number
  /** рабочее время периода (без дней отпуска) */
  work_minutes: number
  load_pct: number | null
  /** окна от часа в рабочее время без встреч */
  focus_minutes: number
  avg_minutes: number
  back_to_back?: number
  overlaps?: number
  outside_minutes?: number
  days_off?: number
  upcoming_minutes?: number
  recurring_minutes?: number
  organized_minutes?: number
  organized_count?: number
}
export interface StatsCategory { name: string | null; color: string | null; count: number; minutes: number; share_pct: number; prev_minutes: number }
export interface StatsDay { date: string; weekday: number; count: number; minutes: number; work_minutes: number; off: boolean; categories: Record<string, number> }
export interface StatsPart { key: string; count: number; minutes: number }
export interface StatsMeeting {
  id: string | null
  subject: string
  start: string
  end: string
  minutes: number
  category: string | null
  color: string | null
  organizer: string
  organizer_name: string
  mine: boolean
  /** сколько людей кроме меня; null — неизвестно */
  people: number | null
  online: boolean
  recurring: boolean
  response: 'organizer' | 'accepted' | 'tentative' | 'none'
  size: string
  format: 'online' | 'room' | 'none'
}
export type StatsReason = 'solo' | 'all_day' | 'free' | 'cancelled' | 'declined'
export interface StatsDashboard {
  period: 'week' | 'month'
  start: string
  end: string
  today: string
  prev: { start: string; end: string; totals: StatsTotals }
  totals: Required<StatsTotals>
  categories: StatsCategory[]
  days: StatsDay[]
  heatmap: { hours: number[]; rows: { weekday: number; cells: { minutes: number; count: number }[] }[] }
  organizers: { email: string; name: string; count: number; minutes: number }[]
  organizers_more: number
  series: { subject: string; organizer_name: string; mine: boolean; category: string | null; color: string | null; count: number; minutes: number; people: number }[]
  series_more: number
  sizes: StatsPart[]
  formats: StatsPart[]
  responses: StatsPart[]
  excluded: { reason: StatsReason; count: number; minutes: number; examples: { subject: string; count: number }[] }[]
  meetings: StatsMeeting[]
  trend: { start: string; count: number; minutes: number; focus_minutes: number; load_pct: number | null; in_period: boolean; future: boolean }[]
  work: { start: string; end: string; days: number[] }
  rules: { focus_min: number; gap_min: number; break_min: number }
}
/** Ответ на встречу из карточки «Ответить на встречи»: *_silent — без письма организатору, propose — с другим временем */
export type ReplyChoice = 'decline' | 'decline_silent' | 'propose' | 'tentative' | 'accept' | 'accept_silent'
export interface ReplyItem {
  kind: 'invite' | 'event'
  invite_id: number | null
  event_id: string | null
  subject: string
  start: string
  end: string
  organizer_name: string
  category: string | null
  category_color: string | null
  choice: ReplyChoice
  proposed: Slot | null
  /** Комментарий организатору: из команды или из правил категории */
  message: string
  /** Почему так: «Инциденты: время свободно — принять», «пересекается с …» */
  note: string
  selected: boolean
  done: boolean
  error?: string | null
}
export interface ReplyCard { answer: string; title: string; message: string; items: ReplyItem[]; committed: boolean }
export type AssistantMessage = { id: number; role: 'user' | 'assistant'; text: string } & (
  { kind: 'text'; payload: object } |
  { kind: 'draft'; payload: AssistantDraft } |
  { kind: 'invite'; payload: { invite_id: number } } |
  { kind: 'respond'; payload: ReplyCard }
)
export interface AssistantFeed {
  briefing: { text: string; date_label: string; meetings: number; conflicts: number; free_window: (Slot & { label: string }) | null }
  messages: AssistantMessage[]
  invites: Record<number, Invite & { summary?: string; suggested_slot?: Slot }>
  open_count: number
  agenda: ((Slot & { kind: 'event'; event: CalEvent }) | (Slot & { kind: 'free' }))[]
  auto_actions: Invite[]
}

export class ApiError extends Error {
  code: string
  hint?: string
  constructor(message: string, code: string, hint?: string) {
    super(message)
    this.code = code
    this.hint = hint
  }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError('meetbot недоступен', 'network', 'Запустите: python3 -m meetbot (или --fake для тестового календаря)')
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const e = data?.error ?? {}
    throw new ApiError(e.message ?? `HTTP ${res.status}`, e.code ?? 'http', e.hint)
  }
  return data as T
}

const q = (params: Record<string, string | undefined>) => {
  const s = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) s.set(k, v)
  const str = s.toString()
  return str ? `?${str}` : ''
}

// --- отладка: журнал запросов к модели и выбора категорий ---
export type DebugKind = 'llm' | 'category'
export interface DebugRow {
  id: number; at: string; kind: DebugKind; purpose: string; status: 'ok' | 'error'; ms: number | null; model: string; title: string
}
export interface DebugList {
  items: DebugRow[]; counts: { all: number; llm: number; category: number; error: number }; enabled: boolean
}
export interface DebugLLM {
  request: { model: string; messages: { role: string; content: string }[]; params: Record<string, unknown> }
  response: string; error: string | null; raw: string | null; usage: Record<string, number> | null; timeout: number
}
export interface DebugCategory {
  source: 'triage' | 'test'
  item: { subject: string; organizer: string; organizer_name: string; start: string; end: string; categories: string[] | null; location: string | null }
  body: string
  result: { category: string | null; color: string | null; why: string; by: 'rules' | 'model' | 'none' }
  steps: { index: number; name: string; color: string; has_prompt: boolean; prompt: string
           rules: { outlook: string[]; organizers: string[]; words: string[] }
           hits: { field: 'outlook' | 'organizers' | 'words'; value: string; text: string }[] }[]
  llm: { asked: boolean; skipped: boolean; no_descriptions: boolean; prompt: string | null; answer: string | null; error: string | null; log_id: number | null }
}
export type DebugItem = (DebugRow & { kind: 'llm'; data: DebugLLM }) | (DebugRow & { kind: 'category'; data: DebugCategory })

export const api = {
  debugLog: (f: { kind?: string; status?: string; q?: string; before?: number }) => {
    const q = new URLSearchParams()
    Object.entries(f).forEach(([k, v]) => { if (v) q.set(k, String(v)) })
    return req<DebugList>('GET', '/api/debug/log' + (q.toString() ? '?' + q : ''))
  },
  debugItem: (id: number) => req<DebugItem>('GET', '/api/debug/log/' + id),
  debugClear: () => req<{ ok: boolean }>('DELETE', '/api/debug/log'),
  health: () => req<Health>('GET', '/api/health'),
  me: () => req<Me>('GET', '/api/me'),
  settings: () => req<Settings>('GET', '/api/settings'),
  saveSettings: (s: Partial<Settings>) => req<Settings>('PUT', '/api/settings', s),
  testExchange: () => req<{ ok: boolean; message: string }>('POST', '/api/settings/test'),
  events: (start: Date, end: Date) =>
    req<{ start: string; end: string; events: CalEvent[] }>('GET', `/api/events${q({ start: start.toISOString(), end: end.toISOString() })}`),
  searchEvents: (query: string) =>
    req<{ events: CalEvent[] }>('GET', `/api/events/search${q({ q: query })}`),
  event: (id: string) => req<EventDetail>('GET', `/api/event${q({ id })}`),
  updateEvent: (p: EventPatch) => req<CalEvent>('PATCH', '/api/event', p),
  deleteEvent: (id: string, scope: 'occurrence' | 'series' = 'occurrence', message?: string) =>
    req<{ deleted: boolean; cancelled?: boolean }>('DELETE', `/api/event${q({ id, scope, message: message || undefined })}`),
  respondEvent: (p: { id: string; answer: Answer; message?: string; proposed_start?: string; proposed_end?: string; send?: boolean; scope?: 'occurrence' | 'series' }) =>
    req<{ id: string; my_response: string; sent: boolean }>('POST', '/api/event/respond', p),
  stats: (period: 'week' | 'month', date?: string) => req<StatsDashboard>('GET', `/api/stats${q({ period, date })}`),
  categories: () => req<{ categories: Category[] }>('GET', '/api/categories'),
  saveCategories: (categories: Category[]) => req<{ categories: Category[] }>('PUT', '/api/categories', { categories }),
  triage: () => req<{ updated: number; sent: number }>('POST', '/api/invites/triage'),
  categoryPreview: (categories: Category[], days = 14) =>
    req<CategoryPreview>('POST', '/api/categories/preview', { categories, days }),
  categoryTest: (categories: Category[], target: { invite_id?: number; event_id?: string }, llm: boolean) =>
    req<CategoryTest>('POST', '/api/categories/test', { categories, ...target, llm }),
  shared: (email: string, start: Date, end: Date) =>
    req<{ email: string; name: string; mode: 'full' | 'busy' | 'none'; error: string | null; denied?: string; events: CalEvent[] }>(
      'GET', `/api/calendars/shared${q({ email, start: start.toISOString(), end: end.toISOString() })}`),
  invites: (status?: InviteStatus) => req<{ invites: Invite[] }>('GET', `/api/invites${q({ status })}`),
  invite: (id: number) => req<InviteDetail>('GET', `/api/invites/${id}`),
  setInviteStatus: (id: number, status: InviteStatus) => req<Invite>('POST', `/api/invites/${id}/status`, { status }),
  removeCancelledInvite: (id: number) => req<Invite>('POST', `/api/invites/${id}/remove`, {}),
  respond: (id: number, p: { answer: Answer; message?: string; proposed_start?: string; proposed_end?: string; send?: boolean }) =>
    req<Invite>('POST', `/api/invites/${id}/respond`, p),
  createMeeting: (m: NewMeeting) => req<CalEvent>('POST', '/api/meetings', m),
  assistantFeed: () => req<AssistantFeed>('GET', '/api/assistant/feed'),
  /** mentions — люди, выбранные через «/Фамилия»: ассистент берёт их точные адреса и проверяет занятость */
  assistantChat: (text: string, mentions: { email: string; name: string; label: string }[] = []) =>
    req<{ user: AssistantMessage; reply: AssistantMessage }>('POST', '/api/assistant/chat', { text, mentions }),
  /** Отправить ответы из карточки; message — общий комментарий вместо текстов категорий (null — оставить их) */
  assistantRespond: (message_id: number, items: { index: number; choice: ReplyChoice }[], message: string | null) =>
    req<{ message: AssistantMessage }>('POST', '/api/assistant/respond', { message_id, items, message }),
  assistantCommit: (message_id: number, slot_index: number) =>
    req<{ message: AssistantMessage; event?: CalEvent }>('POST', '/api/assistant/commit', { message_id, slot_index }),
  assistantClear: () => req<AssistantFeed>('DELETE', '/api/assistant/chat'),
  parseCommandLLM: (text: string, known_people: Person[]) =>
    req<ParsedLLM>('POST', '/api/assistant/parse', { text, known_people }),
  poll: () => req<{ added: number; error: string | null }>('POST', '/api/poll'),
  freebusy: (emails: string[], start: Date, end: Date) =>
    req<{ start: string; end: string; people: Record<string, PersonBusy> }>(
      'GET', `/api/freebusy${q({ emails: emails.join(','), start: start.toISOString(), end: end.toISOString() })}`),
  slots: (p: { attendees: string[]; duration: number; from?: string; days?: number; count?: number }) =>
    req<SlotsResult>('POST', '/api/slots', p),
  rooms: () => req<{ lists: RoomList[] }>('GET', '/api/rooms'),
  people: (query: string) => req<{ people: DirectoryPerson[] }>('GET', `/api/people${q({ q: query })}`),
  llmCheck: (reload = false) => req<LLMCheck>('GET', '/api/llm/check' + (reload ? '?reload=1' : '')),
  llmLogin: (llm_base: string, llm_login: string) => req<LLMCheck>('POST', '/api/llm/login', { llm_base, llm_login }),
  llmLogout: () => req<LLMCheck>('POST', '/api/llm/logout'),
}

export const BANK_CATEGORY = 'Общебанковское'
export const isBank = (e: { categories?: string[] }) => !!e.categories?.includes(BANK_CATEGORY)
/** Приглашение, на которое я ещё не ответил, — рисуется пунктиром. */
export const isPending = (e: CalEvent) => e.my_response === 'NoResponseReceived' || e.my_response === 'Unknown'

export const photoUrl = (email: string) => `/api/photo${q({ email: email.toLowerCase() })}`
export const attachmentUrl = (eventId: string, attachmentId: string) =>
  `/api/attachment${q({ event_id: eventId, attachment_id: attachmentId })}`
