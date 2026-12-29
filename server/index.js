import express from 'express'
import OpenAI from 'openai'
import dotenv from 'dotenv'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  authenticateUser,
  createSession,
  createUser,
  deleteAllUserConversations,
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
const openai = openaiKey ? new OpenAI({ apiKey: openaiKey, timeout: 90_000, maxRetries: 0 }) : null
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

// Preferred primary models pinned in the "Основные" optgroup; all API models are still returned.
const OPENAI_DEFAULT_MODEL = 'gpt-4.1-mini'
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

const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite'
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

// Known deprecation / quota / overload alternatives used ONLY after the requested model fails.
const GEMINI_MODEL_ALTERNATIVES = {
  'gemini-4-argon': ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
  'gemini-4-carbon': ['gemini-4-hydrogen', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'],
  'gemini-4-neon': ['gemini-4-hydrogen', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'],
  'gemini-4-helium': ['gemini-4-hydrogen', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'],
  'gemini-2.5-flash': ['gemini-3.5-flash-lite', 'gemini-3.5-flash'],
}

function getGeminiRetryChain(requestedModel) {
  const custom = GEMINI_MODEL_ALTERNATIVES[requestedModel] ?? []
  return [...new Set([requestedModel, ...custom, 'gemini-4-hydrogen', 'gemini-3.5-flash-lite'])]
}

function sortOpenAIModels(allIds) {
  const unique = [...new Set(allIds)]
  const primarySet = new Set(OPENAI_PRIMARY_MODELS)
  const primary = OPENAI_PRIMARY_MODELS.filter((id) => unique.includes(id))
  const rest = unique.filter((id) => !primarySet.has(id)).sort((a, b) => a.localeCompare(b))
  return [...primary, ...rest]
}

function sortGeminiModels(allIds) {
  const unique = [...new Set(allIds)]
  const primaryFixed = GEMINI_PRIMARY_MODELS.filter((id) => unique.includes(id))
  const gemini4 = unique
    .filter((id) => /^gemini-4-/i.test(id) && !GEMINI_PRIMARY_MODELS.includes(id))
    .sort((a, b) => a.localeCompare(b))
  const primary = [...primaryFixed, ...gemini4]
  const primarySet = new Set(primary)
  const rest = unique.filter((id) => !primarySet.has(id)).sort((a, b) => a.localeCompare(b))
  return [...primary, ...rest]
}

function defaultModelFor(provider) {
  return provider === 'gemini' ? GEMINI_FALLBACK_MODEL : OPENAI_DEFAULT_MODEL
}

// Runtime health tracking reflecting real API responses
const providerHealth = {
  openai: {
    status: openaiKey ? 'available' : 'missing_key',
    updatedAt: 0,
  },
  gemini: {
    status: geminiKey ? 'available' : 'missing_key',
    updatedAt: 0,
  },
}

function setProviderHealth(provider, status) {
  if (provider !== 'openai' && provider !== 'gemini') return
  providerHealth[provider] = { status, updatedAt: Date.now() }
}

function getHealthSnapshot() {
  const now = Date.now()
  const result = {}
  for (const name of ['openai', 'gemini']) {
    const hasKey = name === 'openai' ? Boolean(openaiKey) : Boolean(geminiKey)
    if (!hasKey) {
      result[name] = { status: 'missing_key', updatedAt: now }
      continue
    }
    const entry = providerHealth[name]
    // Auto-relax temporary rate limit after 90s so UI reflects recovery opportunity
    if (entry.status === 'rate_limit' && entry.updatedAt && now - entry.updatedAt > 90_000) {
      result[name] = { status: 'available', updatedAt: entry.updatedAt }
    } else {
      result[name] = entry
    }
  }
  return result
}

function classifyProviderError(error, provider, httpStatus) {
  const status = Number(httpStatus || error?.status || error?.statusCode || 0)
  const raw = String(error?.message || error?.error?.message || error || '')
  const code = String(error?.code || error?.error?.code || error?.type || '')
  const text = `${code} ${raw}`.toLowerCase()
  const label = provider === 'gemini' ? 'Gemini' : 'ChatGPT'

  if (/missing_key|не подключён|не задан/.test(text)) {
    return {
      code: 'missing_key',
      health: 'missing_key',
      retryable: false,
      fallbackable: true,
      message: `${label} не настроен на сервере.`,
    }
  }
  if (status === 401 || status === 403 || /invalid_api_key|incorrect api key|permission_denied|api key not valid|unauthenticated/.test(text)) {
    return {
      code: 'invalid_key',
      health: 'invalid_key',
      retryable: false,
      fallbackable: true,
      message: `${label} временно недоступен из-за ошибки авторизации.`,
    }
  }
  if (/insufficient_quota|no credits|billing|exceeded your current quota|credit balance|quota exceeded|payment required/.test(text) || status === 402) {
    return {
      code: 'quota',
      health: 'quota',
      retryable: false,
      fallbackable: true,
      message: `У ${label} закончился лимит или баланс. Попробуйте другой ИИ.`,
    }
  }
  if (status === 429 || /rate.?limit|too many requests|resource_exhausted/.test(text)) {
    return {
      code: 'rate_limit',
      health: 'rate_limit',
      retryable: true,
      fallbackable: true,
      message: `${label} временно перегружен. Подождите пару секунд и повторите попытку.`,
    }
  }
  if (status === 404 || /model_not_found|does not exist|not found/.test(text)) {
    return {
      code: 'model_unavailable',
      health: 'available',
      retryable: false,
      fallbackable: true,
      message: `Выбранная модель ${label} сейчас недоступна. Выберите другую модель в списке.`,
    }
  }
  if (/safety|block|blocked|content_policy|policy/.test(text)) {
    return {
      code: 'blocked',
      health: 'available',
      retryable: false,
      fallbackable: false,
      message: `${label} не смог обработать этот запрос из-за ограничений безопасности. Попробуйте переформулировать.`,
    }
  }
  if (/timeout|timed out|etimedout|aborterror/.test(text) || status === 408 || status === 504) {
    return {
      code: 'timeout',
      health: 'unavailable',
      retryable: true,
      fallbackable: true,
      message: `${label} слишком долго отвечает. Попробуйте ещё раз.`,
    }
  }
  if (status >= 500 || /overloaded|service unavailable|bad gateway|internal error/.test(text)) {
    return {
      code: 'server_error',
      health: 'unavailable',
      retryable: true,
      fallbackable: true,
      message: `Сервис ${label} временно недоступен. Повторите попытку чуть позже.`,
    }
  }
  if (/fetch failed|network|econnreset|enotfound|socket/.test(text)) {
    return {
      code: 'network_error',
      health: 'unavailable',
      retryable: true,
      fallbackable: true,
      message: `Не удалось связаться с ${label}. Проверьте подключение и попробуйте снова.`,
    }
  }
  return {
    code: 'unknown',
    health: 'unavailable',
    retryable: false,
    fallbackable: true,
    message: `${label} не смог выполнить запрос. Попробуйте повторить или выбрать другой ИИ.`,
  }
}

class ProviderError extends Error {
  constructor(classified) {
    super(classified.message)
    this.name = 'ProviderError'
    this.code = classified.code
    this.health = classified.health
    this.retryable = classified.retryable
    this.fallbackable = classified.fallbackable
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

let modelCache = { expiresAt: 0, value: null }
let modelLoadPromise = null
async function getProviderData() {
  if (modelCache.value && modelCache.expiresAt > Date.now()) {
    return { ...modelCache.value, health: getHealthSnapshot() }
  }
  if (modelLoadPromise) return modelLoadPromise
  modelLoadPromise = Promise.all([
    openai
      ? openai.models.list()
          .then((page) => {
            const all = page.data.map((model) => model.id)
            const models = sortOpenAIModels(all)
            if (providerHealth.openai.status === 'invalid_key' || providerHealth.openai.status === 'unavailable') {
              setProviderHealth('openai', 'available')
            }
            return { models, error: null }
          })
          .catch((error) => {
            const classified = classifyProviderError(error, 'openai')
            setProviderHealth('openai', classified.health)
            return { models: [], error: classified.code }
          })
      : Promise.resolve({ models: [], error: 'missing_key' }),
    geminiKey
      ? fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey)}`)
          .then(async (result) => {
            if (!result.ok) {
              const classified = classifyProviderError(null, 'gemini', result.status)
              setProviderHealth('gemini', classified.health)
              return { models: [], error: classified.code }
            }
            const data = await result.json()
            const all = (data.models ?? [])
              .map((model) => model.name.replace(/^models\//, ''))
            const models = sortGeminiModels(all)
            if (providerHealth.gemini.status === 'invalid_key' || providerHealth.gemini.status === 'unavailable') {
              setProviderHealth('gemini', 'available')
            }
            return { models, error: models.length ? null : 'model_unavailable' }
          })
          .catch((error) => {
            const classified = classifyProviderError(error, 'gemini')
            setProviderHealth('gemini', classified.health)
            return { models: [], error: classified.code }
          })
      : Promise.resolve({ models: [], error: 'missing_key' }),
  ]).then(([openaiResult, geminiResult]) => {
    const value = {
      openai: openaiResult.models,
      gemini: geminiResult.models,
      credentials: { openai: Boolean(openaiKey), gemini: Boolean(geminiKey) },
      providers: { openai: openaiResult.models.length > 0, gemini: geminiResult.models.length > 0 },
      errors: { openai: openaiResult.error, gemini: geminiResult.error },
      health: getHealthSnapshot(),
    }
    modelCache = { expiresAt: Date.now() + 60_000, value }
    return value
  }).finally(() => { modelLoadPromise = null })
  return modelLoadPromise
}

app.get('/api/status', async (_request, response) => {
  response.setHeader('Cache-Control', 'no-store')
  const data = await getProviderData()
  response.json({
    providers: data.providers,
    credentials: data.credentials,
    errors: data.errors,
    health: getHealthSnapshot(),
  })
})

app.get('/api/models', async (_request, response) => {
  const data = await getProviderData()
  response.setHeader('Cache-Control', 'private, max-age=60')
  response.json({ ...data, health: getHealthSnapshot() })
})

function writeEvent(response, payload) {
  if (!response.writableEnded) {
    response.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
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
  const health = getHealthSnapshot()
  const prompt = messages.at(-1)?.content.toLowerCase() ?? ''
  const prefersGemini = /brainstorm|creative|story|poem|visual|imagine|иде|придум|истори|стих|креатив|дизайн/.test(prompt)
  const preferred = prefersGemini ? 'gemini' : 'openai'
  const secondary = preferred === 'gemini' ? 'openai' : 'gemini'
  // If preferred provider is known to be out of quota or has an invalid key, start directly with the healthy one
  if (['quota', 'invalid_key', 'missing_key'].includes(health[preferred]?.status) && health[secondary]?.status === 'available') {
    return secondary
  }
  return preferred
}

function parseGenerationOptions(body) {
  const rawTemp = Number(body?.temperature)
  const temperature = Number.isFinite(rawTemp) ? Math.min(2, Math.max(0, rawTemp)) : 0.7
  const rawMax = Number(body?.maxTokens)
  const maxTokens = Number.isFinite(rawMax) ? Math.min(8192, Math.max(128, Math.round(rawMax))) : undefined
  return { temperature, maxTokens }
}

function logProviderError(provider, model, attempt, maxAttempts, httpStatus, classified, rawError) {
  const rawMessage = rawError instanceof Error
    ? rawError.message
    : typeof rawError === 'string'
      ? rawError
      : String(rawError ?? '')
  const status = httpStatus || rawError?.status || rawError?.statusCode || 'n/a'
  const cleanRaw = rawMessage.replace(/(AIza[0-9A-Za-z_-]+|sk-[0-9A-Za-z_-]+)/g, '[redacted]').slice(0, 500)
  console.error(
    `[ArtAI][${provider}] model=${model || 'default'} status=${status} code=${classified.code} attempt=${attempt}/${maxAttempts} message=${JSON.stringify(cleanRaw)}`,
  )
}

async function openOpenAIStream(messages, model, signal, memory, webSearch, genOpts) {
  const requestedModel = model || OPENAI_DEFAULT_MODEL
  const params = {
    model: requestedModel,
    input: messages.map(({ role, content, attachments }) => ({
      role,
      content: role === 'user' && attachments.length
        ? [{ type: 'input_text', text: content }, ...attachments.map((attachment) => ({ type: 'input_image', image_url: attachment.data }))]
        : content,
    })),
    instructions: memory || undefined,
    tools: webSearch ? [{ type: 'web_search' }] : undefined,
    temperature: genOpts.temperature,
    max_output_tokens: genOpts.maxTokens,
    stream: true,
    store: false,
  }
  return openai.responses.create(params, { signal })
}

async function streamOpenAI(response, messages, model, signal, memory, webSearch, genOpts, targetProvider, onFirstDelta) {
  if (!openai) {
    throw new ProviderError(classifyProviderError(new Error('missing_key'), 'openai'))
  }
  const requestedModel = model || OPENAI_DEFAULT_MODEL
  const maxAttempts = 3 // initial + 2 retries on transient rate limits
  let stream = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      stream = await openOpenAIStream(messages, requestedModel, signal, memory, webSearch, genOpts)
      break
    } catch (error) {
      if (signal.aborted) throw error
      const classified = classifyProviderError(error, 'openai')
      logProviderError('openai', requestedModel, attempt, maxAttempts, error?.status || error?.statusCode, classified, error)
      setProviderHealth('openai', classified.health)
      if (classified.code === 'rate_limit' && attempt < maxAttempts) {
        await sleep(attempt === 1 ? 1200 : 2200, signal)
        continue
      }
      throw new ProviderError(classified)
    }
  }

  let emitted = false
  try {
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta' && event.delta) {
        if (!emitted) {
          emitted = true
          onFirstDelta?.()
        }
        writeEvent(response, { type: 'delta', text: event.delta, provider: targetProvider, actualProvider: 'openai' })
      }
      if (event.type === 'response.failed' || event.type === 'error') {
        const rawErr = event.error || new Error(event.message || 'server_error')
        const classified = classifyProviderError(rawErr, 'openai')
        logProviderError('openai', requestedModel, maxAttempts, maxAttempts, rawErr?.status, classified, rawErr)
        setProviderHealth('openai', classified.health)
        throw new ProviderError(classified)
      }
    }
    setProviderHealth('openai', 'available')
  } catch (error) {
    if (error instanceof ProviderError) throw error
    if (signal.aborted) throw error
    const classified = classifyProviderError(error, 'openai')
    logProviderError('openai', requestedModel, maxAttempts, maxAttempts, error?.status, classified, error)
    setProviderHealth('openai', classified.health)
    throw new ProviderError(classified)
  }
}

async function openGeminiStream(modelName, history, signal, memory, webSearch, genOpts) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(geminiKey)}`
  const generationConfig = { temperature: genOpts.temperature }
  if (genOpts.maxTokens) generationConfig.maxOutputTokens = genOpts.maxTokens
  return fetch(url, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: history,
      generationConfig,
      systemInstruction: memory ? { parts: [{ text: memory }] } : undefined,
      tools: webSearch ? [{ googleSearch: {} }] : undefined,
    }),
  })
}

async function streamGemini(response, messages, model, signal, memory, webSearch, genOpts, targetProvider, onFirstDelta) {
  if (!geminiKey) {
    throw new ProviderError(classifyProviderError(new Error('missing_key'), 'gemini'))
  }
  const history = messages.map(({ role, content, attachments }) => ({
    role: role === 'assistant' ? 'model' : 'user',
    parts: [
      { text: content },
      ...attachments.map((attachment) => ({
        inline_data: { mime_type: attachment.mimeType, data: attachment.data.split(',').at(-1) },
      })),
    ],
  }))
  const requestedModel = (model || GEMINI_FALLBACK_MODEL).replace(/^models\//, '')
  const maxAttempts = 2 // initial + 1 retry on transient 429/503 per model
  const candidateModels = getGeminiRetryChain(requestedModel)
  let result = null
  let usedModel = requestedModel
  let lastClassified = null

  for (let mIdx = 0; mIdx < candidateModels.length; mIdx += 1) {
    const candidate = candidateModels[mIdx]
    let modelSucceeded = false

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        result = await openGeminiStream(candidate, history, signal, memory, webSearch, genOpts)
      } catch (error) {
        if (signal.aborted) throw error
        const classified = classifyProviderError(error, 'gemini')
        lastClassified = classified
        logProviderError('gemini', candidate, attempt, maxAttempts, undefined, classified, error)
        setProviderHealth('gemini', classified.health)
        if (classified.retryable && attempt < maxAttempts) {
          await sleep(1200, signal)
          continue
        }
        break
      }

      if (result.ok && result.body) {
        modelSucceeded = true
        usedModel = candidate
        break
      }

      const errorText = await result.text().catch(() => '')
      let detail = ''
      try {
        const parsed = JSON.parse(errorText)
        if (typeof parsed?.error?.message === 'string') detail = parsed.error.message.split('\n')[0]
      } catch { /* ignore non-JSON body */ }

      const classified = classifyProviderError(new Error(detail), 'gemini', result.status)
      lastClassified = classified
      logProviderError('gemini', candidate, attempt, maxAttempts, result.status, classified, detail || errorText)

      // Only mark overall provider health as unavailable when fallback models fail too
      if (mIdx === candidateModels.length - 1 || classified.code === 'invalid_key' || classified.code === 'missing_key') {
        setProviderHealth('gemini', classified.health)
      }

      if ((classified.code === 'rate_limit' || classified.code === 'server_error') && attempt < maxAttempts) {
        await sleep(1300, signal)
        continue
      }
      break
    }

    if (modelSucceeded) {
      if (usedModel !== requestedModel) {
        writeEvent(response, {
          type: 'fallback',
          from: 'gemini',
          to: 'gemini',
          provider: targetProvider,
          actualProvider: 'gemini',
          fromModel: requestedModel,
          model: usedModel,
          reason: lastClassified?.code || 'model_unavailable',
          health: getHealthSnapshot(),
        })
      }
      break
    }

    if (!lastClassified || lastClassified.code === 'invalid_key' || lastClassified.code === 'missing_key' || lastClassified.code === 'blocked') {
      throw new ProviderError(lastClassified || classifyProviderError(new Error('unknown'), 'gemini'))
    }
  }

  if (!result || !result.ok || !result.body) {
    throw new ProviderError(lastClassified || classifyProviderError(new Error('unknown'), 'gemini'))
  }

  const reader = result.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let emitted = false
  try {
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
          if (text) {
            if (!emitted) {
              emitted = true
              onFirstDelta?.()
            }
            writeEvent(response, { type: 'delta', text, provider: targetProvider, actualProvider: 'gemini' })
          }
          if (chunk.promptFeedback?.blockReason) {
            throw new ProviderError(classifyProviderError(new Error('blocked'), 'gemini'))
          }
        } catch (error) {
          if (error instanceof SyntaxError) continue
          throw error
        }
      }
    }
    setProviderHealth('gemini', 'available')
  } catch (error) {
    if (error instanceof ProviderError) throw error
    if (signal.aborted) throw error
    const classified = classifyProviderError(error, 'gemini')
    setProviderHealth('gemini', classified.health)
    throw new ProviderError(classified)
  }
}

