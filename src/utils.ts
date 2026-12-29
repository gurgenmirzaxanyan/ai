export type ModelProvider = 'openai' | 'gemini'

export function makeId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

const ruPluralRules = new Intl.PluralRules('ru')

export function pluralRu(count: number, one: string, few: string, many: string): string {
  const category = ruPluralRules.select(Math.abs(count))
  if (category === 'one') return `${count} ${one}`
  if (category === 'few') return `${count} ${few}`
  return `${count} ${many}`
}

export function formatModelLabel(modelId: string): string {
  if (!modelId) return 'Модель'
  const clean = modelId.replace(/^models\//, '')
  const exactMap: Record<string, string> = {
    'gpt-4.1-mini': '4.1 Mini',
    'gpt-4.1-nano': '4.1 Nano',
    'gpt-4.1': '4.1',
    'gpt-4o-mini': '4o Mini',
    'gpt-4o': '4o',
    'gpt-5-mini': '5 Mini',
    'gpt-5-nano': '5 Nano',
    'gpt-5': '5',
    'gpt-5.1': '5.1',
    'gpt-5.2': '5.2',
    'gpt-5.4': '5.4',
    'gpt-5.5': '5.5',
    'o4-mini': 'o4 Mini',
    'o3-mini': 'o3 Mini',
    'o3': 'o3',
    'o1': 'o1',
    'gemini-3.5-flash-lite': '3.5 Flash Lite',
    'gemini-3.5-flash': '3.5 Flash',
    'gemini-3.1-flash-lite': '3.1 Flash Lite',
    'gemini-3-flash-preview': '3 Flash',
    'gemini-3.1-pro-preview': '3.1 Pro',
    'gemini-3-pro-preview': '3 Pro',
    'gemini-2.5-flash-lite': '2.5 Flash Lite',
    'gemini-2.5-flash': '2.5 Flash',
    'gemini-2.5-pro': '2.5 Pro',
    'gemini-2.0-flash': '2.0 Flash',
  }
  if (exactMap[clean]) return exactMap[clean]
  return clean
    .replace(/^gpt-/i, '')
    .replace(/^gemini-/i, '')
    .replace(/-preview$/i, '')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below
  }
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

export function exportConversationMarkdown(conversation: {
  title: string
  updatedAt: number
  messages: Array<{ role: 'user' | 'assistant'; text: string; provider?: ModelProvider; error?: boolean }>
}) {
  const header = [
    `# ${conversation.title}`,
    '',
    `Экспортировано: ${new Date().toLocaleString('ru-RU')}`,
    '',
    '---',
    '',
  ]
  const body = conversation.messages.map((msg) => {
    const author = msg.role === 'user' ? 'Вы' : msg.provider === 'gemini' ? 'Gemini' : 'ChatGPT'
    const tag = msg.error ? ' *(ошибка)*' : ''
    return `### ${author}${tag}\n\n${msg.text}\n`
  })
  const markdown = [...header, ...body].join('\n')
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  const safeName = conversation.title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'artai-chat'
  link.href = url
  link.download = `${safeName}.md`
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}
