import { useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowRight, ArrowUp, AudioLines, BookOpen, Check,
  ChevronDown, CircleHelp, Clock3, FileText, ImagePlus, Layers2,
  LogIn, LogOut, Menu, MessageSquare, MoreHorizontal, Paperclip, Plus, Search, Settings2,
  Sparkles, SquarePen, Trash2, UserCheck, X,
} from 'lucide-react'
import './App.css'

type Provider = 'openai' | 'gemini' | 'multi' | 'auto'
type ModelProvider = 'openai' | 'gemini'
type Attachment = { id: string; name: string; mimeType: string; kind: 'image' | 'document'; data?: string; extractedText?: string }
type ChatMessage = { id: string; role: 'user' | 'assistant'; text: string; provider?: ModelProvider; streaming?: boolean; attachments?: Attachment[] }
type Conversation = { id: string; title: string; messages: ChatMessage[]; updatedAt: number }
type ProviderStatus = { openai: boolean; gemini: boolean; credentials: { openai: boolean; gemini: boolean }; errors?: { openai?: string | null; gemini?: string | null } }
type UserAccount = { id: string; email: string; name: string; memory: string }
type SpeechResult = { 0?: { transcript?: string } }
type SpeechRecognitionLike = { lang: string; interimResults: boolean; onresult: ((event: { results: ArrayLike<SpeechResult> }) => void) | null; onerror: (() => void) | null; onend: (() => void) | null; start: () => void; stop: () => void }
type SpeechWindow = Window & { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike }

const STORAGE_KEY = 'artai.workspace.v1'
const modelDefaults: Record<ModelProvider, string> = { openai: 'gpt-4.1-mini', gemini: 'gemini-3.5-flash-lite' }
const ideas = [
  { icon: Layers2, title: 'Разобрать сложную тему', prompt: 'Объясни мне сложную тему простыми словами и постепенно углубляйся в детали.' },
  { icon: FileText, title: 'Собрать идею в план', prompt: 'Помоги превратить мою идею в понятный пошаговый план.' },
  { icon: Sparkles, title: 'Найти новый взгляд', prompt: 'Предложи несколько неожиданных и полезных взглядов на задачу.' },
]

