import { useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowRight, ArrowUp, AudioLines, Bookmark, BookOpen, Check,
  ChevronDown, CircleHelp, Clock3, Compass, Copy, Download, Eye, EyeOff,
  FileText, Globe, ImagePlus, Layers2, LayoutGrid, LogIn, LogOut, Menu,
  MessageSquare, Moon, MoreHorizontal, Paperclip, Pencil, Plus, RotateCcw,
  Search, Settings2, SquarePen, Sun, Trash2, UserCheck, X,
} from 'lucide-react'
import { CodeBlock } from './CodeBlock'
import {
  copyToClipboard,
  exportConversationMarkdown,
  formatModelLabel,
  makeId,
  pluralRu,
  type ModelProvider,
} from './utils'
import './App.css'

type Provider = 'openai' | 'gemini' | 'multi' | 'auto'
type ViewMode = 'chat' | 'library'
type LibraryTab = 'notes' | 'bookmarks' | 'files'
type ThemeMode = 'light' | 'dark'
type HealthState = 'available' | 'rate_limit' | 'quota' | 'invalid_key' | 'missing_key' | 'unavailable'
type ProviderHealth = Record<ModelProvider, { status: HealthState; updatedAt?: number }>

type Attachment = {
  id: string
  name: string
  mimeType: string
  kind: 'image' | 'document'
  data?: string
  extractedText?: string
}

type ChatMessage = {
  id: string
  role: 'user' | 'assistant'
  text: string
  provider?: ModelProvider
  model?: string
  fallbackFrom?: ModelProvider
  compareGroupId?: string
  error?: boolean
  errorCode?: string
  bookmarked?: boolean
  streaming?: boolean
  attachments?: Attachment[]
}

type Conversation = {
  id: string
  title: string
  messages: ChatMessage[]
  updatedAt: number
}

type ProviderStatus = {
  openai: boolean
  gemini: boolean
  credentials: { openai: boolean; gemini: boolean }
  errors?: { openai?: string | null; gemini?: string | null }
  health?: ProviderHealth
}

type UserAccount = { id: string; email: string; name: string; memory: string }

type ToastState = {
  id: number
  text: string
  actionLabel?: string
  onAction?: () => void
} | null

type GenerationSettings = {
  temperature: number
  maxTokens: number
}

type SpeechResult = { 0?: { transcript?: string } }
type SpeechRecognitionLike = {
  lang: string
  interimResults: boolean
  onresult: ((event: { results: ArrayLike<SpeechResult> }) => void) | null
  onerror: (() => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionLike
  webkitSpeechRecognition?: new () => SpeechRecognitionLike
}

const STORAGE_KEY = 'artai.workspace.v1'
const THEME_KEY = 'artai.theme.v1'
const GEN_SETTINGS_KEY = 'artai.gen.v1'
const modelDefaults: Record<ModelProvider, string> = { openai: 'gpt-4.1-mini', gemini: 'gemini-3.5-flash-lite' }
const OPENAI_PRIMARY_MODELS = [
  'gpt-4.1-mini',
  'gpt-4o-mini',
  'gpt-4.1',
  'gpt-4o',
  'gpt-5.1',
  'gpt-5.2',
  'gpt-5.4',
  'gpt-5.5',
]
const GEMINI_PRIMARY_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-4-hydrogen',
  'gemini-3-flash-preview',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
  'gemini-3.1-pro-preview',
]

function partitionModels(provider: ModelProvider, modelList: string[]) {
  const unique = [...new Set(modelList)]
  if (provider === 'openai') {
    const primary = OPENAI_PRIMARY_MODELS.filter((id) => unique.includes(id))
    const primarySet = new Set(primary)
    const rest = unique.filter((id) => !primarySet.has(id)).sort((a, b) => a.localeCompare(b))
    return { primary, rest }
  }
  const fixedPrimary = GEMINI_PRIMARY_MODELS.filter((id) => unique.includes(id))
  const gemini4 = unique
    .filter((id) => /^gemini-4-/i.test(id) && !GEMINI_PRIMARY_MODELS.includes(id))
    .sort((a, b) => a.localeCompare(b))
  const primary = [...fixedPrimary, ...gemini4]
  const primarySet = new Set(primary)
  const rest = unique.filter((id) => !primarySet.has(id)).sort((a, b) => a.localeCompare(b))
  return { primary, rest }
}
const defaultGenSettings: GenerationSettings = { temperature: 0.7, maxTokens: 2048 }

const ideas = [
  { icon: Layers2, title: 'Разобрать тему', prompt: 'Объясни тему простыми словами и разбери ключевые детали.' },
  { icon: FileText, title: 'Составить план', prompt: 'Помоги структурировать задачу в пошаговый план.' },
  { icon: Compass, title: 'Сравнить варианты', prompt: 'Разбери плюсы и минусы разных подходов к этой задаче.' },
]

function loadConversations(): Conversation[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter((item): item is Conversation => item && typeof item.id === 'string' && Array.isArray(item.messages))
      : []
  } catch {
    return []
  }
}

function loadTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'dark' || saved === 'light') return saved
  } catch { /* ignore */ }
  return 'light'
}

function loadGenSettings(): GenerationSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(GEN_SETTINGS_KEY) ?? '{}') as Partial<GenerationSettings>
    return {
      temperature: typeof saved.temperature === 'number' ? Math.min(2, Math.max(0, saved.temperature)) : defaultGenSettings.temperature,
      maxTokens: typeof saved.maxTokens === 'number' ? Math.min(8192, Math.max(128, Math.round(saved.maxTokens))) : defaultGenSettings.maxTokens,
    }
  } catch {
    return defaultGenSettings
  }
}

function providerName(provider?: ModelProvider) {
  return provider === 'gemini' ? 'Gemini' : 'ChatGPT'
}

function otherProvider(provider?: ModelProvider): ModelProvider {
  return provider === 'gemini' ? 'openai' : 'gemini'
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Не удалось прочитать изображение.'))
    reader.onload = () => resolve(String(reader.result))
    reader.readAsDataURL(file)
  })
}

async function prepareImageData(file: File): Promise<{ data: string; mimeType: string }> {
  const maxInputBytes = 20 * 1024 * 1024
  if (file.size > maxInputBytes) throw new Error(`${file.name}: выберите изображение размером до 20 МБ.`)

  const directSupported = /^image\/(png|jpeg|webp|gif)$/.test(file.type)
  if (directSupported && file.size <= 1_400_000) {
    return { data: await readFileAsDataUrl(file), mimeType: file.type }
  }

  const rawUrl = await readFileAsDataUrl(file)
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`${file.name}: не удалось обработать изображение.`))
    img.src = rawUrl
  })

  const maxSide = 1600
  const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return { data: rawUrl, mimeType: directSupported ? file.type : 'image/jpeg' }
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)

  let data = canvas.toDataURL('image/jpeg', 0.85)
  if (data.length > 2_000_000) data = canvas.toDataURL('image/jpeg', 0.72)
  return { data, mimeType: 'image/jpeg' }
}

async function prepareAttachment(file: File): Promise<Attachment> {
  const extension = file.name.split('.').pop()?.toLowerCase()
  if (file.type.startsWith('image/')) {
    const { data, mimeType } = await prepareImageData(file)
    return { id: makeId(), name: file.name, mimeType, kind: 'image', data }
  }
  if (file.type === 'application/pdf' || extension === 'pdf') {
    const { GlobalWorkerOptions, getDocument } = await import('pdfjs-dist')
    GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()
    const pdf = await getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise
    if (pdf.numPages > 50) throw new Error(`${file.name}: можно прикрепить PDF до 50 страниц.`)
    const pages = await Promise.all(Array.from({ length: pdf.numPages }, async (_, index) => {
      const page = await pdf.getPage(index + 1)
      const content = await page.getTextContent()
      return content.items.map((item) => 'str' in item ? item.str : '').join(' ')
    }))
    const extractedText = pages.join('\n').slice(0, 60_000)
    if (!extractedText.trim()) throw new Error(`${file.name}: в PDF не найден текст. Сканированные страницы пока не распознаются.`)
    return { id: makeId(), name: file.name, mimeType: 'application/pdf', kind: 'document', extractedText }
  }
  if (['txt', 'md', 'csv', 'json', 'html', 'xml'].includes(extension ?? '') || file.type.startsWith('text/')) {
    return { id: makeId(), name: file.name, mimeType: file.type || 'text/plain', kind: 'document', extractedText: (await file.text()).slice(0, 60_000) }
  }
  throw new Error(`${file.name}: поддерживаются изображения, PDF и текстовые документы.`)
}

