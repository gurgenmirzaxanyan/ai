import express from 'express'
import OpenAI from 'openai'
import dotenv from 'dotenv'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  authenticateUser,
  createSession,
  createUser,
  deleteSession,
  deleteUserConversation,
  getUserBySessionToken,
  listUserConversations,
  saveUserConversation,
  updateUserMemory,
} from './db.js'

dotenv.config()

const app = express()
const port = Number(process.env.PORT || 3001)
const openaiKey = process.env.OPENAI_API_KEY
const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY
const openai = openaiKey ? new OpenAI({ apiKey: openaiKey, timeout: 120_000, maxRetries: 1 }) : null
const __dirname = path.dirname(fileURLToPath(import.meta.url))

app.disable('x-powered-by')
app.use(express.json({ limit: '4mb' }))

const SESSION_COOKIE = 'artai_session'

function readSessionToken(request) {
  const rawCookie = request.headers.cookie
  if (!rawCookie) return null
  for (const part of rawCookie.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === SESSION_COOKIE) return decodeURIComponent(rest.join('='))
  }
  return null
}

function setSessionCookie(response, token, expiresAt) {
  response.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    expires: new Date(expiresAt),
  })
}

async function requireAuth(request, response) {
  const user = await getUserBySessionToken(readSessionToken(request))
  if (!user) {
    response.status(401).json({ error: 'Войдите в аккаунт, чтобы синхронизировать чаты.' })
    return null
  }
  return user
}

const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite'
const GEMINI_PREFERRED_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
]

function isSupportedGeminiChatModel(id) {
  if (!/^(gemini|gemma)-/.test(id)) return false
  if (/(tts|image|transcribe|robotics|lyria|nano-banana|embedding|aqa|bisection|2\.5-flash|4-neon)/i.test(id)) return false
  return true
}

function sortGeminiModels(models) {
  const rank = (id) => {
    const index = GEMINI_PREFERRED_MODELS.indexOf(id)
    return index === -1 ? GEMINI_PREFERRED_MODELS.length : index
  }
  return [...models].sort((a, b) => rank(a) - rank(b) || b.localeCompare(a))
}

let modelCache = { expiresAt: 0, value: null }
let modelLoadPromise = null
async function getProviderData() {
  if (modelCache.value && modelCache.expiresAt > Date.now()) return modelCache.value
  if (modelLoadPromise) return modelLoadPromise
  modelLoadPromise = Promise.all([
    openai ? openai.models.list().then((page) => ({ models: page.data.map((model) => model.id).filter((id) => /^(gpt-|o[1-9])/.test(id)).sort().reverse(), error: null })).catch((error) => ({ models: [], error: error?.status === 401 ? 'invalid_key' : 'unavailable' })) : Promise.resolve({ models: [], error: 'missing_key' }),
    geminiKey ? fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey)}`).then(async (result) => {
      if (!result.ok) return { models: [], error: result.status === 401 || result.status === 403 ? 'invalid_key' : 'unavailable' }
      const data = await result.json()
      const all = (data.models ?? [])
        .filter((model) => model.supportedGenerationMethods?.includes('generateContent'))
        .map((model) => model.name.replace(/^models\//, ''))
      const chatModels = sortGeminiModels(all.filter(isSupportedGeminiChatModel))
      const models = chatModels.length ? chatModels : sortGeminiModels(all)
      return { models, error: models.length ? null : 'no_models' }
    }).catch(() => ({ models: [], error: 'unavailable' })) : Promise.resolve({ models: [], error: 'missing_key' }),
  ]).then(([openaiResult, geminiResult]) => {
    const value = {
      openai: openaiResult.models,
      gemini: geminiResult.models,
      credentials: { openai: Boolean(openaiKey), gemini: Boolean(geminiKey) },
      providers: { openai: openaiResult.models.length > 0, gemini: geminiResult.models.length > 0 },
      errors: { openai: openaiResult.error, gemini: geminiResult.error },
    }
    modelCache = { expiresAt: Date.now() + 60_000, value }
    return value
  }).finally(() => { modelLoadPromise = null })
  return modelLoadPromise
}

app.get('/api/status', async (_request, response) => {
  response.setHeader('Cache-Control', 'no-store')
  const data = await getProviderData()
  response.json({ providers: data.providers, credentials: data.credentials, errors: data.errors })
})

app.get('/api/models', async (_request, response) => {
  const data = await getProviderData()
  response.setHeader('Cache-Control', 'private, max-age=60')
  response.json(data)
})

function writeEvent(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`)
}