function makeId() { return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}` }
function loadConversations(): Conversation[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((item): item is Conversation => item && typeof item.id === 'string' && Array.isArray(item.messages)) : []
  } catch { return [] }
}

function providerName(provider?: ModelProvider) { return provider === 'gemini' ? 'Gemini' : 'ChatGPT' }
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

export default function App() {
  const [conversations, setConversations] = useState<Conversation[]>(loadConversations)
  const [activeId, setActiveId] = useState<string | null>(null)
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
  const [providerStatus, setProviderStatus] = useState<ProviderStatus>({ openai: false, gemini: false, credentials: { openai: false, gemini: false } })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [authOpen, setAuthOpen] = useState(false)
  const [user, setUser] = useState<UserAccount | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const [sending, setSending] = useState(false)
  const [speakingId, setSpeakingId] = useState<string | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const conversationsRef = useRef<Conversation[]>(conversations)
  useEffect(() => { conversationsRef.current = conversations }, [conversations])

  const active = conversations.find((conversation) => conversation.id === activeId) ?? null
  const messages = useMemo(() => active?.messages ?? [], [active])
  const recent = useMemo(() => [...conversations].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10), [conversations])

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
      if (data?.providers) setProviderStatus({ ...data.providers, credentials: data.credentials ?? { openai: false, gemini: false }, errors: data.errors })
    }).catch(() => setProviderStatus({ openai: false, gemini: false, credentials: { openai: false, gemini: false } }))
    fetch('/api/models').then((response) => response.ok ? response.json() : null).then((data) => {
      if (!data) return
      const openaiModels = Array.isArray(data.openai) ? data.openai : []
      const geminiModels = Array.isArray(data.gemini) ? data.gemini : []
      if (data.providers) setProviderStatus({ ...data.providers, credentials: data.credentials ?? { openai: false, gemini: false }, errors: data.errors })
      setAvailableModels({ openai: openaiModels, gemini: geminiModels })
      setModels((current) => ({
        openai: openaiModels.includes(current.openai) ? current.openai : openaiModels.find((name: string) => /mini/.test(name)) ?? openaiModels[0] ?? current.openai,
        gemini: geminiModels.includes(current.gemini) ? current.gemini : geminiModels.find((name: string) => /flash/i.test(name)) ?? geminiModels[0] ?? current.gemini,
      }))
    }).catch(() => undefined)
  }, [])
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }) }, [messages])
  useEffect(() => {
    const handleKeys = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setSearchOpen(true) }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'j') { event.preventDefault(); startNewChat() }
      if (event.key === 'Escape') { setSettingsOpen(false); setAuthOpen(false); setSearchOpen(false); setSidebarOpen(false) }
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
    const convRes = await fetch('/api/conversations').then((r) => r.ok ? r.json() : null).catch(() => null)
    const dbConversations: Conversation[] = Array.isArray(convRes?.conversations) ? convRes.conversations : []
    if (dbConversations.length === 0 && guestConversations.length > 0) {
      await Promise.all(guestConversations.map((conv) => fetch(`/api/conversations/${encodeURIComponent(conv.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: conv.title, updatedAt: conv.updatedAt, messages: conv.messages }),
      }).catch(() => undefined)))
      setConversations(guestConversations)
      setNotice(`Вы вошли как ${loggedInUser.name}. Локальные чаты перенесены в аккаунт.`)
    } else {
      setConversations(dbConversations)
      setNotice(`Вы вошли как ${loggedInUser.name}.`)
    }
  }

  async function handleLogout() {
    abortRef.current?.abort()
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined)
    setUser(null)
    setActiveId(null)
    setConversations(loadConversations())
    setMemory(localStorage.getItem('artai.memory.v1') ?? '')
    setSettingsOpen(false)
    setNotice('Вы вышли из аккаунта.')
  }

  function patchConversation(id: string, update: (conversation: Conversation) => Conversation) {
    setConversations((all) => all.map((conversation) => conversation.id === id ? update(conversation) : conversation))
  }
  function startNewChat() { abortRef.current?.abort(); setSending(false); setDraft(''); setAttachments([]); setActiveId(null); setSidebarOpen(false); window.setTimeout(() => inputRef.current?.focus(), 50) }
  function openConversation(id: string) { abortRef.current?.abort(); setSending(false); setActiveId(id); setSidebarOpen(false) }
  function updateMessage(conversationId: string, messageId: string, update: (message: ChatMessage) => ChatMessage) {
    patchConversation(conversationId, (conversation) => ({ ...conversation, messages: conversation.messages.map((message) => message.id === messageId ? update(message) : message) }))
  }

  async function addFiles(files: File[]) {
    const available = Math.max(0, 3 - attachments.length)
    if (!available) { setNotice('К одному сообщению можно прикрепить до 3 файлов.'); return }
    for (const file of files.slice(0, available)) {
      try { const attachment = await prepareAttachment(file); setAttachments((current) => [...current, attachment]) }
      catch (error) { setNotice(error instanceof Error ? error.message : 'Не удалось добавить файл.') }
    }
  }

  async function submitMessage(text = draft) {
    const content = text.trim() || (attachments.length ? 'Пожалуйста, изучи приложенные материалы и помоги мне разобраться.' : '')
    if (!content || sending) return
    const conversationId = active?.id ?? makeId()
    const createdAt = Date.now()
    const userMessage: ChatMessage = { id: makeId(), role: 'user', text: content, attachments }
    const previousMessages = active?.messages ?? []
    const autoProvider: ModelProvider = providerStatus.gemini && /brainstorm|creative|story|poem|visual|imagine|иде|придум|истори|стих|креатив|дизайн/i.test(content) ? 'gemini' : providerStatus.openai ? 'openai' : 'gemini'
    const effectiveProvider: ModelProvider = provider === 'gemini' ? 'gemini' : provider === 'auto' ? autoProvider : 'openai'
    const assistantTargets: { id: string; provider: ModelProvider }[] = provider === 'multi'
      ? (['openai', 'gemini'] as ModelProvider[]).map((name) => ({ id: makeId(), provider: name }))
      : [{ id: makeId(), provider: effectiveProvider }]

    const newConversation: Conversation = active
      ? { ...active, messages: [...previousMessages, userMessage, ...assistantTargets.map(({ id, provider: name }) => ({ id, role: 'assistant' as const, text: '', provider: name, streaming: true }))], updatedAt: createdAt }
      : { id: conversationId, title: content.slice(0, 54) || 'Новый диалог', messages: [userMessage, ...assistantTargets.map(({ id, provider: name }) => ({ id, role: 'assistant' as const, text: '', provider: name, streaming: true }))], updatedAt: createdAt }
    setConversations((all) => active ? all.map((item) => item.id === conversationId ? newConversation : item) : [newConversation, ...all])
    setActiveId(conversationId)
    setDraft('')
    setAttachments([])
    setSending(true)
    setNotice('')
    const controller = new AbortController()
    abortRef.current = controller
    const selectedProvider = provider === 'multi' ? 'multi' : provider
    const model = effectiveProvider === 'gemini' ? models.gemini : models.openai
    try {
      const response = await fetch('/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ provider: selectedProvider, model, models, memory, webSearch, messages: [...previousMessages, userMessage].map(({ role, text: value, attachments: attached }) => ({ role, content: value, attachments: attached ?? [] })) }),
      })
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.error || 'Не удалось подключиться к сервису. Проверьте настройки сервера.')
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let hadError = false
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const events = buffer.split('\n\n')
        buffer = events.pop() ?? ''
        for (const event of events) {
          const line = event.split('\n').find((part) => part.startsWith('data: '))
          if (!line) continue
          const data = JSON.parse(line.slice(6)) as { type: string; text?: string; provider?: ModelProvider; message?: string }
          const targetProvider = data.provider ?? assistantTargets[0].provider
          const target = assistantTargets.find(({ provider: name }) => name === targetProvider) ?? assistantTargets[0]
          if (data.type === 'delta' && data.text) updateMessage(conversationId, target.id, (message) => ({ ...message, text: message.text + data.text }))
          if (data.type === 'error') {
            hadError = true
            updateMessage(conversationId, target.id, (message) => ({ ...message, text: message.text || `Не получилось получить ответ. ${data.message ?? ''}`, streaming: false }))
          }
          if (data.type === 'done') updateMessage(conversationId, target.id, (message) => ({ ...message, streaming: false }))
        }
      }
      if (!hadError) assistantTargets.forEach(({ id }) => updateMessage(conversationId, id, (message) => ({ ...message, streaming: false })))
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      const message = error instanceof Error ? error.message : 'Не удалось получить ответ.'
      assistantTargets.forEach(({ id }) => updateMessage(conversationId, id, (item) => ({ ...item, text: item.text || `Проверьте соединение и настройки. ${message}`, streaming: false })))
    } finally {
      setSending(false)
      abortRef.current = null
      const finalUpdatedAt = Date.now()
      patchConversation(conversationId, (conversation) => ({ ...conversation, updatedAt: finalUpdatedAt }))
      const latest = conversationsRef.current.find((conversation) => conversation.id === conversationId)
      if (latest) persistConversation({ ...latest, updatedAt: finalUpdatedAt })
    }
  }

  function stopGeneration() { abortRef.current?.abort(); setSending(false); if (activeId) patchConversation(activeId, (conversation) => ({ ...conversation, messages: conversation.messages.map((message) => ({ ...message, streaming: false })) })) }
  function deleteConversation(id: string) {
    setConversations((all) => all.filter((conversation) => conversation.id !== id))
    if (activeId === id) setActiveId(null)
    if (user) void fetch(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined)
  }
  function toggleSpeech(message: ChatMessage) {
    if (!('speechSynthesis' in window)) { setNotice('Озвучивание не поддерживается этим браузером.'); return }
    if (speakingId === message.id) { window.speechSynthesis.cancel(); setSpeakingId(null); return }
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(message.text.replace(/[`*_#>]/g, ' '))
    utterance.lang = 'ru-RU'
    utterance.onend = () => setSpeakingId(null)
    utterance.onerror = () => setSpeakingId(null)
    setSpeakingId(message.id)
    window.speechSynthesis.speak(utterance)
  }
  function resizeInput() { const element = inputRef.current; if (element) { element.style.height = 'auto'; element.style.height = `${Math.min(element.scrollHeight, 180)}px` } }
  function sendOnEnter(event: React.KeyboardEvent<HTMLTextAreaElement>) { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submitMessage() } }
  const chatMode = messages.length > 0

  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? 'sidebar-open' : ''}`}>
        <div className="brand-row">
          <div className="brand-mark"><span /><span /><span /></div>
          <div><div className="brand-name">artai<span>.</span></div><div className="brand-caption">СТУДИЯ ИНТЕЛЛЕКТА</div></div>
          <button className="icon-button mobile-close" aria-label="Закрыть меню" onClick={() => setSidebarOpen(false)}><X size={18} /></button>
        </div>
        <button className="new-chat" onClick={startNewChat}><SquarePen size={16} strokeWidth={1.8} /><span>Новый диалог</span><kbd>⌘ J</kbd></button>
        <div className="sidebar-section-label">ПРОСТРАНСТВО</div>
        <nav className="primary-nav" aria-label="Основная навигация">
          <button className={!chatMode ? 'nav-item active' : 'nav-item'} onClick={startNewChat}><Sparkles size={16} /><span>Обзор</span></button>
          <button className="nav-item" onClick={() => setSearchOpen(true)}><Search size={16} /><span>Поиск</span><kbd>⌘ K</kbd></button>
          <button className="nav-item" onClick={() => setNotice('Материалы и заметки сохраняются в этом пространстве.') }><BookOpen size={16} /><span>Библиотека</span></button>
        </nav>
        <div className="history-header"><span className="sidebar-section-label">НЕДАВНИЕ</span><button className="tiny-button" aria-label="Новый диалог" onClick={startNewChat}><Plus size={15} /></button></div>
        <div className="conversation-list">
          {recent.length ? recent.map((conversation) => <div className={`conversation-row ${activeId === conversation.id ? 'selected' : ''}`} key={conversation.id}>
            <button className="conversation-open" onClick={() => openConversation(conversation.id)}><MessageSquare size={14} /><span>{conversation.title}</span></button>
            <button className="conversation-delete" aria-label={`Удалить: ${conversation.title}`} onClick={() => deleteConversation(conversation.id)}><Trash2 size={13} /></button>
          </div>) : <p className="history-empty">Ваши диалоги появятся здесь.</p>}
        </div>
        <div className="sidebar-bottom">
          <div className="connection-card"><div className="connection-title"><span className="live-dot" />ПОДКЛЮЧЕНИЕ</div>
            <div className="connection-providers"><span className={providerStatus.openai ? 'provider-on' : ''}><i />OpenAI</span><span className={providerStatus.gemini ? 'provider-on' : ''}><i />Gemini</span></div>
          </div>
          <button className="profile-button" onClick={() => user ? setSettingsOpen(true) : setAuthOpen(true)}>
            <div className="profile-avatar">{user ? user.name.charAt(0).toUpperCase() : 'A'}</div>
            <div className="profile-copy">
              <strong>{user ? user.name : 'Войти в аккаунт'}</strong>
              <span>{user ? user.email : 'Сохранять чаты в базе данных'}</span>
            </div>
            {user ? <MoreHorizontal size={18} /> : <LogIn size={16} />}
          </button>
        </div>
      </aside>

      {sidebarOpen && <button className="sidebar-scrim" aria-label="Закрыть меню" onClick={() => setSidebarOpen(false)} />}
      <main className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button className="icon-button menu-button" aria-label="Открыть меню" onClick={() => setSidebarOpen(true)}><Menu size={18} /></button>
            <div className="breadcrumb"><span>Рабочее пространство</span><span className="breadcrumb-slash">/</span><strong>{active?.title ?? 'Обзор'}</strong></div>
          </div>
          <div className="topbar-actions"><div className="mode-selector"><span className="status-light" /><select aria-label="Режим ответа" value={provider} onChange={(event) => setProvider(event.target.value as Provider)}><option value="auto">AUTO · умный выбор</option><option value="openai">ChatGPT</option><option value="gemini">Gemini</option><option value="multi" disabled={!providerStatus.openai || !providerStatus.gemini}>MULTI · сравнить</option></select><ChevronDown size={14} /></div><button className="icon-button" aria-label="Настройки" onClick={() => setSettingsOpen(true)}><Settings2 size={17} /></button></div>
        </header>
        <section className={`work-area ${chatMode ? 'chat-work-area' : 'home-work-area'}`}>
          {!chatMode ? <div className="home-content">
            <div className="eyebrow"><span className="eyebrow-mark">✳</span> ВАШЕ ПРОСТРАНСТВО ДЛЯ МЫСЛЕЙ</div>
            <h1>Идеи любят<br /><em>ясность.</em></h1>
            <p className="home-subtitle">Спрашивайте, исследуйте, создавайте.<br className="desktop-break" /> Начните с того, что занимает ваши мысли.</p>
            <Composer value={draft} setValue={setDraft} onSubmit={() => void submitMessage()} inputRef={inputRef} onKeyDown={sendOnEnter} resize={resizeInput} provider={provider} models={models} availableModels={availableModels} setModels={setModels} disabled={sending} attachments={attachments} onFiles={(files) => void addFiles(files)} onRemoveAttachment={(id) => setAttachments((all) => all.filter((attachment) => attachment.id !== id))} webSearch={webSearch} onToggleSearch={() => setWebSearch((enabled) => !enabled)} onVoiceUnavailable={() => setNotice('Голосовой ввод доступен в браузерах с поддержкой Web Speech API.')} />
            <div className="prompt-suggestions"><span className="suggestions-label">МОЖНО НАЧАТЬ С</span><div className="suggestion-grid">{ideas.map(({ icon: Icon, title, prompt }, index) => <button className={`suggestion-card suggestion-${index + 1}`} key={title} onClick={() => { setDraft(prompt); inputRef.current?.focus() }}><span className="suggestion-icon"><Icon size={17} strokeWidth={1.7} /></span><span>{title}</span><ArrowRight size={14} className="suggestion-arrow" /></button>)}</div></div>
            <div className="home-footnote"><Sparkles size={13} /> Два взгляда на одну задачу — выберите режим сравнения сверху.</div>
          </div> : <div className="chat-column">
            <div className="message-stream" aria-live="polite">
              {messages.map((message) => <article key={message.id} className={`message message-${message.role}`}>
                {message.role === 'assistant' ? <div className="assistant-avatar"><span className={message.provider === 'gemini' ? 'gemini-avatar' : ''}>{message.provider === 'gemini' ? 'G' : <Sparkles size={14} />}</span></div> : <div className="user-avatar">Вы</div>}
                <div className="message-content">
                  <div className="message-meta"><strong>{message.role === 'assistant' ? providerName(message.provider) : 'Вы'}</strong>{message.role === 'assistant' && <><span className="model-note">{message.provider === 'gemini' ? models.gemini : models.openai}</span>{message.text && !message.streaming && <button className={`speak-button ${speakingId === message.id ? 'speaking' : ''}`} aria-label={speakingId === message.id ? 'Остановить озвучивание' : 'Озвучить ответ'} onClick={() => toggleSpeech(message)}><AudioLines size={13} /></button>}</>}</div>
                  {message.role === 'user' ? <><p className="user-text">{message.text}</p>{message.attachments?.length ? <div className="message-attachments">{message.attachments.map((attachment) => attachment.kind === 'image' ? <img key={attachment.id} src={attachment.data} alt={attachment.name} title={attachment.name} /> : <span key={attachment.id}><FileText size={13} />{attachment.name}</span>)}</div> : null}</> : <div className="assistant-text">{message.text ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.text}</ReactMarkdown> : message.streaming ? <div className="thinking"><span /><span /><span /><small>Обдумываю ответ</small></div> : <p className="muted-response">Ответ не получен.</p>}{message.streaming && message.text && <span className="stream-cursor" />}</div>}
                </div>
              </article>)}
              <div ref={bottomRef} />
            </div>
            <div className="chat-composer-wrap"><Composer value={draft} setValue={setDraft} onSubmit={() => void submitMessage()} inputRef={inputRef} onKeyDown={sendOnEnter} resize={resizeInput} provider={provider} models={models} availableModels={availableModels} setModels={setModels} disabled={sending} onStop={stopGeneration} attachments={attachments} onFiles={(files) => void addFiles(files)} onRemoveAttachment={(id) => setAttachments((all) => all.filter((attachment) => attachment.id !== id))} webSearch={webSearch} onToggleSearch={() => setWebSearch((enabled) => !enabled)} onVoiceUnavailable={() => setNotice('Голосовой ввод доступен в браузерах с поддержкой Web Speech API.')} /><div className="composer-disclaimer">ArtAI может ошибаться. Проверяйте важную информацию.</div></div>
          </div>}
        </section>
        <div className="toast" role="status" aria-live="polite" data-visible={Boolean(notice)} onAnimationEnd={() => setNotice('')}>{notice}<button aria-label="Закрыть" onClick={() => setNotice('')}><X size={14} /></button></div>
      </main>
      {settingsOpen && <SettingsModal status={providerStatus} memory={memory} setMemory={setMemory} user={user} onOpenAuth={() => { setSettingsOpen(false); setAuthOpen(true) }} onLogout={() => void handleLogout()} onClose={() => setSettingsOpen(false)} />}
      {authOpen && <AuthModal onSuccess={(loggedInUser) => void handleAuthSuccess(loggedInUser)} onClose={() => setAuthOpen(false)} />}
      {searchOpen && <SearchModal conversations={conversations} onClose={() => setSearchOpen(false)} onOpen={(id) => { setSearchOpen(false); openConversation(id) }} />}
    </div>
  )
}

