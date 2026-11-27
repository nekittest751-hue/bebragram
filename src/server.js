import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
const COOKIE_NAME = process.env.COOKIE_NAME || 'bazam_token';
const IS_PROD = process.env.NODE_ENV === 'production';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
if (IS_PROD && (!JWT_SECRET || JWT_SECRET.length < 32)) {
  throw new Error('JWT_SECRET must be set to a random value of at least 32 characters');
}
if (!JWT_SECRET) console.warn('Using a development-only JWT secret. Set JWT_SECRET before deployment.');

const needsSsl = !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: needsSsl ? { rejectUnauthorized: false } : false,
  max: 8,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.use(express.static(path.join(rootDir, 'public'), { maxAge: IS_PROD ? '1h' : 0 }));

const sseClients = new Map();
const authAttempts = new Map();

function addClient(userId, res) {
  const clients = sseClients.get(userId) || new Set();
  clients.add(res);
  sseClients.set(userId, clients);
}

function removeClient(userId, res) {
  const clients = sseClients.get(userId);
  if (!clients) return;
  clients.delete(res);
  if (!clients.size) sseClients.delete(userId);
}

function emitToUser(userId, event, payload) {
  const clients = sseClients.get(Number(userId));
  if (!clients) return;
  const packet = 'event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n';
  for (const res of clients) {
    try { res.write(packet); } catch { removeClient(userId, res); }
  }
}

async function emitToChatMembers(chatId, event, payload) {
  const result = await pool.query('SELECT user_id FROM chat_members WHERE chat_id = $1', [chatId]);
  for (const row of result.rows) emitToUser(row.user_id, event, payload);
}

function signToken(user) {
  return jwt.sign({ id: user.id }, JWT_SECRET || 'dev-only-change-this-secret', { expiresIn: '30d' });
}

function setAuthCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_PROD,
    path: '/',
    maxAge: 1000 * 60 * 60 * 24 * 30,
  });
}

function clearAuthCookie(res) {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_PROD,
    path: '/',
  });
}

function authMiddleware(req, res, next) {
  const token = req.cookies[COOKIE_NAME];
  if (!token) return res.status(401).json({ error: 'Сначала войди в аккаунт' });
  try {
    req.user = jwt.verify(token, JWT_SECRET || 'dev-only-change-this-secret');
    next();
  } catch {
    return res.status(401).json({ error: 'Сессия истекла. Войди снова.' });
  }
}

function authRateLimit(req, res, next) {
  const key = req.ip || 'unknown';
  const now = Date.now();
  const entry = authAttempts.get(key);
  if (!entry || now - entry.startedAt > 10 * 60 * 1000) {
    authAttempts.set(key, { startedAt: now, count: 1 });
    return next();
  }
  if (entry.count >= 20) return res.status(429).json({ error: 'Слишком много попыток. Попробуй позже.' });
  entry.count += 1;
  next();
}

function safeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    avatar_data: row.avatar_data || null,
    bio: row.bio || '',
    created_at: row.created_at,
  };
}