function validateMessages(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) return null
  const messages = []
  for (const item of value) {
    if (!item || !['user', 'assistant'].includes(item.role) || typeof item.content !== 'string') return null
    let content = item.content.trim()
    if (!content || content.length > 20_000) return null
    const attachments = Array.isArray(item.attachments) ? item.attachments : []
    if (attachments.length > 3) return null
    const safeAttachments = []
    for (const attachment of attachments) {
      if (!attachment || typeof attachment.name !== 'string' || typeof attachment.mimeType !== 'string') return null
      if (attachment.kind === 'image') {
        if (!/^image\/(png|jpeg|webp|gif)$/.test(attachment.mimeType) || typeof attachment.data !== 'string' || attachment.data.length > 2_500_000 || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(attachment.data)) return null
        safeAttachments.push({ kind: 'image', name: attachment.name, mimeType: attachment.mimeType, data: attachment.data })
      } else if (attachment.kind === 'document' && typeof attachment.extractedText === 'string' && attachment.extractedText.length <= 60_000) {
        content += `\n\n[Файл: ${attachment.name}]\n${attachment.extractedText}`
      } else return null
    }
    messages.push({ role: item.role, content, attachments: safeAttachments })
  }
  if (messages.at(-1)?.role !== 'user') return null
  return messages
}

function chooseProvider(messages) {
  if (!openaiKey && geminiKey) return 'gemini'
  if (!geminiKey && openaiKey) return 'openai'
  if (!openaiKey && !geminiKey) return null
  const prompt = messages.at(-1)?.content.toLowerCase() ?? ''
  if (/brainstorm|creative|story|poem|visual|imagine|иде|придум|истори|стих|креатив|дизайн/.test(prompt)) return 'gemini'
  return 'openai'
}

async function streamOpenAI(response, messages, model, signal, memory, webSearch) {
  if (!openai) throw new Error('OpenAI не подключён: добавьте OPENAI_API_KEY в окружение сервера.')
  const stream = await openai.responses.create({
    model: model || 'gpt-4.1-mini',
    input: messages.map(({ role, content, attachments }) => ({
      role,
      content: role === 'user' && attachments.length
        ? [{ type: 'input_text', text: content }, ...attachments.map((attachment) => ({ type: 'input_image', image_url: attachment.data }))]
        : content,
    })),
    instructions: memory || undefined,
    tools: webSearch ? [{ type: 'web_search' }] : undefined,
    stream: true,
    store: false,
  }, { signal })
  for await (const event of stream) {
    if (event.type === 'response.output_text.delta' && event.delta) {
      writeEvent(response, { type: 'delta', text: event.delta, provider: 'openai' })
    }
    if (event.type === 'response.failed' || event.type === 'error') {
      throw new Error('OpenAI не смог завершить запрос. Проверьте доступность модели и ключ API.')
    }
  }
}