function Composer({ value, setValue, onSubmit, inputRef, onKeyDown, resize, provider, models, availableModels, setModels, disabled, onStop, attachments, onFiles, onRemoveAttachment, webSearch, onToggleSearch, onVoiceUnavailable }: {
  value: string; setValue: (value: string) => void; onSubmit: () => void; inputRef: React.RefObject<HTMLTextAreaElement | null>; onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void; resize: () => void; provider: Provider; models: Record<ModelProvider, string>; availableModels: Record<ModelProvider, string[]>; setModels: (models: Record<ModelProvider, string>) => void; disabled: boolean; onStop?: () => void; attachments: Attachment[]; onFiles: (files: File[]) => void; onRemoveAttachment: (id: string) => void; webSearch: boolean; onToggleSearch: () => void; onVoiceUnavailable: () => void
}) {
  const activeProvider: ModelProvider = provider === 'gemini' ? 'gemini' : 'openai'
  const modelOptions = availableModels[activeProvider].length ? availableModels[activeProvider] : [models[activeProvider]]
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
  return <div className="composer-card">
    <input ref={filePickerRef} className="file-picker" type="file" accept="image/*,.pdf,.txt,.md,.csv,.json,.html,.xml" multiple onChange={receiveFiles} />
    {attachments.length > 0 && <div className="attachment-tray">{attachments.map((attachment) => <div className="attachment-chip" key={attachment.id}>{attachment.kind === 'image' && attachment.data ? <img src={attachment.data} alt="" /> : <FileText size={14} />}<span>{attachment.name}</span><button type="button" aria-label={`Убрать ${attachment.name}`} onClick={() => onRemoveAttachment(attachment.id)}><X size={13} /></button></div>)}</div>}
    <textarea ref={inputRef} value={value} onChange={(event) => { setValue(event.target.value); resize() }} onKeyDown={onKeyDown} placeholder="Напишите, что хотите понять или создать…" rows={1} aria-label="Сообщение для ArtAI" />
    <div className="composer-toolbar"><div className="composer-tools"><button type="button" className="tool-button" aria-label="Добавить файл или изображение" title="PDF, текстовые файлы и изображения" onClick={() => filePickerRef.current?.click()}><Paperclip size={16} /></button><button type="button" className="tool-button" aria-label="Добавить изображение" title="Изображения до 20 МБ" onClick={() => filePickerRef.current?.click()}><ImagePlus size={16} /></button><button type="button" className={`tool-button search-toggle ${webSearch ? 'search-on' : ''}`} aria-label="Искать в интернете" aria-pressed={webSearch} title={webSearch ? 'Веб-поиск включён' : 'Добавить веб-поиск к ответу'} onClick={onToggleSearch}><Search size={15} /></button><span className="tool-divider" /><label className="model-select"><span>{provider === 'multi' ? 'Два провайдера' : provider === 'auto' ? 'Авто · ' + (activeProvider === 'gemini' ? 'Gemini' : 'ChatGPT') : providerName(activeProvider)}</span><select value={models[activeProvider]} onChange={(event) => setModels({ ...models, [activeProvider]: event.target.value })} aria-label="Модель">{modelOptions.map((model) => <option value={model} key={model}>{model}</option>)}</select><ChevronDown size={13} /></label></div>
      <div className="composer-right"><button className={`tool-button voice-button ${listening ? 'voice-listening' : ''}`} onClick={toggleVoice} aria-label={listening ? 'Остановить голосовой ввод' : 'Начать голосовой ввод'} title={listening ? 'Слушаю…' : 'Надиктовать сообщение'}><AudioLines size={16} /></button><button className={`send-button ${disabled ? 'stop-button' : ''}`} onClick={disabled ? onStop : onSubmit} aria-label={disabled ? 'Остановить генерацию' : 'Отправить сообщение'} disabled={!disabled && !value.trim() && !attachments.length}>{disabled ? <span className="stop-square" /> : <ArrowUp size={17} strokeWidth={2.2} />}</button></div>
    </div>
  </div>
}