async function initDb() {
  await pool.query(
    'CREATE TABLE IF NOT EXISTS users (' +
    'id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, ' +
    'password_hash TEXT NOT NULL, avatar_data TEXT, bio TEXT NOT NULL DEFAULT \'\', ' +
    'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())'
  );
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_data TEXT');
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT NOT NULL DEFAULT ''");

  await pool.query(
    "CREATE TABLE IF NOT EXISTS chats (" +
    "id SERIAL PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('dm','group','channel','support')), " +
    "title TEXT, description TEXT NOT NULL DEFAULT '', owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL, " +
    "is_public BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
  );
  await pool.query("ALTER TABLE chats ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT ''");

  await pool.query(
    "CREATE TABLE IF NOT EXISTS chat_members (" +
    "chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE, " +
    "user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')), " +
    "joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (chat_id,user_id))"
  );

  await pool.query(
    "CREATE TABLE IF NOT EXISTS messages (" +
    "id SERIAL PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE, " +
    "user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, body TEXT NOT NULL, " +
    "edited_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
  );
  await pool.query('CREATE INDEX IF NOT EXISTS idx_messages_chat_created ON messages(chat_id, created_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_chat_members_user ON chat_members(user_id)');

  await pool.query(
    "CREATE TABLE IF NOT EXISTS calls (" +
    "id UUID PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE, " +
    "caller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "callee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "mode TEXT NOT NULL CHECK (mode IN ('audio','video')), " +
    "status TEXT NOT NULL DEFAULT 'ringing' CHECK (status IN ('ringing','active','ended')), " +
    "created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
  );
  await pool.query(
    "CREATE TABLE IF NOT EXISTS call_signals (" +
    "id BIGSERIAL PRIMARY KEY, call_id UUID NOT NULL REFERENCES calls(id) ON DELETE CASCADE, " +
    "sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "kind TEXT NOT NULL CHECK (kind IN ('offer','answer','ice','reject','hangup')), " +
    "payload JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
  );
  await pool.query('CREATE INDEX IF NOT EXISTS idx_call_signals_recipient ON call_signals(call_id, recipient_id, id)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_calls_callee_status ON calls(callee_id, status, created_at DESC)');
}

async function getUserById(userId) {
  const result = await pool.query(
    'SELECT id, username, display_name, avatar_data, bio, created_at FROM users WHERE id = $1 LIMIT 1',
    [userId]
  );
  return safeUser(result.rows[0]);
}

async function getChatForUser(chatId, userId) {
  const result = await pool.query(
    'SELECT c.id,c.type,c.title,c.description,c.owner_id,c.is_public,cm.role,' +
    'EXISTS(SELECT 1 FROM chat_members x WHERE x.chat_id=c.id AND x.user_id=$2) AS is_member ' +
    'FROM chats c LEFT JOIN chat_members cm ON cm.chat_id=c.id AND cm.user_id=$2 ' +
    'WHERE c.id=$1 LIMIT 1',
    [chatId, userId]
  );
  return result.rows[0] || null;
}

async function ensureCanRead(chatId, userId) {
  const chat = await getChatForUser(chatId, userId);
  if (!chat) return { error: 'Чат не найден', status: 404 };
  if (!chat.is_member) return { error: 'Нет доступа к этому чату', status: 403 };
  return { chat };
}

function canPostInChat(chat) {
  if (!chat || !chat.is_member) return false;
  if (chat.type === 'channel') return chat.role === 'owner' || chat.role === 'admin';
  return true;
}

async function listChatsForUser(userId) {
  const result = await pool.query(
    "SELECT c.id,c.type," +
    "CASE WHEN c.type='dm' THEN COALESCE((SELECT u.display_name FROM chat_members x " +
    "JOIN users u ON u.id=x.user_id WHERE x.chat_id=c.id AND x.user_id<>$1 LIMIT 1),'Личный чат') " +
    "ELSE COALESCE(c.title,'Без названия') END AS title," +
    "CASE WHEN c.type='dm' THEN (SELECT '@'||u.username FROM chat_members x JOIN users u ON u.id=x.user_id " +
    "WHERE x.chat_id=c.id AND x.user_id<>$1 LIMIT 1) " +
    "WHEN c.type='group' THEN 'Группа' WHEN c.type='channel' THEN 'Канал' ELSE 'Поддержка' END AS subtitle," +
    "CASE WHEN c.type='dm' THEN (SELECT u.avatar_data FROM chat_members x JOIN users u ON u.id=x.user_id " +
    "WHERE x.chat_id=c.id AND x.user_id<>$1 LIMIT 1) ELSE NULL END AS avatar_data," +
    "m.body AS last_message,m.created_at AS last_message_at,cm.role,c.owner_id," +
    "CASE WHEN c.type='channel' THEN (cm.role IN ('owner','admin')) ELSE TRUE END AS can_post " +
    "FROM chat_members cm JOIN chats c ON c.id=cm.chat_id " +
    "LEFT JOIN LATERAL (SELECT body,created_at FROM messages WHERE chat_id=c.id ORDER BY created_at DESC LIMIT 1) m ON TRUE " +
    "WHERE cm.user_id=$1 ORDER BY COALESCE(m.created_at,c.created_at) DESC,c.id DESC",
    [userId]
  );
  return result.rows;
}

