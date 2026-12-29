import { DatabaseSync } from 'node:sqlite'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const defaultDbPath = path.resolve(__dirname, '../data/artai.db')
const postgresUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL
const usePostgres = Boolean(postgresUrl)
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

let sqliteDb = null
let pgPool = null
let pgSchemaPromise = null

function getSqlite() {
  if (sqliteDb) return sqliteDb
  const dbPath = process.env.DB_PATH || (process.env.VERCEL ? '/tmp/artai.db' : defaultDbPath)
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  sqliteDb = new DatabaseSync(dbPath)
  sqliteDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      memory TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_conversations_user_updated ON conversations(user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      provider TEXT,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      position INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, position ASC);
  `)
  return sqliteDb
}

async function getPg() {
  if (!pgPool) {
    const isLocal = /localhost|127\.0\.0\.1/.test(postgresUrl)
    pgPool = new pg.Pool({
      connectionString: postgresUrl,
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
    })
  }
  if (!pgSchemaPromise) {
    pgSchemaPromise = pgPool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        memory TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at BIGINT NOT NULL,
        created_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        updated_at BIGINT NOT NULL,
        created_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_user_updated ON conversations(user_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        provider TEXT,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        position INTEGER NOT NULL,
        created_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, position ASC);
    `).catch((error) => {
      pgSchemaPromise = null
      throw error
    })
  }
  await pgSchemaPromise
  return pgPool
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const derived = crypto.scryptSync(password, salt, 64).toString('hex')
  return `${salt}:${derived}`
}

export function verifyPassword(password, storedHash) {
  const [salt, expectedHex] = String(storedHash).split(':')
  if (!salt || !expectedHex) return false
  const derived = crypto.scryptSync(password, salt, 64)
  const expected = Buffer.from(expectedHex, 'hex')
  if (derived.length !== expected.length) return false
  return crypto.timingSafeEqual(derived, expected)
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

export async function createUser({ email, name, password }) {
  const normalizedEmail = email.trim().toLowerCase()
  const id = crypto.randomUUID()
  const now = Date.now()
  const passwordHash = hashPassword(password)
  const trimmedName = name.trim()

  if (usePostgres) {
    const pool = await getPg()
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [normalizedEmail])
    if (existing.rows.length > 0) return { error: 'Аккаунт с таким email уже существует.' }
    await pool.query(
      'INSERT INTO users (id, email, name, password_hash, memory, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, normalizedEmail, trimmedName, passwordHash, '', now],
    )
    return { user: { id, email: normalizedEmail, name: trimmedName, memory: '' } }
  }

  const db = getSqlite()
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail)
  if (existing) return { error: 'Аккаунт с таким email уже существует.' }
  db.prepare('INSERT INTO users (id, email, name, password_hash, memory, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, normalizedEmail, trimmedName, passwordHash, '', now)
  return { user: { id, email: normalizedEmail, name: trimmedName, memory: '' } }
}

export async function authenticateUser({ email, password }) {
  const normalizedEmail = email.trim().toLowerCase()
  if (usePostgres) {
    const pool = await getPg()
    const res = await pool.query('SELECT id, email, name, password_hash, memory FROM users WHERE email = $1', [normalizedEmail])
    const row = res.rows[0]
    if (!row || !verifyPassword(password, row.password_hash)) return null
    return { id: row.id, email: row.email, name: row.name, memory: row.memory ?? '' }
  }

  const db = getSqlite()
  const row = db.prepare('SELECT id, email, name, password_hash, memory FROM users WHERE email = ?').get(normalizedEmail)
  if (!row || !verifyPassword(password, row.password_hash)) return null
  return { id: row.id, email: row.email, name: row.name, memory: row.memory ?? '' }
}

export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex')
  const now = Date.now()
  const expiresAt = now + SESSION_TTL_MS
  if (usePostgres) {
    const pool = await getPg()
    await pool.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES ($1, $2, $3, $4)',
      [hashToken(token), userId, expiresAt, now],
    )
    return { token, expiresAt }
  }

  const db = getSqlite()
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(hashToken(token), userId, expiresAt, now)
  return { token, expiresAt }
}