type MessageRenderBlock =
  | { kind: 'single'; message: ChatMessage }
  | { kind: 'compare'; groupId: string; messages: ChatMessage[] }

function groupMessagesForRender(messages: ChatMessage[]): MessageRenderBlock[] {
  const blocks: MessageRenderBlock[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    const next = messages[i + 1]
    if (
      msg.role === 'assistant' &&
      next?.role === 'assistant' &&
      ((msg.compareGroupId && msg.compareGroupId === next.compareGroupId) ||
        (!msg.compareGroupId && !next.compareGroupId && msg.provider && next.provider && msg.provider !== next.provider))
    ) {
      blocks.push({
        kind: 'compare',
        groupId: msg.compareGroupId || `${msg.id}-${next.id}`,
        messages: [msg, next],
      })
      i += 1
      continue
    }
    blocks.push({ kind: 'single', message: msg })
  }
  return blocks
}

const markdownComponents = {
  pre({ children }: { children?: React.ReactNode }) {
    return <>{children}</>
  },
  code({ className, children, ...props }: React.HTMLAttributes<HTMLElement>) {
    const match = /language-([\w-]+)/.exec(className || '')
    const raw = String(children ?? '').replace(/\n$/, '')
    const isBlock = Boolean(match) || raw.includes('\n')
    if (isBlock) {
      return <CodeBlock code={raw} language={match?.[1]} />
    }
    return <code className={className} {...props}>{children}</code>
  },
}