async function listExplore(userId) {
  const result = await pool.query(
    "SELECT c.id,c.type,COALESCE(c.title,'Без названия') AS title,c.description," +
    "COUNT(cm.user_id)::INTEGER AS members_count," +
    "EXISTS(SELECT 1 FROM chat_members x WHERE x.chat_id=c.id AND x.user_id=$1) AS joined " +
    "FROM chats c LEFT JOIN chat_members cm ON cm.chat_id=c.id " +
    "WHERE c.type IN ('group','channel') AND c.is_public=TRUE GROUP BY c.id ORDER BY c.created_at DESC",
    [userId]
  );
  return result.rows;
}

async function createSupportChatForUser(userId) {
  const existing = await pool.query(
    "SELECT c.id FROM chats c JOIN chat_members cm ON cm.chat_id=c.id " +
    "WHERE c.type='support' AND cm.user_id=$1 LIMIT 1",
    [userId]
  );
  if (existing.rows[0]) return existing.rows[0].id;

  const chat = await pool.query(
    "INSERT INTO chats(type,title,owner_id,is_public) VALUES('support','BazaM Support',$1,FALSE) RETURNING id",
    [userId]
  );
  const chatId = chat.rows[0].id;
  await pool.query("INSERT INTO chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [chatId,userId]);
  await pool.query(
    'INSERT INTO messages(chat_id,user_id,body) VALUES($1,NULL,$2)',
    [chatId, 'Добро пожаловать в BazaM. Здесь можно оставить отзыв или сообщить о проблеме.']
  );
  return chatId;
}

async function createRoom(type, title, description, userId) {
  const result = await pool.query(
    'INSERT INTO chats(type,title,description,owner_id,is_public) VALUES($1,$2,$3,$4,TRUE) RETURNING id',
    [type, title, description || '', userId]
  );
  const chatId = result.rows[0].id;
  await pool.query("INSERT INTO chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [chatId,userId]);
  return chatId;
}

async function otherDmMember(chatId, userId) {
  const result = await pool.query(
    "SELECT u.id,u.username,u.display_name,u.avatar_data FROM chat_members cm " +
    "JOIN users u ON u.id=cm.user_id WHERE cm.chat_id=$1 AND cm.user_id<>$2 LIMIT 1",
    [chatId,userId]
  );
  return result.rows[0] || null;
}

async function getCallForUser(callId, userId) {
  const result = await pool.query(
    "SELECT c.*,a.username AS caller_username,a.display_name AS caller_name,a.avatar_data AS caller_avatar," +
    "b.username AS callee_username,b.display_name AS callee_name,b.avatar_data AS callee_avatar " +
    "FROM calls c JOIN users a ON a.id=c.caller_id JOIN users b ON b.id=c.callee_id " +
    "WHERE c.id=$1 AND (c.caller_id=$2 OR c.callee_id=$2) LIMIT 1",
    [callId,userId]
  );
  return result.rows[0] || null;
}

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'BazaM', database: 'connected' });
  } catch {
    res.status(503).json({ ok: false, database: 'unavailable' });
  }
});

app.post('/api/auth/register', authRateLimit, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim().toLowerCase().replace(/^@/,'');
    const displayName = String(req.body.displayName || '').trim();
    const password = String(req.body.password || '');
    if (!/^[a-z0-9_]{3,24}$/.test(username)) {
      return res.status(400).json({ error: 'Юзернейм: 3–24 символа, латиница, цифры и _' });
    }
    if (displayName.length < 2 || displayName.length > 40) {
      return res.status(400).json({ error: 'Имя должно содержать от 2 до 40 символов' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Пароль должен содержать от 8 до 128 символов' });
    }
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      'INSERT INTO users(username,display_name,password_hash) VALUES($1,$2,$3) ' +
      'RETURNING id,username,display_name,avatar_data,bio,created_at',
      [username,displayName,passwordHash]
    );
    const user = safeUser(result.rows[0]);
    setAuthCookie(res, signToken(user));
    await createSupportChatForUser(user.id);
    res.status(201).json({ user });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Этот юзернейм уже занят' });
    console.error('register:', error);
    res.status(500).json({ error: 'Не удалось создать аккаунт' });
  }
});