function runSingleProvider(response, providerName, messages, model, signal, memory, webSearch, genOpts, targetProvider, onFirstDelta) {
  return providerName === 'gemini'
    ? streamGemini(response, messages, model, signal, memory, webSearch, genOpts, targetProvider, onFirstDelta)
    : streamOpenAI(response, messages, model, signal, memory, webSearch, genOpts, targetProvider, onFirstDelta)
}

app.post('/api/chat', async (request, response) => {
  const messages = validateMessages(request.body?.messages)
  if (!messages) return response.status(400).json({ error: 'Сообщение пустое или имеет неподдерживаемый формат.' })
  const requested = request.body?.provider
  const isAuto = requested === 'auto'
  const primary = isAuto ? chooseProvider(messages) : requested
  if (!['openai', 'gemini', 'multi'].includes(primary)) {
    return response.status(400).json({ error: 'Выберите поддерживаемого AI-провайдера.' })
  }
  if (primary === 'multi' && (!openaiKey || !geminiKey)) {
    return response.status(503).json({ error: 'Для сравнения ответов подключите оба сервиса на сервере.' })
  }
  if (primary === 'openai' && !openaiKey) {
    return response.status(503).json({ error: 'ChatGPT сейчас не подключён на сервере.' })
  }
  if (primary === 'gemini' && !geminiKey) {
    return response.status(503).json({ error: 'Gemini сейчас не подключён на сервере.' })
  }

  const memory = typeof request.body?.memory === 'string' ? request.body.memory.slice(0, 3000) : ''
  const webSearch = request.body?.webSearch === true
  const genOpts = parseGenerationOptions(request.body)
  const reqModels = request.body?.models && typeof request.body.models === 'object' ? request.body.models : {}

  response.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  response.setHeader('Cache-Control', 'no-cache, no-transform')
  response.setHeader('Connection', 'keep-alive')
  response.flushHeaders()
  const controller = new AbortController()
  response.on('close', () => { if (!response.writableEnded) controller.abort() })

  if (primary === 'multi') {
    const targets = ['openai', 'gemini']
    await Promise.all(targets.map(async (target) => {
      const targetModel = reqModels[target] || defaultModelFor(target)
      try {
        await runSingleProvider(response, target, messages, targetModel, controller.signal, memory, webSearch, genOpts, target)
        writeEvent(response, { type: 'done', provider: target, model: targetModel, health: getHealthSnapshot() })
      } catch (error) {
        if (!controller.signal.aborted) {
          const classified = error instanceof ProviderError ? error : classifyProviderError(error, target)
          writeEvent(response, {
            type: 'error',
            provider: target,
            code: classified.code,
            message: classified.message,
            health: getHealthSnapshot(),
          })
        }
      }
    }))
    if (!response.writableEnded) response.end()
    return
  }

  const primaryModel = isAuto
    ? (reqModels[primary] || request.body?.model || defaultModelFor(primary))
    : (request.body?.model || reqModels[primary] || defaultModelFor(primary))
  const secondary = primary === 'gemini' ? 'openai' : 'gemini'
  const secondaryAvailable = secondary === 'gemini' ? Boolean(geminiKey) : Boolean(openaiKey)
  const secondaryModel = reqModels[secondary] || defaultModelFor(secondary)

  let emittedAny = false
  try {
    await runSingleProvider(
      response,
      primary,
      messages,
      primaryModel,
      controller.signal,
      memory,
      webSearch,
      genOpts,
      primary,
      () => { emittedAny = true },
    )
    writeEvent(response, {
      type: 'done',
      provider: primary,
      actualProvider: primary,
      model: primaryModel,
      health: getHealthSnapshot(),
    })
  } catch (error) {
    if (controller.signal.aborted) {
      if (!response.writableEnded) response.end()
      return
    }
    const classified = error instanceof ProviderError ? error : classifyProviderError(error, primary)
    if (isAuto && secondaryAvailable && !emittedAny && classified.fallbackable) {
      writeEvent(response, {
        type: 'fallback',
        from: primary,
        to: secondary,
        provider: primary,
        actualProvider: secondary,
        model: secondaryModel,
        reason: classified.code,
        health: getHealthSnapshot(),
      })
      try {
        await runSingleProvider(
          response,
          secondary,
          messages,
          secondaryModel,
          controller.signal,
          memory,
          webSearch,
          genOpts,
          primary,
        )
        writeEvent(response, {
          type: 'done',
          provider: primary,
          actualProvider: secondary,
          model: secondaryModel,
          health: getHealthSnapshot(),
        })
      } catch (fallbackError) {
        if (!controller.signal.aborted) {
          const fallbackClassified = fallbackError instanceof ProviderError
            ? fallbackError
            : classifyProviderError(fallbackError, secondary)
          writeEvent(response, {
            type: 'error',
            provider: primary,
            actualProvider: secondary,
            code: fallbackClassified.code,
            message: fallbackClassified.message,
            health: getHealthSnapshot(),
          })
        }
      }
    } else {
      writeEvent(response, {
        type: 'error',
        provider: primary,
        code: classified.code,
        message: classified.message,
        health: getHealthSnapshot(),
      })
    }
  }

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

app.delete('/api/conversations', async (request, response) => {
  const user = await requireAuth(request, response)
  if (!user) return
  const deletedCount = await deleteAllUserConversations(user.id)
  return response.json({ ok: true, deletedCount })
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