function SettingsModal({ status, memory, setMemory, user, onOpenAuth, onLogout, onClose }: { status: ProviderStatus; memory: string; setMemory: (value: string) => void; user: UserAccount | null; onOpenAuth: () => void; onLogout: () => void; onClose: () => void }) {
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><section className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
    <div className="modal-head"><div><div className="eyebrow">НАСТРОЙКИ ПРОСТРАНСТВА</div><h2 id="settings-title">Аккаунт и подключения</h2></div><button className="icon-button" onClick={onClose} aria-label="Закрыть"><X size={18} /></button></div>
    <div className="account-box">
      <div className="account-box-info">
        {user ? <UserCheck size={17} /> : <LogIn size={17} />}
        <div>
          <strong>{user ? user.name : 'Гостевой режим'}</strong>
          <span>{user ? `${user.email} · чаты сохраняются в базе данных` : 'Войдите, чтобы сохранять чаты и памятку в базе данных'}</span>
        </div>
      </div>
      {user ? <button type="button" className="account-action" onClick={onLogout}><LogOut size={14} />Выйти</button> : <button type="button" className="account-action primary" onClick={onOpenAuth}><LogIn size={14} />Войти</button>}
    </div>
    <p className="settings-intro">Ключи хранятся на сервере и не отправляются в браузер.</p>
    <ProviderCard name="OpenAI" hint="ChatGPT API · Responses" connected={status.openai} configured={status.credentials.openai} error={status.errors?.openai} env="OPENAI_API_KEY" />
    <ProviderCard name="Google Gemini" hint="Gemini API · Generate content" connected={status.gemini} configured={status.credentials.gemini} error={status.errors?.gemini} env="GEMINI_API_KEY" />
    <label className="memory-field"><span>ПАМЯТКА ДЛЯ ARTAI</span><textarea value={memory} maxLength={3000} onChange={(event) => setMemory(event.target.value)} placeholder="Например: отвечай на русском, объясняй термины и используй короткие примеры…" /><small>{user ? 'Сохраняется в базе данных вашего аккаунта.' : 'Хранится только в этом браузере. Войдите в аккаунт для сохранения в базе.'}</small></label>
    <div className="settings-note"><CircleHelp size={16} /><p>{user ? 'Все ваши диалоги и памятка автоматически сохраняются в базе данных SQLite на сервере.' : 'Сейчас диалоги сохраняются только в этом браузере. Создайте аккаунт или войдите, чтобы привязать чаты к личному профилю.'}</p></div>
    <button className="modal-done" onClick={onClose}>Готово <Check size={15} /></button>
  </section></div>
}