app.post('/api/auth/login', authRateLimit, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim().toLowerCase().replace(/^@/,'');
    const password = String(req.body.password || '');
    const result = await pool.query(
      'SELECT id,username,display_name,password_hash,avatar_data,bio,created_at FROM users WHERE username=$1 LIMIT 1',
      [username]
    );
    const row = result.rows[0];
    if (!row || !(await bcrypt.compare(password,row.password_hash))) {
      return res.status(401).json({ error: 'Неверный юзернейм или пароль' });
    }
    const user = safeUser(row);
    setAuthCookie(res, signToken(user));
    await createSupportChatForUser(user.id);
    res.json({ user });
  } catch (error) {
    console.error('login:', error);
    res.status(500).json({ error: 'Не удалось войти' });
  }
});

app.post('/api/auth/logout', (_req,res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});

app.get('/api/me', authMiddleware, async (req,res) => {
  const user = await getUserById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  res.json({ user });
});

app.patch('/api/me', authMiddleware, async (req,res) => {
  try {
    const displayName = String(req.body.displayName || '').trim();
    const username = String(req.body.username || '').trim().toLowerCase().replace(/^@/,'');
    const bio = String(req.body.bio || '').trim();
    const avatar = req.body.avatarData === undefined ? undefined : req.body.avatarData;
    if (displayName.length < 2 || displayName.length > 40) {
      return res.status(400).json({ error: 'Имя должно содержать от 2 до 40 символов' });
    }
    if (!/^[a-z0-9_]{3,24}$/.test(username)) {
      return res.status(400).json({ error: 'Юзернейм: 3–24 символа, латиница, цифры и _' });
    }
    if (bio.length > 120) return res.status(400).json({ error: 'Описание: максимум 120 символов' });
    if (avatar !== undefined && avatar !== null) {
      if (typeof avatar !== 'string' || avatar.length > 1_400_000 ||
          !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar)) {
        return res.status(400).json({ error: 'Загрузи изображение PNG, JPG или WebP до 1 МБ' });
      }
    }
    const values = [displayName,username,bio,req.user.id];
    let sql = 'UPDATE users SET display_name=$1,username=$2,bio=$3';
    if (avatar !== undefined) {
      values.push(avatar);
      sql += ',avatar_data=$5';
    }
    sql += ' WHERE id=$4 RETURNING id,username,display_name,avatar_data,bio,created_at';
    const result = await pool.query(sql,values);
    if (!result.rows[0]) return res.status(404).json({ error: 'Пользователь не найден' });
    const user = safeUser(result.rows[0]);
    setAuthCookie(res,signToken(user));
    emitToUser(user.id,'profile-updated',{ user });
    res.json({ user });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Этот юзернейм уже занят' });
    console.error('profile update:',error);
    res.status(500).json({ error: 'Не удалось сохранить профиль' });
  }
});

app.get('/api/users/search', authMiddleware, async (req,res) => {
  const q = String(req.query.q || '').trim().replace(/^@/,'').slice(0,32);
  if (q.length < 2) return res.json({ users: [] });
  const result = await pool.query(
    "SELECT id,username,display_name,avatar_data FROM users " +
    "WHERE id<>$1 AND (username ILIKE $2 OR display_name ILIKE $3) ORDER BY username LIMIT 15",
    [req.user.id,q + '%','%' + q + '%']
  );
  res.json({ users: result.rows });
});

app.get('/api/stream', authMiddleware, (req,res) => {
  res.writeHead(200,{
    'Content-Type':'text/event-stream',
    'Cache-Control':'no-cache, no-transform',
    Connection:'keep-alive',
    'X-Accel-Buffering':'no',
  });
  res.write('event: connected\ndata: {"ok":true}\n\n');
  addClient(req.user.id,res);
  const heartbeat = setInterval(() => {
    try { res.write('event: ping\ndata: {}\n\n'); } catch { clearInterval(heartbeat); }
  },20000);
  req.on('close',() => {
    clearInterval(heartbeat);
    removeClient(req.user.id,res);
  });
});

