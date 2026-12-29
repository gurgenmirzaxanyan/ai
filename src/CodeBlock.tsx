import { useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import { copyToClipboard } from './utils'

type TokenType = 'comment' | 'string' | 'keyword' | 'number' | 'builtin' | 'plain'

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'do', 'elif', 'else', 'enum', 'except', 'export', 'extends', 'finally', 'for',
  'from', 'func', 'function', 'go', 'if', 'import', 'in', 'interface', 'is', 'lambda', 'let',
  'match', 'new', 'not', 'of', 'or', 'package', 'pass', 'private', 'public', 'raise', 'return',
  'select', 'self', 'static', 'struct', 'super', 'switch', 'this', 'throw', 'try', 'type',
  'typeof', 'var', 'void', 'while', 'with', 'yield',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'UPDATE', 'DELETE', 'JOIN', 'LEFT', 'RIGHT',
  'CREATE', 'TABLE', 'ORDER', 'BY', 'GROUP', 'LIMIT', 'AS', 'AND', 'OR', 'NOT',
])

const BUILTINS = new Set([
  'true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'NaN', 'Infinity',
  'console', 'Math', 'Object', 'Array', 'Promise', 'JSON', 'String', 'Number', 'Boolean',
  'print', 'len', 'range', 'dict', 'list', 'set', 'str', 'int', 'float', 'bool', 'fmt',
])

function tokenizeCode(code: string, language: string): ReactNode[] {
  const isPythonOrShell = /^(py|python|sh|bash|zsh|shell|yml|yaml|toml|rb|ruby|r)$/i.test(language)
  const commentPart = isPythonOrShell
    ? '#[^\\n]*'
    : '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/'
  const pattern = new RegExp(
    `(${commentPart})|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(\\d+(?:\\.\\d+)?)\\b|\\b([A-Za-z_][A-Za-z0-9_]*)\\b`,
    'g',
  )

  const nodes: ReactNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0

  while ((match = pattern.exec(code)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(code.slice(lastIndex, match.index))
    }
    const [full, comment, str, num, ident] = match
    let type: TokenType = 'plain'
    if (comment) type = 'comment'
    else if (str) type = 'string'
    else if (num) type = 'number'
    else if (ident) {
      if (KEYWORDS.has(ident)) type = 'keyword'
      else if (BUILTINS.has(ident)) type = 'builtin'
    }

    if (type === 'plain') {
      nodes.push(full)
    } else {
      nodes.push(
        <span key={key++} className={`tok-${type}`}>
          {full}
        </span>,
      )
    }
    lastIndex = pattern.lastIndex
  }

  if (lastIndex < code.length) {
    nodes.push(code.slice(lastIndex))
  }
  return nodes
}

export function CodeBlock({
  code,
  language,
}: {
  code: string
  language?: string
}) {
  const [copied, setCopied] = useState(false)
  const cleanLang = (language || '').trim().toLowerCase() || 'code'

  async function handleCopy() {
    const ok = await copyToClipboard(code)
    if (!ok) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1800)
  }

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-lang-badge">{cleanLang}</span>
        <button
          type="button"
          className={`code-copy-button ${copied ? 'copied' : ''}`}
          onClick={() => void handleCopy()}
          aria-label="Копировать код"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? 'Скопировано' : 'Копировать код'}</span>
        </button>
      </div>
      <pre>
        <code>{tokenizeCode(code, cleanLang)}</code>
      </pre>
    </div>
  )
}