async function openGeminiStream(modelName, history, signal, memory, webSearch) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(geminiKey)}`
  return fetch(url, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: history, generationConfig: { temperature: 0.7 }, systemInstruction: memory ? { parts: [{ text: memory }] } : undefined, tools: webSearch ? [{ googleSearch: {} }] : undefined }),
  })
}

async function streamGemini(response, messages, model, signal, memory, webSearch) {
  if (!geminiKey) throw new Error('Gemini не подключён: добавьте GEMINI_API_KEY в окружение сервера.')
  const history = messages.map(({ role, content, attachments }) => ({
    role: role === 'assistant' ? 'model' : 'user',
    parts: [{ text: content }, ...attachments.map((attachment) => ({ inline_data: { mime_type: attachment.mimeType, data: attachment.data.split(',').at(-1) } }))],
  }))
  const requestedModel = (model || GEMINI_FALLBACK_MODEL).replace(/^models\//, '')
  let result = await openGeminiStream(requestedModel, history, signal, memory, webSearch)
  if ((result.status === 404 || result.status === 429) && requestedModel !== GEMINI_FALLBACK_MODEL) {
    result = await openGeminiStream(GEMINI_FALLBACK_MODEL, history, signal, memory, webSearch)
  }
  if (!result.ok || !result.body) {
    const errorText = await result.text().catch(() => '')
    if (result.status === 401 || result.status === 403) {
      throw new Error('Gemini отклонил ключ API. Проверьте GEMINI_API_KEY.')
    }
    let detail = ''
    try {
      const parsed = JSON.parse(errorText)
      if (typeof parsed?.error?.message === 'string') detail = parsed.error.message.split('\n')[0]
    } catch { /* ignore non-JSON error body */ }
    throw new Error(detail ? `Gemini: ${detail}` : 'Gemini не смог завершить запрос. Проверьте модель, лимиты и подключение.')
  }
  const reader = result.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      try {
        const chunk = JSON.parse(line.slice(6))
        const text = (chunk.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? '').join('')
        if (text) writeEvent(response, { type: 'delta', text, provider: 'gemini' })
        if (chunk.promptFeedback?.blockReason) throw new Error('Gemini не обработал этот запрос. Измените формулировку и попробуйте снова.')
      } catch (error) {
        if (error instanceof SyntaxError) continue
        throw error
      }
    }
  }
}

app.post('/api/chat', async (request, response) => {
  const messages = validateMessages(request.body?.messages)
  if (!messages) return response.status(400).json({ error: 'Сообщение пустое или имеет неподдерживаемый формат.' })
  const requested = request.body?.provider
  const provider = requested === 'auto' ? chooseProvider(messages) : requested
  if (!['openai', 'gemini', 'multi'].includes(provider)) return response.status(400).json({ error: 'Выберите поддерживаемого AI-провайдера.' })
  if (provider === 'multi' && (!openaiKey || !geminiKey)) {
    return response.status(503).json({ error: 'Для сравнения ответов подключите оба ключа: OPENAI_API_KEY и GEMINI_API_KEY.' })
  }
  if (provider === 'openai' && !openaiKey) return response.status(503).json({ error: 'OpenAI не подключён. Добавьте OPENAI_API_KEY в окружение сервера.' })
  if (provider === 'gemini' && !geminiKey) return response.status(503).json({ error: 'Gemini не подключён. Добавьте GEMINI_API_KEY в окружение сервера.' })
  const memory = typeof request.body?.memory === 'string' ? request.body.memory.slice(0, 3000) : ''
  const webSearch = request.body?.webSearch === true

  response.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  response.setHeader('Cache-Control', 'no-cache, no-transform')
  response.setHeader('Connection', 'keep-alive')
  response.flushHeaders()
  const controller = new AbortController()
  response.on('close', () => { if (!response.writableEnded) controller.abort() })

  const runs = provider === 'multi'
    ? [streamOpenAI(response, messages, request.body?.models?.openai, controller.signal, memory, webSearch), streamGemini(response, messages, request.body?.models?.gemini, controller.signal, memory, webSearch)]
    : [provider === 'gemini'
      ? streamGemini(response, messages, request.body?.model, controller.signal, memory, webSearch)
      : streamOpenAI(response, messages, request.body?.model, controller.signal, memory, webSearch)]
  const providers = provider === 'multi' ? ['openai', 'gemini'] : [provider]
  await Promise.all(runs.map(async (run, index) => {
    try {
      await run
      writeEvent(response, { type: 'done', provider: providers[index] })
    } catch (error) {
      if (!controller.signal.aborted) {
        const providerName = providers[index] === 'gemini' ? 'Gemini' : 'OpenAI'
        const message = error?.status === 401 || error?.status === 403
          ? `${providerName} отклонил ключ API. Проверьте настройки подключения.`
          : error instanceof Error && !/api.?key|authorization|bearer/i.test(error.message)
            ? error.message
            : `${providerName} не смог выполнить запрос. Проверьте ключ, модель и лимиты API.`
        writeEvent(response, { type: 'error', provider: providers[index], message })
      }
    }
  }))
  if (!response.writableEnded) response.end()
})

app.get('/api/auth/me', async (request, response) => {
  response.setHeader('Cache-Control', 'no-store')
  const user = await getUserBySessionToken(readSessionToken(request))
  response.json({ user })
})

app.post('/api/auth/register', async (request, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim() : ''
  const name = typeof request.body?.name === 'string' ? request.body.name.trim() : ''
  const password = typeof request.body?.password === 'string' ? request.body.password : ''

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return response.status(400).json({ error: 'Введите корректный email.' })
  }
  if (name.length < 2 || name.length > 60) {
    return response.status(400).json({ error: 'Имя должно содержать от 2 до 60 символов.' })
  }
  if (password.length < 6 || password.length > 128) {
    return response.status(400).json({ error: 'Пароль должен содержать не менее 6 символов.' })
  }

  const created = await createUser({ email, name, password })
  if (created.error) return response.status(409).json({ error: created.error })

  const session = await createSession(created.user.id)
  setSessionCookie(response, session.token, session.expiresAt)
  return response.status(201).json({ user: created.user })
})

app.post('/api/auth/login', async (request, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim() : ''
  const password = typeof request.body?.password === 'string' ? request.body.password : ''
  if (!email || !password) {
    return response.status(400).json({ error: 'Введите email и пароль.' })
  }

  const user = await authenticateUser({ email, password })
  if (!user) {
    return response.status(401).json({ error: 'Неверный email или пароль.' })
  }

  const session = await createSession(user.id)
  setSessionCookie(response, session.token, session.expiresAt)
  return response.json({ user })
})

app.post('/api/auth/logout', async (request, response) => {
  const token = readSessionToken(request)
  if (token) await deleteSession(token)
  response.clearCookie(SESSION_COOKIE, { path: '/' })
  return response.json({ ok: true })
})

app.patch('/api/user/memory', async (request, response) => {
  const user = await requireAuth(request, response)
  if (!user) return
  if (typeof request.body?.memory !== 'string') {
    return response.status(400).json({ error: 'Некорректный формат памятки.' })
  }
  const memory = await updateUserMemory(user.id, request.body.memory)
  return response.json({ memory })
})

app.get('/api/conversations', async (request, response) => {
  response.setHeader('Cache-Control', 'no-store')
  const user = await requireAuth(request, response)
  if (!user) return
  return response.json({ conversations: await listUserConversations(user.id) })
})

app.put('/api/conversations/:id', async (request, response) => {
  const user = await requireAuth(request, response)
  if (!user) return
  const id = String(request.params.id || '').trim()
  if (!id || id.length > 80) {
    return response.status(400).json({ error: 'Некорректный идентификатор диалога.' })
  }
  const result = await saveUserConversation(user.id, {
    id,
    title: request.body?.title,
    updatedAt: request.body?.updatedAt,
    messages: request.body?.messages,
  })
  if (result.error === 'forbidden') {
    return response.status(403).json({ error: 'Нет доступа к этому диалогу.' })
  }
  return response.json({ ok: true })
})

app.delete('/api/conversations/:id', async (request, response) => {
  const user = await requireAuth(request, response)
  if (!user) return
  const deleted = await deleteUserConversation(user.id, String(request.params.id || ''))
  return response.json({ ok: true, deleted })
})

if (process.env.NODE_ENV === 'production' && !process.env.VERCEL) {
  const dist = path.resolve(__dirname, '../dist')
  app.use(express.static(dist))
  app.get(/.*/, (_request, response) => response.sendFile(path.join(dist, 'index.html')))
}

if (!process.env.VERCEL) {
  app.listen(port, () => console.log(`ArtAI server listening on http://localhost:${port}`))
}

export default app