app.get('/api/chats',authMiddleware,async (req,res) => {
  res.json({ chats: await listChatsForUser(req.user.id) });
});

app.get('/api/explore',authMiddleware,async (req,res) => {
  res.json({ items: await listExplore(req.user.id) });
});

app.post('/api/chats/support',authMiddleware,async (req,res) => {
  const chatId = await createSupportChatForUser(req.user.id);
  res.json({ chatId });
});

app.post('/api/chats/dm',authMiddleware,async (req,res) => {
  try {
    const username = String(req.body.username || '').trim().toLowerCase().replace(/^@/,'');
    if (!username) return res.status(400).json({ error:'Укажи юзернейм' });
    const result = await pool.query(
      'SELECT id FROM users WHERE username=$1 LIMIT 1',[username]
    );
    const target = result.rows[0];
    if (!target) return res.status(404).json({ error:'Пользователь не найден' });
    if (Number(target.id) === Number(req.user.id)) return res.status(400).json({ error:'Нельзя открыть чат с собой' });
    const existing = await pool.query(
      "SELECT c.id FROM chats c JOIN chat_members a ON a.chat_id=c.id AND a.user_id=$1 " +
      "JOIN chat_members b ON b.chat_id=c.id AND b.user_id=$2 WHERE c.type='dm' " +
      "AND (SELECT COUNT(*) FROM chat_members x WHERE x.chat_id=c.id)=2 LIMIT 1",
      [req.user.id,target.id]
    );
    let chatId = existing.rows[0] && existing.rows[0].id;
    if (!chatId) {
      const room = await pool.query(
        "INSERT INTO chats(type,owner_id,is_public) VALUES('dm',$1,FALSE) RETURNING id",
        [req.user.id]
      );
      chatId = room.rows[0].id;
      await pool.query(
        "INSERT INTO chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')",
        [chatId,req.user.id,target.id]
      );
    }
    await emitToChatMembers(chatId,'refresh',{type:'dm',chatId});
    res.status(201).json({ chatId });
  } catch (error) {
    console.error('create dm:',error);
    res.status(500).json({ error:'Не удалось открыть диалог' });
  }
});

app.post('/api/chats/group',authMiddleware,async (req,res) => {
  try {
    const title = String(req.body.title || '').trim();
    const description = String(req.body.description || '').trim();
    if (title.length < 2 || title.length > 60) return res.status(400).json({ error:'Название группы: 2–60 символов' });
    const chatId = await createRoom('group',title,description,req.user.id);
    emitToUser(req.user.id,'refresh',{type:'group',chatId});
    res.status(201).json({ chatId });
  } catch (error) {
    console.error('create group:',error);
    res.status(500).json({ error:'Не удалось создать группу' });
  }
});

app.post('/api/chats/channel',authMiddleware,async (req,res) => {
  try {
    const title = String(req.body.title || '').trim();
    const description = String(req.body.description || '').trim();
    if (title.length < 2 || title.length > 60) return res.status(400).json({ error:'Название канала: 2–60 символов' });
    const chatId = await createRoom('channel',title,description,req.user.id);
    emitToUser(req.user.id,'refresh',{type:'channel',chatId});
    res.status(201).json({ chatId });
  } catch (error) {
    console.error('create channel:',error);
    res.status(500).json({ error:'Не удалось создать канал' });
  }
});