export default function App() {
  const [conversations, setConversations] = useState<Conversation[]>(loadConversations)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [view, setView] = useState<ViewMode>('chat')
  const [libraryTab, setLibraryTab] = useState<LibraryTab>('notes')
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [provider, setProvider] = useState<Provider>('gemini')
  const [models, setModels] = useState<Record<ModelProvider, string>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('artai.models.v1') ?? '{}') as Partial<Record<ModelProvider, string>>
      return {
        openai: typeof saved.openai === 'string' && saved.openai ? saved.openai : modelDefaults.openai,
        gemini: typeof saved.gemini === 'string' && saved.gemini ? saved.gemini : modelDefaults.gemini,
      }
    } catch {
      return modelDefaults
    }
  })
  const [availableModels, setAvailableModels] = useState<Record<ModelProvider, string[]>>({ openai: [], gemini: [] })
  const [memory, setMemory] = useState(() => localStorage.getItem('artai.memory.v1') ?? '')
  const [webSearch, setWebSearch] = useState(false)
  const [theme, setTheme] = useState<ThemeMode>(loadTheme)
  const [genSettings, setGenSettings] = useState<GenerationSettings>(loadGenSettings)
  const [providerStatus, setProviderStatus] = useState<ProviderStatus>({
    openai: false,
    gemini: false,
    credentials: { openai: false, gemini: false },
  })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [authOpen, setAuthOpen] = useState(false)
  const [user, setUser] = useState<UserAccount | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [toast, setToast] = useState<ToastState>(null)
  const [sending, setSending] = useState(false)
  const [speakingId, setSpeakingId] = useState<string | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const conversationsRef = useRef<Conversation[]>(conversations)
  const pendingDeleteTimers = useRef<Map<string, number>>(new Map())

  useEffect(() => { conversationsRef.current = conversations }, [conversations])

  function showNotice(text: string, action?: { label: string; onAction: () => void }) {
    setToast({ id: Date.now(), text, actionLabel: action?.label, onAction: action?.onAction })
  }

  // Auto-dismiss toast after 3.8s
  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(null), toast.actionLabel ? 5000 : 3800)
    return () => window.clearTimeout(timer)
  }, [toast])

  // Apply theme & update mobile browser status bar color
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem(THEME_KEY, theme)
    const metaTheme = document.querySelector('meta[name="theme-color"]')
    if (metaTheme) metaTheme.setAttribute('content', theme === 'dark' ? '#131f1a' : '#f8f8f4')
    const metaStatus = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
    if (metaStatus) metaStatus.setAttribute('content', theme === 'dark' ? 'black-translucent' : 'default')
  }, [theme])

  useEffect(() => {
    localStorage.setItem(GEN_SETTINGS_KEY, JSON.stringify(genSettings))
  }, [genSettings])

  // Close sidebar conversation menu on outside click
  useEffect(() => {
    if (!openMenuId) return
    const close = () => setOpenMenuId(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [openMenuId])

  const active = conversations.find((conversation) => conversation.id === activeId) ?? null
  const messages = useMemo(() => active?.messages ?? [], [active])
  const renderBlocks = useMemo(() => groupMessagesForRender(messages), [messages])
  const recent = useMemo(() => [...conversations].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20), [conversations])

  useEffect(() => {
    localStorage.setItem('artai.models.v1', JSON.stringify(models))
  }, [models])
  useEffect(() => {
    if (!user) localStorage.setItem(STORAGE_KEY, JSON.stringify(conversations))
  }, [conversations, user])
  useEffect(() => {
    const trimmed = memory.slice(0, 3000)
    if (!user) {
      localStorage.setItem('artai.memory.v1', trimmed)
      return
    }
    const timer = window.setTimeout(() => {
      void fetch('/api/user/memory', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memory: trimmed }),
      }).catch(() => undefined)
    }, 450)
    return () => window.clearTimeout(timer)
  }, [memory, user])

  useEffect(() => {
    fetch('/api/auth/me').then((response) => response.ok ? response.json() : null).then(async (data) => {
      if (data?.user) {
        setUser(data.user)
        setMemory(data.user.memory ?? '')
        const convRes = await fetch('/api/conversations').then((r) => r.ok ? r.json() : null).catch(() => null)
        if (Array.isArray(convRes?.conversations)) setConversations(convRes.conversations)
      }
    }).catch(() => undefined)
    fetch('/api/status').then((response) => response.ok ? response.json() : null).then((data) => {
      if (data?.providers) {
        setProviderStatus({
          ...data.providers,
          credentials: data.credentials ?? { openai: false, gemini: false },
          errors: data.errors,
          health: data.health,
        })
      }
    }).catch(() => setProviderStatus({ openai: false, gemini: false, credentials: { openai: false, gemini: false } }))
    fetch('/api/models').then((response) => response.ok ? response.json() : null).then((data) => {
      if (!data) return
      const openaiModels = Array.isArray(data.openai) ? data.openai : []
      const geminiModels = Array.isArray(data.gemini) ? data.gemini : []
      if (data.providers) {
        setProviderStatus({
          ...data.providers,
          credentials: data.credentials ?? { openai: false, gemini: false },
          errors: data.errors,
          health: data.health,
        })
      }
      setAvailableModels({ openai: openaiModels, gemini: geminiModels })
      setModels((current) => ({
        openai: openaiModels.includes(current.openai) ? current.openai : openaiModels[0] ?? current.openai,
        gemini: geminiModels.includes(current.gemini) ? current.gemini : geminiModels[0] ?? current.gemini,
      }))
    }).catch(() => undefined)
  }, [])

  useEffect(() => {
    if (view === 'chat') bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, view])

  useEffect(() => {
    const handleKeys = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setSearchOpen(true) }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'j') { event.preventDefault(); startNewChat() }
      if (event.key === 'Escape') {
        setSettingsOpen(false)
        setAuthOpen(false)
        setSearchOpen(false)
        setSidebarOpen(false)
        setOpenMenuId(null)
        setRenamingId(null)
        setEditingMsgId(null)
      }
    }
    window.addEventListener('keydown', handleKeys)
    return () => window.removeEventListener('keydown', handleKeys)
  })

  function persistConversation(conversation: Conversation) {
    if (!user) return
    void fetch(`/api/conversations/${encodeURIComponent(conversation.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: conversation.title,
        updatedAt: conversation.updatedAt,
        messages: conversation.messages.map(({ streaming: _streaming, ...rest }) => rest),
      }),
    }).catch(() => undefined)
  }

  async function handleAuthSuccess(loggedInUser: UserAccount) {
    const guestConversations = loadConversations()
    setUser(loggedInUser)
    setMemory(loggedInUser.memory ?? '')
    setAuthOpen(false)
    setActiveId(null)
    setView('chat')
    const convRes = await fetch('/api/conversations').then((r) => r.ok ? r.json() : null).catch(() => null)
    const dbConversations: Conversation[] = Array.isArray(convRes?.conversations) ? convRes.conversations : []
    if (dbConversations.length === 0 && guestConversations.length > 0) {
      await Promise.all(guestConversations.map((conv) => fetch(`/api/conversations/${encodeURIComponent(conv.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: conv.title, updatedAt: conv.updatedAt, messages: conv.messages }),
      }).catch(() => undefined)))
      setConversations(guestConversations)
      showNotice(`Вы вошли как ${loggedInUser.name}. Локальные чаты перенесены в аккаунт.`)
    } else {
      setConversations(dbConversations)
      showNotice(`Вы вошли как ${loggedInUser.name}.`)
    }
  }

  async function handleLogout() {
    abortRef.current?.abort()
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined)
    setUser(null)
    setActiveId(null)
    setView('chat')
    setConversations(loadConversations())
    setMemory(localStorage.getItem('artai.memory.v1') ?? '')
    setSettingsOpen(false)
    showNotice('Вы вышли из аккаунта.')
  }

  function patchConversation(id: string, update: (conversation: Conversation) => Conversation) {
    setConversations((all) => all.map((conversation) => conversation.id === id ? update(conversation) : conversation))
  }

  function startNewChat() {
    abortRef.current?.abort()
    setSending(false)
    setDraft('')
    setAttachments([])
    setActiveId(null)
    setView('chat')
    setSidebarOpen(false)
    window.setTimeout(() => inputRef.current?.focus(), 50)
  }

  function openConversation(id: string) {
    abortRef.current?.abort()
    setSending(false)
    setActiveId(id)
    setView('chat')
    setSidebarOpen(false)
  }

  function updateMessage(conversationId: string, messageId: string, update: (message: ChatMessage) => ChatMessage) {
    patchConversation(conversationId, (conversation) => ({
      ...conversation,
      messages: conversation.messages.map((message) => message.id === messageId ? update(message) : message),
    }))
  }

  async function addFiles(files: File[]) {
    const available = Math.max(0, 3 - attachments.length)
    if (!available) { showNotice('К одному сообщению можно прикрепить до 3 файлов.'); return }
    for (const file of files.slice(0, available)) {
      try {
        const attachment = await prepareAttachment(file)
        setAttachments((current) => [...current, attachment])
      } catch (error) {
        showNotice(error instanceof Error ? error.message : 'Не удалось добавить файл.')
      }
    }
  }

  async function streamRequest({
    conversationId,
    history,
    selectedProvider,
    assistantTargets,
  }: {
    conversationId: string
    history: ChatMessage[]
    selectedProvider: Provider
    assistantTargets: Array<{ id: string; provider: ModelProvider; model: string }>
  }) {
    setSending(true)
    const controller = new AbortController()
    abortRef.current = controller
    const primaryTarget = assistantTargets[0]
    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          provider: selectedProvider,
          model: primaryTarget.model,
          models,
          memory,
          webSearch,
          temperature: genSettings.temperature,
          maxTokens: genSettings.maxTokens,
          messages: history
            .filter((item) => !item.error)
            .map(({ role, text: value, attachments: attached }) => ({
              role,
              content: value,
              attachments: attached ?? [],
            })),
        }),
      })
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.error || 'Не удалось связаться с сервисом. Попробуйте позже.')
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const events = buffer.split('\n\n')
        buffer = events.pop() ?? ''
        for (const event of events) {
          const line = event.split('\n').find((part) => part.startsWith('data: '))
          if (!line) continue
          const data = JSON.parse(line.slice(6)) as {
            type: string
            text?: string
            provider?: ModelProvider
            actualProvider?: ModelProvider
            from?: ModelProvider
            to?: ModelProvider
            model?: string
            code?: string
            message?: string
            health?: ProviderHealth
          }
          if (data.health) {
            setProviderStatus((prev) => ({ ...prev, health: data.health }))
          }
          const targetProvider = data.provider ?? primaryTarget.provider
          const target = assistantTargets.find(({ provider: name }) => name === targetProvider) ?? primaryTarget
          if (data.type === 'fallback' && data.to) {
            updateMessage(conversationId, target.id, (message) => ({
              ...message,
              provider: data.to,
              model: data.model ?? models[data.to!],
              fallbackFrom: data.from && data.from !== data.to ? data.from : message.fallbackFrom,
            }))
          }
          if (data.type === 'delta' && data.text) {
            updateMessage(conversationId, target.id, (message) => ({
              ...message,
              text: message.text + data.text,
              provider: data.actualProvider ?? message.provider,
              error: false,
            }))
          }
          if (data.type === 'error') {
            updateMessage(conversationId, target.id, (message) => ({
              ...message,
              text: message.text || data.message || 'Не удалось получить ответ. Попробуйте повторить попытку.',
              error: !message.text,
              errorCode: data.code,
              streaming: false,
            }))
          }
          if (data.type === 'done') {
            updateMessage(conversationId, target.id, (message) => ({
              ...message,
              provider: data.actualProvider ?? message.provider,
              model: data.model ?? message.model,
              streaming: false,
            }))
          }
        }
      }
      assistantTargets.forEach(({ id }) => updateMessage(conversationId, id, (message) => ({ ...message, streaming: false })))
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      const message = error instanceof Error ? error.message : 'Ошибка соединения с сервером.'
      assistantTargets.forEach(({ id }) => updateMessage(conversationId, id, (item) => ({
        ...item,
        text: item.text || message,
        error: !item.text,
        streaming: false,
      })))
    } finally {
      setSending(false)
      abortRef.current = null
      const finalUpdatedAt = Date.now()
      patchConversation(conversationId, (conversation) => ({ ...conversation, updatedAt: finalUpdatedAt }))
      const latest = conversationsRef.current.find((conversation) => conversation.id === conversationId)
      if (latest) persistConversation({ ...latest, updatedAt: finalUpdatedAt })
    }
  }

  async function submitMessage(text = draft) {
    const content = text.trim() || (attachments.length ? 'Пожалуйста, изучи приложенные материалы и помоги мне разобраться.' : '')
    if (!content || sending) return
    const conversationId = active?.id ?? makeId()
    const createdAt = Date.now()
    const userMessage: ChatMessage = { id: makeId(), role: 'user', text: content, attachments }
    const previousMessages = active?.messages ?? []
    const autoProvider: ModelProvider =
      providerStatus.gemini && /brainstorm|creative|story|poem|visual|imagine|иде|придум|истори|стих|креатив|дизайн/i.test(content)
        ? 'gemini'
        : providerStatus.openai
          ? 'openai'
          : 'gemini'
    const effectiveProvider: ModelProvider = provider === 'gemini' ? 'gemini' : provider === 'auto' ? autoProvider : 'openai'
    const compareGroupId = provider === 'multi' ? makeId() : undefined
    const assistantTargets = provider === 'multi'
      ? (['openai', 'gemini'] as ModelProvider[]).map((name) => ({ id: makeId(), provider: name, model: models[name] }))
      : [{ id: makeId(), provider: effectiveProvider, model: models[effectiveProvider] }]

    const newAssistantMessages: ChatMessage[] = assistantTargets.map(({ id, provider: name, model }) => ({
      id,
      role: 'assistant',
      text: '',
      provider: name,
      model,
      compareGroupId,
      streaming: true,
    }))

    const newConversation: Conversation = active
      ? { ...active, messages: [...previousMessages, userMessage, ...newAssistantMessages], updatedAt: createdAt }
      : { id: conversationId, title: content.slice(0, 54) || 'Новый диалог', messages: [userMessage, ...newAssistantMessages], updatedAt: createdAt }

    setConversations((all) => active ? all.map((item) => item.id === conversationId ? newConversation : item) : [newConversation, ...all])
    setActiveId(conversationId)
    setView('chat')
    setDraft('')
    setAttachments([])
    setToast(null)

    await streamRequest({
      conversationId,
      history: [...previousMessages, userMessage],
      selectedProvider: provider === 'multi' ? 'multi' : provider,
      assistantTargets,
    })
  }

  async function retryAssistantMessage(message: ChatMessage, overrideProvider?: ModelProvider) {
    if (!active || sending) return
    const msgIndex = active.messages.findIndex((item) => item.id === message.id)
    if (msgIndex === -1) return
    // Collect history up to the user message preceding this assistant response
    let userEnd = msgIndex
    while (userEnd > 0 && active.messages[userEnd - 1].role === 'assistant') {
      userEnd -= 1
    }
    const history = active.messages.slice(0, userEnd)
    if (!history.length || history[history.length - 1].role !== 'user') return
    const targetProvider: ModelProvider = overrideProvider ?? message.provider ?? 'gemini'
    const targetModel = models[targetProvider]
    updateMessage(active.id, message.id, (current) => ({
      ...current,
      text: '',
      provider: targetProvider,
      model: targetModel,
      fallbackFrom: undefined,
      error: false,
      errorCode: undefined,
      streaming: true,
    }))
    await streamRequest({
      conversationId: active.id,
      history,
      selectedProvider: overrideProvider ? overrideProvider : targetProvider,
      assistantTargets: [{ id: message.id, provider: targetProvider, model: targetModel }],
    })
  }

  async function saveEditedUserMessage(message: ChatMessage) {
    if (!active || sending) return
    const trimmed = editValue.trim()
    if (!trimmed) return
    const msgIndex = active.messages.findIndex((item) => item.id === message.id)
    if (msgIndex === -1) return
    const updatedUserMsg: ChatMessage = { ...message, text: trimmed }
    const history = [...active.messages.slice(0, msgIndex), updatedUserMsg]
    const targetProvider: ModelProvider = provider === 'gemini' ? 'gemini' : 'openai'
    const compareGroupId = provider === 'multi' ? makeId() : undefined
    const assistantTargets = provider === 'multi'
      ? (['openai', 'gemini'] as ModelProvider[]).map((name) => ({ id: makeId(), provider: name, model: models[name] }))
      : [{ id: makeId(), provider: targetProvider, model: models[targetProvider] }]
    const placeholders: ChatMessage[] = assistantTargets.map(({ id, provider: name, model }) => ({
      id,
      role: 'assistant',
      text: '',
      provider: name,
      model,
      compareGroupId,
      streaming: true,
    }))
    patchConversation(active.id, (conv) => ({
      ...conv,
      messages: [...history, ...placeholders],
      updatedAt: Date.now(),
    }))
    setEditingMsgId(null)
    setEditValue('')
    await streamRequest({
      conversationId: active.id,
      history,
      selectedProvider: provider === 'multi' ? 'multi' : provider,
      assistantTargets,
    })
  }

  function stopGeneration() {
    abortRef.current?.abort()
    setSending(false)
    if (activeId) {
      patchConversation(activeId, (conversation) => ({
        ...conversation,
        messages: conversation.messages.map((message) => ({ ...message, streaming: false })),
      }))
    }
  }

  function deleteConversation(id: string) {
    const target = conversationsRef.current.find((item) => item.id === id)
    if (!target) return
    setOpenMenuId(null)
    setConversations((all) => all.filter((conversation) => conversation.id !== id))
    if (activeId === id) setActiveId(null)

    const existingTimer = pendingDeleteTimers.current.get(id)
    if (existingTimer) window.clearTimeout(existingTimer)

    const timer = window.setTimeout(() => {
      pendingDeleteTimers.current.delete(id)
      if (user) void fetch(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined)
    }, 5200)
    pendingDeleteTimers.current.set(id, timer)

    showNotice(`Диалог «${target.title.slice(0, 28)}» удалён.`, {
      label: 'Отменить',
      onAction: () => {
        const pending = pendingDeleteTimers.current.get(id)
        if (pending) {
          window.clearTimeout(pending)
          pendingDeleteTimers.current.delete(id)
        }
        setConversations((all) => {
          if (all.some((item) => item.id === target.id)) return all
          return [target, ...all].sort((a, b) => b.updatedAt - a.updatedAt)
        })
        setToast(null)
      },
    })
  }

  function commitRename(id: string) {
    const trimmed = renameValue.trim().slice(0, 80)
    setRenamingId(null)
    if (!trimmed) return
    const updatedAt = Date.now()
    patchConversation(id, (conv) => ({ ...conv, title: trimmed, updatedAt }))
    const target = conversationsRef.current.find((c) => c.id === id)
    if (target) persistConversation({ ...target, title: trimmed, updatedAt })
    showNotice('Диалог переименован.')
  }

  function clearAllHistory() {
    abortRef.current?.abort()
    setSending(false)
    setConversations([])
    setActiveId(null)
    if (user) {
      void fetch('/api/conversations', { method: 'DELETE' }).catch(() => undefined)
    } else {
      localStorage.removeItem(STORAGE_KEY)
    }
    showNotice('История диалогов очищена.')
  }

  function toggleBookmark(conversationId: string, messageId: string) {
    let nextState = false
    patchConversation(conversationId, (conv) => ({
      ...conv,
      messages: conv.messages.map((msg) => {
        if (msg.id !== messageId) return msg
        nextState = !msg.bookmarked
        return { ...msg, bookmarked: nextState }
      }),
    }))
    showNotice(nextState ? 'Добавлено в закладки.' : 'Удалено из закладок.')
  }

  async function handleCopyMessage(message: ChatMessage) {
    const ok = await copyToClipboard(message.text)
    if (!ok) { showNotice('Не удалось скопировать текст.'); return }
    setCopiedId(message.id)
    window.setTimeout(() => setCopiedId((prev) => prev === message.id ? null : prev), 1600)
  }

  function toggleSpeech(message: ChatMessage) {
    if (!('speechSynthesis' in window)) { showNotice('Озвучивание не поддерживается этим браузером.'); return }
    if (speakingId === message.id) { window.speechSynthesis.cancel(); setSpeakingId(null); return }
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(message.text.replace(/[`*_#>]/g, ' '))
    utterance.lang = 'ru-RU'
    utterance.onend = () => setSpeakingId(null)
    utterance.onerror = () => setSpeakingId(null)
    setSpeakingId(message.id)
    window.speechSynthesis.speak(utterance)
  }

  function resizeInput() {
    const element = inputRef.current
    if (element) {
      element.style.height = 'auto'
      element.style.height = `${Math.min(element.scrollHeight, 180)}px`
    }
  }

  function sendOnEnter(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submitMessage()
    }
  }

  const chatMode = view === 'chat' && messages.length > 0
  const breadcrumbTitle = view === 'library' ? 'Библиотека' : active?.title ?? 'Обзор'

  function renderMessage(message: ChatMessage, compact = false) {
    const isAssistant = message.role === 'assistant'
    const altProvider = otherProvider(message.provider)
    const isEditing = editingMsgId === message.id
    return (
      <article
        key={message.id}
        className={`message message-${message.role} ${message.error ? 'message-error' : ''} ${compact ? 'message-compact' : ''}`}
      >
        {isAssistant ? (
          <div className="assistant-avatar">
            <span className={message.provider === 'gemini' ? 'gemini-avatar' : ''}>
              {message.provider === 'gemini' ? 'G' : 'C'}
            </span>
          </div>
        ) : (
          <div className="user-avatar">Вы</div>
        )}
        <div className="message-content">
          <div className="message-meta">
            <strong>{isAssistant ? providerName(message.provider) : 'Вы'}</strong>
            {isAssistant && (
              <>
                <span className="model-note">
                  {formatModelLabel(message.model || (message.provider === 'gemini' ? models.gemini : models.openai))}
                </span>
                {message.fallbackFrom && (
                  <span className="fallback-badge" title={`Основной сервис (${providerName(message.fallbackFrom)}) был недоступен`}>
                    резервный
                  </span>
                )}
                {message.text && !message.streaming && !message.error && (
                  <button
                    type="button"
                    className={`speak-button ${speakingId === message.id ? 'speaking' : ''}`}
                    aria-label={speakingId === message.id ? 'Остановить озвучивание' : 'Озвучить ответ'}
                    title={speakingId === message.id ? 'Остановить озвучивание' : 'Озвучить ответ'}
                    onClick={() => toggleSpeech(message)}
                  >
                    <AudioLines size={13} />
                  </button>
                )}
              </>
            )}
          </div>

          {!isAssistant ? (
            isEditing ? (
              <div className="edit-message-box">
                <textarea
                  value={editValue}
                  onChange={(event) => setEditValue(event.target.value)}
                  rows={3}
                  autoFocus
                  aria-label="Редактировать сообщение"
                />
                <div className="edit-message-actions">
                  <button type="button" className="btn-secondary" onClick={() => setEditingMsgId(null)}>Отмена</button>
                  <button type="button" className="btn-primary" onClick={() => void saveEditedUserMessage(message)}>Сохранить и отправить</button>
                </div>
              </div>
            ) : (
              <>
                <p className="user-text">{message.text}</p>
                {message.attachments?.length ? (
                  <div className="message-attachments">
                    {message.attachments.map((attachment) => attachment.kind === 'image'
                      ? <img key={attachment.id} src={attachment.data} alt={attachment.name} title={attachment.name} />
                      : <span key={attachment.id}><FileText size={13} />{attachment.name}</span>)}
                  </div>
                ) : null}
                <div className="message-actions">
                  <button type="button" className="msg-action-btn" onClick={() => void handleCopyMessage(message)}>
                    {copiedId === message.id ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedId === message.id ? 'Скопировано' : 'Копировать'}</span>
                  </button>
                  <button
                    type="button"
                    className="msg-action-btn"
                    disabled={sending}
                    onClick={() => { setEditingMsgId(message.id); setEditValue(message.text) }}
                  >
                    <Pencil size={12} />
                    <span>Редактировать</span>
                  </button>
                </div>
              </>
            )
          ) : (
            <div className="assistant-text">
              {message.error ? (
                <div className="error-card" role="alert">
                  <p>{message.text}</p>
                  <div className="error-actions">
                    <button
                      type="button"
                      className="error-btn primary"
                      disabled={sending}
                      onClick={() => void retryAssistantMessage(message)}
                    >
                      <RotateCcw size={13} />
                      <span>Повторить</span>
                    </button>
                    <button
                      type="button"
                      className="error-btn"
                      disabled={sending}
                      onClick={() => void retryAssistantMessage(message, altProvider)}
                    >
                      <span>Попробовать через {providerName(altProvider)}</span>
                    </button>
                  </div>
                </div>
              ) : message.text ? (
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                  {message.text}
                </ReactMarkdown>
              ) : message.streaming ? (
                <div className="thinking"><span /><span /><span /><small>Печатает…</small></div>
              ) : (
                <p className="muted-response">Ответ не получен.</p>
              )}
              {message.streaming && message.text && <span className="stream-cursor" />}
              {!message.streaming && !message.error && message.text && active && (
                <div className="message-actions">
                  <button type="button" className="msg-action-btn" onClick={() => void handleCopyMessage(message)}>
                    {copiedId === message.id ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedId === message.id ? 'Скопировано' : 'Копировать'}</span>
                  </button>
                  <button
                    type="button"
                    className="msg-action-btn"
                    disabled={sending}
                    onClick={() => void retryAssistantMessage(message)}
                  >
                    <RotateCcw size={12} />
                    <span>Повторить</span>
                  </button>
                  <button
                    type="button"
                    className={`msg-action-btn ${message.bookmarked ? 'bookmarked' : ''}`}
                    onClick={() => toggleBookmark(active.id, message.id)}
                  >
                    <Bookmark size={12} fill={message.bookmarked ? 'currentColor' : 'none'} />
                    <span>{message.bookmarked ? 'В закладках' : 'Сохранить'}</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </article>
    )
  }

  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? 'sidebar-open' : ''}`}>
        <div className="brand-row">
          <div className="brand-mark"><span /><span /><span /></div>
          <div><div className="brand-name">artai</div><div className="brand-caption">РАБОЧЕЕ ПРОСТРАНСТВО</div></div>
          <button type="button" className="icon-button mobile-close" aria-label="Закрыть меню" onClick={() => setSidebarOpen(false)}><X size={18} /></button>
        </div>
        <button type="button" className="new-chat" onClick={startNewChat}><SquarePen size={16} strokeWidth={1.8} /><span>Новый диалог</span><kbd>⌘ J</kbd></button>
        <div className="sidebar-section-label">ПРОСТРАНСТВО</div>
        <nav className="primary-nav" aria-label="Основная навигация">
          <button type="button" className={view === 'chat' && !chatMode ? 'nav-item active' : 'nav-item'} onClick={startNewChat}><LayoutGrid size={16} /><span>Обзор</span></button>
          <button type="button" className="nav-item" onClick={() => setSearchOpen(true)}><Search size={16} /><span>Поиск</span><kbd>⌘ K</kbd></button>
          <button type="button" className={view === 'library' ? 'nav-item active' : 'nav-item'} onClick={() => { setView('library'); setSidebarOpen(false) }}><BookOpen size={16} /><span>Библиотека</span></button>
        </nav>
        <div className="history-header">
          <span className="sidebar-section-label">НЕДАВНИЕ</span>
          <button type="button" className="tiny-button" aria-label="Новый диалог" onClick={startNewChat}><Plus size={15} /></button>
        </div>
        <div className="conversation-list">
          {recent.length ? recent.map((conversation) => (
            <div className={`conversation-row ${activeId === conversation.id && view === 'chat' ? 'selected' : ''}`} key={conversation.id}>
              {renamingId === conversation.id ? (
                <form
                  className="conversation-rename-form"
                  onSubmit={(event) => { event.preventDefault(); commitRename(conversation.id) }}
                >
                  <input
                    value={renameValue}
                    onChange={(event) => setRenameValue(event.target.value)}
                    onBlur={() => commitRename(conversation.id)}
                    autoFocus
                    aria-label="Новое название диалога"
                  />
                </form>
              ) : (
                <>
                  <button type="button" className="conversation-open" onClick={() => openConversation(conversation.id)}>
                    <MessageSquare size={14} />
                    <span>{conversation.title}</span>
                  </button>
                  <button
                    type="button"
                    className="conversation-menu-trigger"
                    aria-label={`Действия для: ${conversation.title}`}
                    aria-expanded={openMenuId === conversation.id}
                    onClick={(event) => {
                      event.stopPropagation()
                      setOpenMenuId((prev) => prev === conversation.id ? null : conversation.id)
                    }}
                  >
                    <MoreHorizontal size={14} />
                  </button>
                  {openMenuId === conversation.id && (
                    <div className="conversation-popover" role="menu" onClick={(event) => event.stopPropagation()}>
                      <button type="button" role="menuitem" onClick={() => { setOpenMenuId(null); setRenamingId(conversation.id); setRenameValue(conversation.title) }}>
                        <Pencil size={12} /><span>Переименовать</span>
                      </button>
                      <button type="button" role="menuitem" onClick={() => { setOpenMenuId(null); exportConversationMarkdown(conversation); showNotice('Диалог экспортирован в Markdown.') }}>
                        <Download size={12} /><span>Экспорт (.md)</span>
                      </button>
                      <button type="button" role="menuitem" className="danger" onClick={() => deleteConversation(conversation.id)}>
                        <Trash2 size={12} /><span>Удалить</span>
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )) : <p className="history-empty">Ваши диалоги появятся здесь.</p>}
        </div>
        <div className="sidebar-bottom">
          <button type="button" className="profile-button" onClick={() => user ? setSettingsOpen(true) : setAuthOpen(true)}>
            <div className="profile-avatar">{user ? user.name.charAt(0).toUpperCase() : 'A'}</div>
            <div className="profile-copy">
              <strong>{user ? user.name : 'Войти в аккаунт'}</strong>
              <span>{user ? user.email : 'Сохранять чаты в базе данных'}</span>
            </div>
            {user ? <MoreHorizontal size={18} /> : <LogIn size={16} />}
          </button>
        </div>
      </aside>

      {sidebarOpen && <button type="button" className="sidebar-scrim" aria-label="Закрыть меню" onClick={() => setSidebarOpen(false)} />}
      <main className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button type="button" className="icon-button menu-button" aria-label="Открыть меню" onClick={() => setSidebarOpen(true)}><Menu size={18} /></button>
            <div className="breadcrumb" title={breadcrumbTitle}>
              <span>Рабочее пространство</span>
              <span className="breadcrumb-slash">/</span>
              <strong>{breadcrumbTitle}</strong>
            </div>
          </div>
          <div className="topbar-actions">
            <div className="mode-selector">
              <span className="status-light" />
              <select aria-label="Режим ответа" value={provider} onChange={(event) => setProvider(event.target.value as Provider)}>
                <option value="auto">Авто</option>
                <option value="openai">ChatGPT</option>
                <option value="gemini">Gemini</option>
                <option value="multi" disabled={!providerStatus.openai || !providerStatus.gemini}>Сравнить</option>
              </select>
              <ChevronDown size={14} />
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label={theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
              title={theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
              onClick={() => setTheme((prev) => prev === 'dark' ? 'light' : 'dark')}
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <button type="button" className="icon-button" aria-label="Настройки" onClick={() => setSettingsOpen(true)}><Settings2 size={17} /></button>
          </div>
        </header>

        <section className={`work-area ${view === 'library' ? 'library-work-area' : chatMode ? 'chat-work-area' : 'home-work-area'}`}>
          {view === 'library' ? (
            <LibraryView
              tab={libraryTab}
              setTab={setLibraryTab}
              memory={memory}
              setMemory={setMemory}
              conversations={conversations}
              onOpenConversation={openConversation}
              onRemoveBookmark={toggleBookmark}
              onBackToChat={() => setView('chat')}
            />
          ) : !chatMode ? (
            <div className="home-content">
              <h1>С чего начнём?</h1>
              <p className="home-subtitle">Работа с текстами, кодом, PDF и изображениями.</p>
              <Composer
                value={draft}
                setValue={setDraft}
                onSubmit={() => void submitMessage()}
                inputRef={inputRef}
                onKeyDown={sendOnEnter}
                resize={resizeInput}
                provider={provider}
                models={models}
                availableModels={availableModels}
                setModels={setModels}
                disabled={sending}
                attachments={attachments}
                onFiles={(files) => void addFiles(files)}
                onRemoveAttachment={(id) => setAttachments((all) => all.filter((attachment) => attachment.id !== id))}
                webSearch={webSearch}
                onToggleSearch={() => setWebSearch((enabled) => !enabled)}
                onVoiceUnavailable={() => showNotice('Голосовой ввод доступен в браузерах с поддержкой Web Speech API.')}
              />
              <div className="prompt-suggestions">
                <span className="suggestions-label">БЫСТРЫЙ СТАРТ</span>
                <div className="suggestion-grid">
                  {ideas.map(({ icon: Icon, title, prompt }, index) => (
                    <button
                      type="button"
                      className={`suggestion-card suggestion-${index + 1}`}
                      key={title}
                      onClick={() => { setDraft(prompt); inputRef.current?.focus() }}
                    >
                      <span className="suggestion-icon"><Icon size={17} strokeWidth={1.7} /></span>
                      <span>{title}</span>
                      <ArrowRight size={14} className="suggestion-arrow" />
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="chat-column">
              <div className="message-stream" aria-live="polite">
                {renderBlocks.map((block) => block.kind === 'compare' ? (
                  <div className="compare-grid" key={block.groupId}>
                    {block.messages.map((msg) => (
                      <div className="compare-cell" key={msg.id}>
                        {renderMessage(msg, true)}
                      </div>
                    ))}
                  </div>
                ) : (
                  renderMessage(block.message, false)
                ))}
                <div ref={bottomRef} />
              </div>
              <div className="chat-composer-wrap">
                <Composer
                  value={draft}
                  setValue={setDraft}
                  onSubmit={() => void submitMessage()}
                  inputRef={inputRef}
                  onKeyDown={sendOnEnter}
                  resize={resizeInput}
                  provider={provider}
                  models={models}
                  availableModels={availableModels}
                  setModels={setModels}
                  disabled={sending}
                  onStop={stopGeneration}
                  attachments={attachments}
                  onFiles={(files) => void addFiles(files)}
                  onRemoveAttachment={(id) => setAttachments((all) => all.filter((attachment) => attachment.id !== id))}
                  webSearch={webSearch}
                  onToggleSearch={() => setWebSearch((enabled) => !enabled)}
                  onVoiceUnavailable={() => showNotice('Голосовой ввод доступен в браузерах с поддержкой Web Speech API.')}
                />
                <div className="composer-disclaimer">Проверяйте важные ответы.</div>
              </div>
            </div>
          )}
        </section>

        <div className="toast" role="status" aria-live="polite" data-visible={Boolean(toast)}>
          <span>{toast?.text}</span>
          {toast?.actionLabel && toast.onAction && (
            <button type="button" className="toast-action" onClick={toast.onAction}>
              {toast.actionLabel}
            </button>
          )}
          <button type="button" className="toast-close" aria-label="Закрыть уведомление" onClick={() => setToast(null)}>
            <X size={14} />
          </button>
        </div>
      </main>

      {settingsOpen && (
        <SettingsModal
          status={providerStatus}
          memory={memory}
          setMemory={setMemory}
          user={user}
          theme={theme}
          setTheme={setTheme}
          genSettings={genSettings}
          setGenSettings={setGenSettings}
          hasConversations={conversations.length > 0}
          onClearHistory={clearAllHistory}
          onOpenAuth={() => { setSettingsOpen(false); setAuthOpen(true) }}
          onLogout={() => void handleLogout()}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {authOpen && (
        <AuthModal
          onSuccess={(loggedInUser) => void handleAuthSuccess(loggedInUser)}
          onNotify={showNotice}
          onClose={() => setAuthOpen(false)}
        />
      )}
      {searchOpen && (
        <SearchModal
          conversations={conversations}
          onClose={() => setSearchOpen(false)}
          onOpen={(id) => { setSearchOpen(false); openConversation(id) }}
        />
      )}
    </div>
  )
}

function LibraryView({
  tab,
  setTab,
  memory,
  setMemory,
  conversations,
  onOpenConversation,
  onRemoveBookmark,
  onBackToChat,
}: {
  tab: LibraryTab
  setTab: (tab: LibraryTab) => void
  memory: string
  setMemory: (value: string) => void
  conversations: Conversation[]
  onOpenConversation: (id: string) => void
  onRemoveBookmark: (conversationId: string, messageId: string) => void
  onBackToChat: () => void
}) {
  const bookmarks = useMemo(() => {
    const items: Array<{ conversationId: string; conversationTitle: string; message: ChatMessage }> = []
    for (const conv of conversations) {
      for (const msg of conv.messages) {
        if (msg.bookmarked) items.push({ conversationId: conv.id, conversationTitle: conv.title, message: msg })
      }
    }
    return items
  }, [conversations])

  const files = useMemo(() => {
    const items: Array<{ conversationId: string; conversationTitle: string; attachment: Attachment }> = []
    for (const conv of conversations) {
      for (const msg of conv.messages) {
        for (const attachment of msg.attachments ?? []) {
          items.push({ conversationId: conv.id, conversationTitle: conv.title, attachment })
        }
      }
    }
    return items
  }, [conversations])

  return (
    <div className="library-container">
      <div className="library-head">
        <div>
          <div className="eyebrow">БИБЛИОТЕКА</div>
          <h2>Ваши материалы и заметки</h2>
        </div>
        <button type="button" className="btn-secondary" onClick={onBackToChat}>К диалогам</button>
      </div>
      <div className="library-tabs" role="tablist" aria-label="Разделы библиотеки">
        <button type="button" role="tab" aria-selected={tab === 'notes'} className={tab === 'notes' ? 'active' : ''} onClick={() => setTab('notes')}>
          Памятка
        </button>
        <button type="button" role="tab" aria-selected={tab === 'bookmarks'} className={tab === 'bookmarks' ? 'active' : ''} onClick={() => setTab('bookmarks')}>
          Закладки ({bookmarks.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === 'files'} className={tab === 'files' ? 'active' : ''} onClick={() => setTab('files')}>
          Файлы ({files.length})
        </button>
      </div>

      {tab === 'notes' && (
        <div className="library-card">
          <h3>Памятка для ArtAI</h3>
          <p>Эти инструкции автоматически добавляются к каждому новому запросу, чтобы ответы лучше подходили под ваш стиль работы.</p>
          <textarea
            value={memory}
            maxLength={3000}
            onChange={(event) => setMemory(event.target.value)}
            placeholder="Например: отвечай кратко на русском, приводи примеры кода на TypeScript..."
            rows={7}
          />
          <small>{memory.length} / 3000 символов · сохраняется автоматически</small>
        </div>
      )}

      {tab === 'bookmarks' && (
        bookmarks.length ? (
          <div className="library-list">
            {bookmarks.map(({ conversationId, conversationTitle, message }) => (
              <div className="library-item" key={message.id}>
                <div className="library-item-meta">
                  <button type="button" className="library-link" onClick={() => onOpenConversation(conversationId)}>
                    {conversationTitle}
                  </button>
                  <button type="button" className="msg-action-btn" onClick={() => onRemoveBookmark(conversationId, message.id)}>
                    <X size={12} /><span>Убрать</span>
                  </button>
                </div>
                <p className="library-item-text">{message.text.slice(0, 320)}{message.text.length > 320 ? '…' : ''}</p>
              </div>
            ))}
          </div>
        ) : (
          <div className="library-empty">
            <Bookmark size={22} />
            <p>Пока нет сохранённых ответов. Нажмите «Сохранить» под любым ответом ИИ, чтобы добавить его сюда.</p>
          </div>
        )
      )}

      {tab === 'files' && (
        files.length ? (
          <div className="library-list">
            {files.map(({ conversationId, conversationTitle, attachment }) => (
              <button type="button" className="library-file-row" key={attachment.id} onClick={() => onOpenConversation(conversationId)}>
                {attachment.kind === 'image' && attachment.data ? <img src={attachment.data} alt={attachment.name} /> : <FileText size={18} />}
                <span>
                  <strong>{attachment.name}</strong>
                  <small>{conversationTitle}</small>
                </span>
                <ArrowRight size={14} />
              </button>
            ))}
          </div>
        ) : (
          <div className="library-empty">
            <Paperclip size={22} />
            <p>Прикреплённые изображения, PDF и текстовые файлы из ваших диалогов появятся здесь.</p>
          </div>
        )
      )}
    </div>
  )
}

function Composer({
  value,
  setValue,
  onSubmit,
  inputRef,
  onKeyDown,
  resize,
  provider,
  models,
  availableModels,
  setModels,
  disabled,
  onStop,
  attachments,
  onFiles,
  onRemoveAttachment,
  webSearch,
  onToggleSearch,
  onVoiceUnavailable,
}: {
  value: string
  setValue: (value: string) => void
  onSubmit: () => void
  inputRef: React.RefObject<HTMLTextAreaElement | null>
  onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void
  resize: () => void
  provider: Provider
  models: Record<ModelProvider, string>
  availableModels: Record<ModelProvider, string[]>
  setModels: (models: Record<ModelProvider, string>) => void
  disabled: boolean
  onStop?: () => void
  attachments: Attachment[]
  onFiles: (files: File[]) => void
  onRemoveAttachment: (id: string) => void
  webSearch: boolean
  onToggleSearch: () => void
  onVoiceUnavailable: () => void
}) {
  const activeProvider: ModelProvider = provider === 'gemini' ? 'gemini' : 'openai'
  const activeList = availableModels[activeProvider]
  const activeFallback = models[activeProvider]
  const modelOptions = useMemo(
    () => (activeList.length ? activeList : [activeFallback]),
    [activeList, activeFallback],
  )
  const { primary: primaryModels, rest: otherModels } = useMemo(
    () => partitionModels(activeProvider, modelOptions),
    [activeProvider, modelOptions],
  )
  const filePickerRef = useRef<HTMLInputElement>(null)
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const [listening, setListening] = useState(false)

  function toggleVoice() {
    if (listening) { recognitionRef.current?.stop(); setListening(false); return }
    const voiceWindow = window as SpeechWindow
    const Recognition = voiceWindow.SpeechRecognition ?? voiceWindow.webkitSpeechRecognition
    if (!Recognition) { onVoiceUnavailable(); return }
    const recognition = new Recognition()
    recognitionRef.current = recognition
    recognition.lang = 'ru-RU'
    recognition.interimResults = false
    recognition.onresult = (event) => {
      const transcript = Array.from(event.results).map((result) => result[0]?.transcript ?? '').join(' ').trim()
      if (transcript) setValue(value ? `${value.trim()} ${transcript}` : transcript)
    }
    recognition.onerror = () => setListening(false)
    recognition.onend = () => setListening(false)
    recognition.start()
    setListening(true)
  }

  function receiveFiles(event: React.ChangeEvent<HTMLInputElement>) {
    if (event.currentTarget.files) onFiles(Array.from(event.currentTarget.files))
    event.currentTarget.value = ''
  }

  return (
    <div className="composer-card">
      <input ref={filePickerRef} className="file-picker" type="file" accept="image/*,.pdf,.txt,.md,.csv,.json,.html,.xml" multiple onChange={receiveFiles} />
      {attachments.length > 0 && (
        <div className="attachment-tray">
          {attachments.map((attachment) => (
            <div className="attachment-chip" key={attachment.id}>
              {attachment.kind === 'image' && attachment.data ? <img src={attachment.data} alt="" /> : <FileText size={14} />}
              <span>{attachment.name}</span>
              <button type="button" aria-label={`Убрать ${attachment.name}`} onClick={() => onRemoveAttachment(attachment.id)}><X size={13} /></button>
            </div>
          ))}
        </div>
      )}
      <textarea
        ref={inputRef}
        value={value}
        onChange={(event) => { setValue(event.target.value); resize() }}
        onKeyDown={onKeyDown}
        placeholder="Напишите сообщение…"
        rows={1}
        aria-label="Сообщение"
      />
      <div className="composer-toolbar">
        <div className="composer-tools">
          <button type="button" className="tool-button" aria-label="Добавить файл или изображение" title="PDF, текстовые файлы и изображения" onClick={() => filePickerRef.current?.click()}><Paperclip size={16} /></button>
          <button type="button" className="tool-button" aria-label="Добавить изображение" title="Изображения до 20 МБ" onClick={() => filePickerRef.current?.click()}><ImagePlus size={16} /></button>
          <button
            type="button"
            className={`tool-button search-toggle ${webSearch ? 'search-on' : ''}`}
            aria-label="Искать в интернете"
            aria-pressed={webSearch}
            title={webSearch ? 'Поиск в интернете включён' : 'Включить поиск в интернете'}
            onClick={onToggleSearch}
          >
            <Globe size={15} />
            {webSearch && <span className="web-badge">Веб</span>}
          </button>
          <span className="tool-divider" />
          <label className="model-select" title={provider === 'multi' ? 'Используются обе модели' : `Модель: ${models[activeProvider]}`}>
            <span className="model-select-label" aria-hidden="true">
              {provider === 'multi' ? 'Обе модели' : formatModelLabel(models[activeProvider])}
            </span>
            <select
              value={models[activeProvider]}
              onChange={(event) => setModels({ ...models, [activeProvider]: event.target.value })}
              aria-label="Выбор модели"
              disabled={provider === 'multi'}
            >
              {primaryModels.length > 0 && (
                <optgroup label="Основные">
                  {primaryModels.map((model) => (
                    <option value={model} key={model}>{formatModelLabel(model)}</option>
                  ))}
                </optgroup>
              )}
              {otherModels.length > 0 && (
                <optgroup label="Все модели">
                  {otherModels.map((model) => (
                    <option value={model} key={model}>{model}</option>
                  ))}
                </optgroup>
              )}
              {primaryModels.length === 0 && otherModels.length === 0 && modelOptions.map((model) => (
                <option value={model} key={model}>{formatModelLabel(model)}</option>
              ))}
            </select>
            <ChevronDown size={13} aria-hidden="true" />
          </label>
        </div>
        <div className="composer-right">
          <button
            type="button"
            className={`tool-button voice-button ${listening ? 'voice-listening' : ''}`}
            onClick={toggleVoice}
            aria-label={listening ? 'Остановить голосовой ввод' : 'Начать голосовой ввод'}
            title={listening ? 'Слушаю…' : 'Надиктовать сообщение'}
          >
            <AudioLines size={16} />
          </button>
          <button
            type="button"
            className={`send-button ${disabled ? 'stop-button' : ''}`}
            onClick={disabled ? onStop : onSubmit}
            aria-label={disabled ? 'Остановить генерацию' : 'Отправить сообщение'}
            disabled={!disabled && !value.trim() && !attachments.length}
          >
            {disabled ? <span className="stop-square" /> : <ArrowUp size={17} strokeWidth={2.2} />}
          </button>
        </div>
      </div>
    </div>
  )
}

function SettingsModal({
  status,
  memory,
  setMemory,
  user,
  theme,
  setTheme,
  genSettings,
  setGenSettings,
  hasConversations,
  onClearHistory,
  onOpenAuth,
  onLogout,
  onClose,
}: {
  status: ProviderStatus
  memory: string
  setMemory: (value: string) => void
  user: UserAccount | null
  theme: ThemeMode
  setTheme: (theme: ThemeMode) => void
  genSettings: GenerationSettings
  setGenSettings: (settings: GenerationSettings) => void
  hasConversations: boolean
  onClearHistory: () => void
  onOpenAuth: () => void
  onLogout: () => void
  onClose: () => void
}) {
  const [confirmClear, setConfirmClear] = useState(false)

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <section className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div className="modal-head">
          <div>
            <div className="eyebrow">НАСТРОЙКИ ПРОСТРАНСТВА</div>
            <h2 id="settings-title">Аккаунт и подключения</h2>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть"><X size={18} /></button>
        </div>

        <div className="account-box">
          <div className="account-box-info">
            {user ? <UserCheck size={17} /> : <LogIn size={17} />}
            <div>
              <strong>{user ? user.name : 'Гостевой режим'}</strong>
              <span>{user ? `${user.email} · чаты сохраняются в базе данных` : 'Войдите, чтобы сохранять чаты и памятку в базе данных'}</span>
            </div>
          </div>
          {user
            ? <button type="button" className="account-action" onClick={onLogout}><LogOut size={14} />Выйти</button>
            : <button type="button" className="account-action primary" onClick={onOpenAuth}><LogIn size={14} />Войти</button>}
        </div>

        <p className="settings-intro">Статус обновляется по реальным ответам провайдеров. Ключи хранятся только на сервере.</p>
        <ProviderCard
          name="OpenAI"
          hint="ChatGPT API · Responses"
          connected={status.openai}
          configured={status.credentials.openai}
          error={status.errors?.openai}
          health={status.health?.openai?.status}
          env="OPENAI_API_KEY"
        />
        <ProviderCard
          name="Google Gemini"
          hint="Gemini API · Generate content"
          connected={status.gemini}
          configured={status.credentials.gemini}
          error={status.errors?.gemini}
          health={status.health?.gemini?.status}
          env="GEMINI_API_KEY"
        />

        <div className="settings-group">
          <span className="settings-group-label">ОФОРМЛЕНИЕ И ГЕНЕРАЦИЯ</span>
          <div className="theme-row">
            <span>Тема интерфейса</span>
            <div className="theme-toggle" role="group" aria-label="Тема интерфейса">
              <button type="button" className={theme === 'light' ? 'active' : ''} onClick={() => setTheme('light')}>
                <Sun size={13} /><span>Светлая</span>
              </button>
              <button type="button" className={theme === 'dark' ? 'active' : ''} onClick={() => setTheme('dark')}>
                <Moon size={13} /><span>Тёмная</span>
              </button>
            </div>
          </div>
          <label className="range-field">
            <div><span>Температура (креативность)</span><strong>{genSettings.temperature.toFixed(1)}</strong></div>
            <input
              type="range"
              min={0}
              max={1.5}
              step={0.1}
              value={genSettings.temperature}
              onChange={(event) => setGenSettings({ ...genSettings, temperature: Number(event.target.value) })}
            />
          </label>
          <label className="range-field">
            <div><span>Максимум токенов в ответе</span><strong>{genSettings.maxTokens}</strong></div>
            <input
              type="range"
              min={256}
              max={4096}
              step={256}
              value={genSettings.maxTokens}
              onChange={(event) => setGenSettings({ ...genSettings, maxTokens: Number(event.target.value) })}
            />
          </label>
        </div>

        <label className="memory-field">
          <span>ПАМЯТКА ДЛЯ ARTAI</span>
          <textarea
            value={memory}
            maxLength={3000}
            onChange={(event) => setMemory(event.target.value)}
            placeholder="Например: отвечай на русском, объясняй термины и используй короткие примеры…"
          />
          <small>{user ? 'Сохраняется в базе данных вашего аккаунта.' : 'Хранится только в этом браузере. Войдите в аккаунт для сохранения в базе.'}</small>
        </label>

        {hasConversations && (
          <div className="danger-zone">
            {!confirmClear ? (
              <button type="button" className="clear-history-btn" onClick={() => setConfirmClear(true)}>
                <Trash2 size={13} /><span>Очистить всю историю диалогов</span>
              </button>
            ) : (
              <div className="confirm-clear-row">
                <span>Удалить все диалоги?</span>
                <button type="button" className="btn-secondary" onClick={() => setConfirmClear(false)}>Отмена</button>
                <button type="button" className="btn-danger" onClick={() => { setConfirmClear(false); onClearHistory() }}>Удалить всё</button>
              </div>
            )}
          </div>
        )}

        <div className="settings-note">
          <CircleHelp size={16} />
          <p>{user ? 'Все ваши диалоги и памятка автоматически сохраняются в базе данных вашего аккаунта.' : 'Сейчас диалоги сохраняются только в этом браузере. Создайте аккаунт или войдите, чтобы привязать чаты к личному профилю.'}</p>
        </div>
        <button type="button" className="modal-done" onClick={onClose}>Готово <Check size={15} /></button>
      </section>
    </div>
  )
}

function AuthModal({
  onSuccess,
  onNotify,
  onClose,
}: {
  onSuccess: (user: UserAccount) => void
  onNotify: (text: string) => void
  onClose: () => void
}) {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (submitting) return
    setError('')
    setSubmitting(true)
    try {
      const endpoint = mode === 'login' ? '/api/auth/login' : '/api/auth/register'
      const body = mode === 'login' ? { email, password } : { name, email, password }
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || !data?.user) {
        setError(data?.error || 'Не удалось выполнить запрос.')
        return
      }
      onSuccess(data.user)
    } catch {
      setError('Ошибка соединения с сервером.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="modal-backdrop auth-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <section className="settings-modal auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title">
        <div className="modal-head">
          <div>
            <div className="eyebrow">ЛИЧНЫЙ КАБИНЕТ</div>
            <h2 id="auth-title">{mode === 'login' ? 'Вход в ArtAI' : 'Регистрация'}</h2>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть"><X size={18} /></button>
        </div>
        <div className="auth-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={mode === 'login'} className={mode === 'login' ? 'active' : ''} onClick={() => { setMode('login'); setError('') }}>Вход</button>
          <button type="button" role="tab" aria-selected={mode === 'register'} className={mode === 'register' ? 'active' : ''} onClick={() => { setMode('register'); setError('') }}>Регистрация</button>
        </div>
        <form className="auth-form" onSubmit={(event) => void handleSubmit(event)}>
          {mode === 'register' && (
            <label className="auth-field">
              <span>ИМЯ</span>
              <input
                type="text"
                autoComplete="name"
                required
                minLength={2}
                maxLength={60}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Как к вам обращаться"
              />
            </label>
          )}
          <label className="auth-field">
            <span>EMAIL</span>
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="you@example.com"
            />
          </label>
          <label className="auth-field">
            <span className="auth-label-row">
              <span>ПАРОЛЬ</span>
              {mode === 'login' && (
                <button
                  type="button"
                  className="forgot-link"
                  onClick={() => onNotify('Сброс пароля пока доступен через администратора сервиса.')}
                >
                  Забыли пароль?
                </button>
              )}
            </span>
            <div className="password-input-wrap">
              <input
                type={showPassword ? 'text' : 'password'}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                required
                minLength={mode === 'register' ? 6 : undefined}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={mode === 'register' ? 'Минимум 6 символов' : 'Введите пароль'}
              />
              <button
                type="button"
                className="password-toggle"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
              >
                {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          </label>
          {error && <p className="auth-error" role="alert">{error}</p>}
          <button className="modal-done" type="submit" disabled={submitting}>
            {submitting ? 'Подождите…' : mode === 'login' ? 'Войти' : 'Создать аккаунт'}
          </button>
          <p className="auth-legal">
            Продолжая, вы соглашаетесь с{' '}
            <button type="button" onClick={() => onNotify('Условия использования: не передавайте конфиденциальные данные в сторонние ИИ-сервисы.')}>
              условиями использования
            </button>{' '}
            и{' '}
            <button type="button" onClick={() => onNotify('Политика конфиденциальности: ваши чаты хранятся локально или в базе вашего аккаунта.')}>
              политикой конфиденциальности
            </button>.
          </p>
        </form>
      </section>
    </div>
  )
}

function ProviderCard({
  name,
  hint,
  connected,
  configured,
  error,
  health,
  env,
}: {
  name: string
  hint: string
  connected: boolean
  configured: boolean
  error?: string | null
  health?: HealthState
  env: string
}) {
  const effective: HealthState = health
    ?? (!configured ? 'missing_key' : error === 'invalid_key' ? 'invalid_key' : connected ? 'available' : 'unavailable')

  const badgeMeta: Record<HealthState, { label: string; tone: string }> = {
    available: { label: 'Доступно', tone: 'connected' },
    rate_limit: { label: 'Временный лимит', tone: 'warning' },
    quota: { label: 'Недостаточно средств / квоты', tone: 'error' },
    invalid_key: { label: 'Ключ отклонён', tone: 'error' },
    missing_key: { label: 'Ключ не задан', tone: 'muted' },
    unavailable: { label: 'Временно недоступно', tone: 'warning' },
  }

  const { label, tone } = badgeMeta[effective]

  return (
    <div className="provider-card">
      <div className="provider-symbol">{name === 'OpenAI' ? 'O' : 'G'}</div>
      <div className="provider-card-copy">
        <strong>{name}</strong>
        <span>{hint}</span>
        <code>{env}</code>
      </div>
      <span className={`connection-badge ${tone}`}><i />{label}</span>
    </div>
  )
}

function SearchModal({
  conversations,
  onClose,
  onOpen,
}: {
  conversations: Conversation[]
  onClose: () => void
  onOpen: (id: string) => void
}) {
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => { inputRef.current?.focus() }, [])
  const results = conversations
    .filter((conversation) => `${conversation.title} ${conversation.messages.map((message) => message.text).join(' ')}`.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 8)
  return (
    <div className="modal-backdrop search-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <section className="search-modal" role="dialog" aria-modal="true" aria-label="Поиск по диалогам">
        <div className="search-field">
          <Search size={18} />
          <input ref={inputRef} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Найти в диалогах…" />
          <kbd>ESC</kbd>
        </div>
        <div className="search-results">
          {results.length ? results.map((conversation) => (
            <button type="button" key={conversation.id} onClick={() => onOpen(conversation.id)}>
              <Clock3 size={15} />
              <span>
                <strong>{conversation.title}</strong>
                <small>{pluralRu(conversation.messages.length, 'сообщение', 'сообщения', 'сообщений')}</small>
              </span>
              <ArrowRight size={14} />
            </button>
          )) : <p>{query ? 'Ничего не найдено.' : 'Начните вводить запрос.'}</p>}
        </div>
      </section>
    </div>
  )
}