export async function getUserBySessionToken(token) {
  if (!token) return null
  const tokenHash = hashToken(token)

  if (usePostgres) {
    const pool = await getPg()
    const res = await pool.query(`
      SELECT u.id, u.email, u.name, u.memory, s.expires_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1
    `, [tokenHash])
    const row = res.rows[0]
    if (!row) return null
    if (Number(row.expires_at) < Date.now()) {
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash])
      return null
    }
    return { id: row.id, email: row.email, name: row.name, memory: row.memory ?? '' }
  }

  const db = getSqlite()
  const row = db.prepare(`
    SELECT u.id, u.email, u.name, u.memory, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash)
  if (!row) return null
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash)
    return null
  }
  return { id: row.id, email: row.email, name: row.name, memory: row.memory ?? '' }
}

export async function deleteSession(token) {
  if (!token) return
  if (usePostgres) {
    const pool = await getPg()
    await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)])
    return
  }
  const db = getSqlite()
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token))
}

export async function updateUserMemory(userId, memory) {
  const safeMemory = String(memory ?? '').slice(0, 3000)
  if (usePostgres) {
    const pool = await getPg()
    await pool.query('UPDATE users SET memory = $1 WHERE id = $2', [safeMemory, userId])
    return safeMemory
  }
  const db = getSqlite()
  db.prepare('UPDATE users SET memory = ? WHERE id = ?').run(safeMemory, userId)
  return safeMemory
}

function mapMessageRow(msg) {
  let attachments = []
  try {
    const parsed = JSON.parse(msg.attachments_json || '[]')
    if (Array.isArray(parsed)) attachments = parsed
  } catch {
    attachments = []
  }
  return {
    id: msg.id,
    role: msg.role,
    text: msg.text,
    provider: msg.provider || undefined,
    attachments: attachments.length ? attachments : undefined,
  }
}

export async function listUserConversations(userId) {
  if (usePostgres) {
    const pool = await getPg()
    const convRes = await pool.query(
      'SELECT id, title, updated_at FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC',
      [userId],
    )
    const msgRes = await pool.query(`
      SELECT m.id, m.conversation_id, m.role, m.text, m.provider, m.attachments_json
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $1
      ORDER BY m.position ASC
    `, [userId])
    const byConv = new Map()
    for (const row of msgRes.rows) {
      if (!byConv.has(row.conversation_id)) byConv.set(row.conversation_id, [])
      byConv.get(row.conversation_id).push(mapMessageRow(row))
    }
    return convRes.rows.map((conv) => ({
      id: conv.id,
      title: conv.title,
      updatedAt: Number(conv.updated_at),
      messages: byConv.get(conv.id) ?? [],
    }))
  }

  const db = getSqlite()
  const convRows = db.prepare(`
    SELECT id, title, updated_at
    FROM conversations
    WHERE user_id = ?
    ORDER BY updated_at DESC
  `).all(userId)

  const selectMessages = db.prepare(`
    SELECT id, role, text, provider, attachments_json
    FROM messages
    WHERE conversation_id = ?
    ORDER BY position ASC
  `)

  return convRows.map((conv) => ({
    id: conv.id,
    title: conv.title,
    updatedAt: conv.updated_at,
    messages: selectMessages.all(conv.id).map(mapMessageRow),
  }))
}

function sanitizeAttachments(attachments) {
  return Array.isArray(attachments)
    ? attachments.map((att) => ({
        id: String(att.id || ''),
        name: String(att.name || ''),
        mimeType: String(att.mimeType || ''),
        kind: att.kind === 'image' ? 'image' : 'document',
        data: att.kind === 'image' && typeof att.data === 'string' ? att.data : undefined,
      }))
    : []
}

export async function saveUserConversation(userId, conversation) {
  const now = Date.now()
  const updatedAt = typeof conversation.updatedAt === 'number' ? conversation.updatedAt : now
  const title = String(conversation.title || 'Новый диалог').slice(0, 120)
  const messages = Array.isArray(conversation.messages) ? conversation.messages : []

  if (usePostgres) {
    const pool = await getPg()
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const existing = await client.query('SELECT user_id FROM conversations WHERE id = $1', [conversation.id])
      if (existing.rows.length > 0 && existing.rows[0].user_id !== userId) {
        await client.query('ROLLBACK')
        return { error: 'forbidden' }
      }
      if (existing.rows.length > 0) {
        await client.query('UPDATE conversations SET title = $1, updated_at = $2 WHERE id = $3 AND user_id = $4', [title, updatedAt, conversation.id, userId])
        await client.query('DELETE FROM messages WHERE conversation_id = $1', [conversation.id])
      } else {
        await client.query('INSERT INTO conversations (id, user_id, title, updated_at, created_at) VALUES ($1, $2, $3, $4, $5)', [conversation.id, userId, title, updatedAt, now])
      }

      for (let index = 0; index < messages.length; index += 1) {
        const msg = messages[index]
        if (!msg || typeof msg.id !== 'string' || !['user', 'assistant'].includes(msg.role)) continue
        await client.query(
          `INSERT INTO messages (id, conversation_id, role, text, provider, attachments_json, position, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            msg.id,
            conversation.id,
            msg.role,
            String(msg.text || ''),
            msg.provider === 'gemini' || msg.provider === 'openai' ? msg.provider : null,
            JSON.stringify(sanitizeAttachments(msg.attachments)),
            index,
            now,
          ],
        )
      }
      await client.query('COMMIT')
      return { ok: true }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  const db = getSqlite()
  const existing = db.prepare('SELECT user_id FROM conversations WHERE id = ?').get(conversation.id)
  if (existing && existing.user_id !== userId) return { error: 'forbidden' }

  db.exec('BEGIN')
  try {
    if (existing) {
      db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .run(title, updatedAt, conversation.id, userId)
      db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conversation.id)
    } else {
      db.prepare('INSERT INTO conversations (id, user_id, title, updated_at, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(conversation.id, userId, title, updatedAt, now)
    }

    const insertMessage = db.prepare(`
      INSERT INTO messages (id, conversation_id, role, text, provider, attachments_json, position, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)

    messages.forEach((msg, index) => {
      if (!msg || typeof msg.id !== 'string' || !['user', 'assistant'].includes(msg.role)) return
      insertMessage.run(
        msg.id,
        conversation.id,
        msg.role,
        String(msg.text || ''),
        msg.provider === 'gemini' || msg.provider === 'openai' ? msg.provider : null,
        JSON.stringify(sanitizeAttachments(msg.attachments)),
        index,
        now,
      )
    })

    db.exec('COMMIT')
    return { ok: true }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function deleteUserConversation(userId, conversationId) {
  if (usePostgres) {
    const pool = await getPg()
    const res = await pool.query('DELETE FROM conversations WHERE id = $1 AND user_id = $2', [conversationId, userId])
    return (res.rowCount ?? 0) > 0
  }
  const db = getSqlite()
  const result = db.prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?').run(conversationId, userId)
  return result.changes > 0
}

export async function deleteAllUserConversations(userId) {
  if (usePostgres) {
    const pool = await getPg()
    const res = await pool.query('DELETE FROM conversations WHERE user_id = $1', [userId])
    return res.rowCount ?? 0
  }
  const db = getSqlite()
  const result = db.prepare('DELETE FROM conversations WHERE user_id = ?').run(userId)
  return result.changes
}