app.post('/api/chats/:chatId/join',authMiddleware,async (req,res) => {
  try {
    const chatId = Number(req.params.chatId);
    if (!Number.isInteger(chatId)) return res.status(400).json({ error:'Некорректный ID чата' });
    const result = await pool.query('SELECT id,type,is_public FROM chats WHERE id=$1 LIMIT 1',[chatId]);
    const chat = result.rows[0];
    if (!chat) return res.status(404).json({ error:'Чат не найден' });
    if (!['group','channel'].includes(chat.type) || !chat.is_public) return res.status(403).json({ error:'Нельзя вступить в этот чат' });
    await pool.query(
      "INSERT INTO chat_members(chat_id,user_id,role) VALUES($1,$2,'member') ON CONFLICT(chat_id,user_id) DO NOTHING",
      [chatId,req.user.id]
    );
    await emitToChatMembers(chatId,'refresh',{type:'join',chatId});
    res.json({ ok:true });
  } catch (error) {
    console.error('join:',error);
    res.status(500).json({ error:'Не удалось вступить' });
  }
});

app.get('/api/chats/:chatId/members',authMiddleware,async (req,res) => {
  const chatId = Number(req.params.chatId);
  const permission = await ensureCanRead(chatId,req.user.id);
  if (permission.error) return res.status(permission.status).json({ error:permission.error });
  const result = await pool.query(
    'SELECT u.id,u.username,u.display_name,u.avatar_data,cm.role FROM chat_members cm ' +
    'JOIN users u ON u.id=cm.user_id WHERE cm.chat_id=$1 ORDER BY ' +
    "CASE cm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.display_name",
    [chatId]
  );
  res.json({ members:result.rows });
});

app.post('/api/chats/:chatId/members',authMiddleware,async (req,res) => {
  try {
    const chatId = Number(req.params.chatId);
    const permission = await ensureCanRead(chatId,req.user.id);
    if (permission.error) return res.status(permission.status).json({ error:permission.error });
    if (!['owner','admin'].includes(permission.chat.role)) return res.status(403).json({ error:'Добавлять участников может только админ' });
    const username = String(req.body.username || '').trim().toLowerCase().replace(/^@/,'');
    const target = await pool.query('SELECT id FROM users WHERE username=$1 LIMIT 1',[username]);
    if (!target.rows[0]) return res.status(404).json({ error:'Пользователь не найден' });
    await pool.query(
      "INSERT INTO chat_members(chat_id,user_id,role) VALUES($1,$2,'member') ON CONFLICT(chat_id,user_id) DO NOTHING",
      [chatId,target.rows[0].id]
    );
    emitToUser(target.rows[0].id,'refresh',{type:'invite',chatId});
    await emitToChatMembers(chatId,'refresh',{type:'members',chatId});
    res.json({ ok:true });
  } catch (error) {
    console.error('add member:',error);
    res.status(500).json({ error:'Не удалось добавить участника' });
  }
});

app.get('/api/chats/:chatId/messages',authMiddleware,async (req,res) => {
  try {
    const chatId = Number(req.params.chatId);
    const permission = await ensureCanRead(chatId,req.user.id);
    if (permission.error) return res.status(permission.status).json({ error:permission.error });
    const result = await pool.query(
      'SELECT m.id,m.chat_id,m.body,m.edited_at,m.created_at,u.id AS sender_id,' +
      'u.username AS sender_username,u.display_name AS sender_name,u.avatar_data AS sender_avatar ' +
      'FROM messages m LEFT JOIN users u ON u.id=m.user_id WHERE m.chat_id=$1 ' +
      'ORDER BY m.created_at ASC LIMIT 250',
      [chatId]
    );
    res.json({
      chat:{
        id:permission.chat.id,type:permission.chat.type,title:permission.chat.title,
        description:permission.chat.description,role:permission.chat.role,
        can_post:canPostInChat(permission.chat),
      },
      messages:result.rows,
    });
  } catch (error) {
    console.error('messages:',error);
    res.status(500).json({ error:'Не удалось загрузить сообщения' });
  }
});