function AuthModal({ onSuccess, onClose }: { onSuccess: (user: UserAccount) => void; onClose: () => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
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

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section className="settings-modal auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title">
      <div className="modal-head">
        <div>
          <div className="eyebrow">ЛИЧНЫЙ КАБИНЕТ</div>
          <h2 id="auth-title">{mode === 'login' ? 'Вход в ArtAI' : 'Регистрация'}</h2>
        </div>
        <button className="icon-button" onClick={onClose} aria-label="Закрыть"><X size={18} /></button>
      </div>
      <div className="auth-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={mode === 'login'} className={mode === 'login' ? 'active' : ''} onClick={() => { setMode('login'); setError('') }}>Вход</button>
        <button type="button" role="tab" aria-selected={mode === 'register'} className={mode === 'register' ? 'active' : ''} onClick={() => { setMode('register'); setError('') }}>Регистрация</button>
      </div>
      <form className="auth-form" onSubmit={(event) => void handleSubmit(event)}>
        {mode === 'register' && (
          <label className="auth-field">
            <span>ИМЯ</span>
            <input type="text" required minLength={2} maxLength={60} value={name} onChange={(event) => setName(event.target.value)} placeholder="Как к вам обращаться" />
          </label>
        )}
        <label className="auth-field">
          <span>EMAIL</span>
          <input type="email" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" />
        </label>
        <label className="auth-field">
          <span>ПАРОЛЬ</span>
          <input type="password" required minLength={6} value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Минимум 6 символов" />
        </label>
        {error && <p className="auth-error" role="alert">{error}</p>}
        <button className="modal-done" type="submit" disabled={submitting}>
          {submitting ? 'Подождите…' : mode === 'login' ? 'Войти' : 'Создать аккаунт'}
        </button>
      </form>
    </section>
  </div>
}

function ProviderCard({ name, hint, connected, configured, error, env }: { name: string; hint: string; connected: boolean; configured: boolean; error?: string | null; env: string }) {
  const label = connected ? 'Подключено' : error === 'invalid_key' ? 'Ключ отклонён' : error === 'unavailable' ? 'Проверка не удалась' : configured ? 'Модели недоступны' : 'Не подключено'
  return <div className="provider-card"><div className="provider-symbol">{name === 'OpenAI' ? 'O' : 'G'}</div><div className="provider-card-copy"><strong>{name}</strong><span>{hint}</span><code>{env}</code></div><span className={`connection-badge ${connected ? 'connected' : ''}`}><i />{label}</span></div>
}

function SearchModal({ conversations, onClose, onOpen }: { conversations: Conversation[]; onClose: () => void; onOpen: (id: string) => void }) {
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => { inputRef.current?.focus() }, [])
  const results = conversations.filter((conversation) => `${conversation.title} ${conversation.messages.map((message) => message.text).join(' ')}`.toLowerCase().includes(query.toLowerCase())).slice(0, 8)
  return <div className="modal-backdrop search-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><section className="search-modal" role="dialog" aria-modal="true" aria-label="Поиск по диалогам"><div className="search-field"><Search size={18} /><input ref={inputRef} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Найти в диалогах…" /><kbd>ESC</kbd></div><div className="search-results">{results.length ? results.map((conversation) => <button key={conversation.id} onClick={() => onOpen(conversation.id)}><Clock3 size={15} /><span><strong>{conversation.title}</strong><small>{conversation.messages.length} сообщений</small></span><ArrowRight size={14} /></button>) : <p>{query ? 'Ничего не найдено.' : 'Начните вводить запрос.'}</p>}</div></section></div>
}