app.post('/api/chats/:chatId/messages',authMiddleware,async (req,res) => {
  try {
    const chatId = Number(req.params.chatId);
    const body = String(req.body.body || '').trim();
    if (!body) return res.status(400).json({ error:'Сообщение пустое' });
    if (body.length > 4000) return res.status(400).json({ error:'Максимум 4000 символов' });
    const permission = await ensureCanRead(chatId,req.user.id);
    if (permission.error) return res.status(permission.status).json({ error:permission.error });
    if (!canPostInChat(permission.chat)) return res.status(403).json({ error:'В этом канале писать могут только админы' });
    const result = await pool.query(
      'INSERT INTO messages(chat_id,user_id,body) VALUES($1,$2,$3) RETURNING id,chat_id,body,created_at',
      [chatId,req.user.id,body]
    );
    await emitToChatMembers(chatId,'refresh',{type:'message',chatId});
    res.status(201).json({ message:result.rows[0] });
  } catch (error) {
    console.error('send message:',error);
    res.status(500).json({ error:'Не удалось отправить сообщение' });
  }
});

app.patch('/api/messages/:messageId',authMiddleware,async (req,res) => {
  try {
    const messageId = Number(req.params.messageId);
    const body = String(req.body.body || '').trim();
    if (!body || body.length > 4000) return res.status(400).json({ error:'Сообщение должно содержать от 1 до 4000 символов' });
    const result = await pool.query(
      'UPDATE messages SET body=$1,edited_at=NOW() WHERE id=$2 AND user_id=$3 RETURNING chat_id',
      [body,messageId,req.user.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error:'Сообщение не найдено или принадлежит другому пользователю' });
    await emitToChatMembers(result.rows[0].chat_id,'refresh',{type:'edit',chatId:result.rows[0].chat_id});
    res.json({ ok:true });
  } catch (error) {
    console.error('edit message:',error);
    res.status(500).json({ error:'Не удалось изменить сообщение' });
  }
});

app.delete('/api/messages/:messageId',authMiddleware,async (req,res) => {
  try {
    const messageId = Number(req.params.messageId);
    const result = await pool.query(
      'DELETE FROM messages WHERE id=$1 AND user_id=$2 RETURNING chat_id',
      [messageId,req.user.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error:'Сообщение не найдено или принадлежит другому пользователю' });
    await emitToChatMembers(result.rows[0].chat_id,'refresh',{type:'delete',chatId:result.rows[0].chat_id});
    res.json({ ok:true });
  } catch (error) {
    console.error('delete message:',error);
    res.status(500).json({ error:'Не удалось удалить сообщение' });
  }
});

app.get('/api/search/messages',authMiddleware,async (req,res) => {
  const q = String(req.query.q || '').trim().slice(0,80);
  if (q.length < 2) return res.json({ messages:[] });
  const result = await pool.query(
    'SELECT m.id,m.chat_id,m.body,m.created_at,c.title,c.type FROM messages m ' +
    'JOIN chats c ON c.id=m.chat_id JOIN chat_members cm ON cm.chat_id=c.id ' +
    'WHERE cm.user_id=$1 AND m.body ILIKE $2 ORDER BY m.created_at DESC LIMIT 30',
    [req.user.id,'%' + q + '%']
  );
  res.json({ messages:result.rows });
});

app.post('/api/calls',authMiddleware,async (req,res) => {
  try {
    const chatId = Number(req.body.chatId);
    const mode = req.body.mode === 'video' ? 'video' : 'audio';
    const permission = await ensureCanRead(chatId,req.user.id);
    if (permission.error) return res.status(permission.status).json({ error:permission.error });
    if (permission.chat.type !== 'dm') return res.status(400).json({ error:'Звонки пока доступны в личных диалогах' });
    const target = await otherDmMember(chatId,req.user.id);
    if (!target) return res.status(404).json({ error:'Собеседник не найден' });
    const id = crypto.randomUUID();
    await pool.query(
      "INSERT INTO calls(id,chat_id,caller_id,callee_id,mode,status) VALUES($1,$2,$3,$4,$5,'ringing')",
      [id,chatId,req.user.id,target.id,mode]
    );
    const caller = await getUserById(req.user.id);
    emitToUser(target.id,'incoming-call',{
      id,chat_id:chatId,mode,status:'ringing',
      caller:{id:caller.id,username:caller.username,display_name:caller.display_name,avatar_data:caller.avatar_data},
    });
    res.status(201).json({ call:{id,chat_id:chatId,mode,status:'ringing'} });
  } catch (error) {
    console.error('start call:',error);
    res.status(500).json({ error:'Не удалось начать звонок' });
  }
});

app.get('/api/calls/incoming',authMiddleware,async (req,res) => {
  await pool.query(
    "UPDATE calls SET status='ended',updated_at=NOW() WHERE callee_id=$1 AND status='ringing' AND created_at<NOW()-INTERVAL '90 seconds'",
    [req.user.id]
  );
  const result = await pool.query(
    "SELECT c.id,c.chat_id,c.mode,c.status,c.created_at,u.id AS caller_id,u.username AS caller_username," +
    "u.display_name AS caller_name,u.avatar_data AS caller_avatar FROM calls c " +
    "JOIN users u ON u.id=c.caller_id WHERE c.callee_id=$1 AND c.status='ringing' " +
    "ORDER BY c.created_at DESC LIMIT 5",
    [req.user.id]
  );
  res.json({ calls:result.rows });
});

app.get('/api/calls/:callId',authMiddleware,async (req,res) => {
  const call = await getCallForUser(req.params.callId,req.user.id);
  if (!call) return res.status(404).json({ error:'Звонок не найден' });
  res.json({ call });
});

app.get('/api/calls/:callId/signals',authMiddleware,async (req,res) => {
  const call = await getCallForUser(req.params.callId,req.user.id);
  if (!call) return res.status(404).json({ error:'Звонок не найден' });
  const after = Math.max(0,Number(req.query.after || 0));
  const result = await pool.query(
    'SELECT id,kind,payload,sender_id,created_at FROM call_signals ' +
    'WHERE call_id=$1 AND recipient_id=$2 AND id>$3 ORDER BY id ASC LIMIT 100',
    [req.params.callId,req.user.id,after]
  );
  res.json({ signals:result.rows, status:call.status });
});

app.post('/api/calls/:callId/signals',authMiddleware,async (req,res) => {
  try {
    const call = await getCallForUser(req.params.callId,req.user.id);
    if (!call) return res.status(404).json({ error:'Звонок не найден' });
    if (call.status === 'ended') return res.status(409).json({ error:'Звонок уже завершён' });
    const kind = String(req.body.kind || '');
    if (!['offer','answer','ice','reject','hangup'].includes(kind)) {
      return res.status(400).json({ error:'Неизвестный тип сигнала' });
    }
    const recipientId = Number(call.caller_id) === Number(req.user.id) ? call.callee_id : call.caller_id;
    const payload = req.body.payload === undefined ? null : req.body.payload;
    if (JSON.stringify(payload).length > 70000) return res.status(413).json({ error:'Сигнал слишком большой' });
    await pool.query(
      'INSERT INTO call_signals(call_id,sender_id,recipient_id,kind,payload) VALUES($1,$2,$3,$4,$5)',
      [req.params.callId,req.user.id,recipientId,kind,payload]
    );
    if (kind === 'answer') {
      await pool.query("UPDATE calls SET status='active',updated_at=NOW() WHERE id=$1",[req.params.callId]);
    }
    if (kind === 'reject' || kind === 'hangup') {
      await pool.query("UPDATE calls SET status='ended',updated_at=NOW() WHERE id=$1",[req.params.callId]);
    }
    emitToUser(recipientId,'call-signal',{callId:req.params.callId,kind});
    res.json({ ok:true });
  } catch (error) {
    console.error('call signal:',error);
    res.status(500).json({ error:'Не удалось передать сигнал звонка' });
  }
});

app.get('*',(_req,res) => {
  res.sendFile(path.join(rootDir,'public','index.html'));
});

async function start() {
  try {
    await initDb();
    const server = app.listen(PORT,'0.0.0.0',() => console.log('BazaM is listening on port ' + PORT));
    const shutdown = async () => {
      server.close(async () => {
        await pool.end();
        process.exit(0);
      });
      setTimeout(() => process.exit(1),10000).unref();
    };
    process.on('SIGTERM',shutdown);
    process.on('SIGINT',shutdown);
  } catch (error) {
    console.error('Failed to start BazaM:',error);
    process.exit(1);
  }
}

start();