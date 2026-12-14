import express from 'express';
import mysql from 'mysql2/promise';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

const ADMIN_LOGIN = (process.env.ADMIN_LOGIN || 'admin').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '111111';
const SESSION_DAYS = 90;

// ---------- Восстановление пароля по почте ----------
// SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM — почтовый ящик, с которого уходят письма.
// APP_URL — адрес сайта для ссылки в письме, например https://nbbs1.apps.hostim.app
const RESET_TTL_MIN = 60;
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const mailer = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    })
  : null;
const MAIL_FROM = process.env.MAIL_FROM || process.env.SMTP_USER || '';
const isEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const utcSql = d => d.toISOString().slice(0, 19).replace('T', ' ');

function appUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '');
  console.warn('[reset] APP_URL не задан, ссылка строится из адреса запроса');
  return `${req.protocol}://${req.get('host')}`;
}

// Простое ограничение частоты запросов (в памяти процесса)
const hits = new Map();
function tooMany(key, max, windowMs = 15 * 60000) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > max;
}

async function sendResetMail(user, link) {
  const text =
    `Здравствуйте, ${user.name}!\n\n` +
    `Чтобы задать новый пароль, перейдите по ссылке (она действует ${RESET_TTL_MIN} минут и сработает один раз):\n${link}\n\n` +
    'Если вы не запрашивали восстановление пароля, просто проигнорируйте это письмо — пароль останется прежним.';
  if (!mailer) {
    console.warn(`[reset] SMTP не настроен, письмо не отправлено. Ссылка для ${user.login}: ${link}`);
    return;
  }
  await mailer.sendMail({
    from: MAIL_FROM,
    to: user.login,
    subject: 'Восстановление пароля',
    text,
    html:
      `<p>Здравствуйте, ${escHtml(user.name)}!</p>` +
      `<p>Чтобы задать новый пароль, нажмите на кнопку. Ссылка действует ${RESET_TTL_MIN} минут и сработает один раз.</p>` +
      `<p><a href="${escHtml(link)}" style="display:inline-block;padding:12px 20px;background:#3d6b57;color:#fff;border-radius:8px;text-decoration:none">Задать новый пароль</a></p>` +
      `<p style="color:#777;font-size:13px">Если кнопка не работает, скопируйте ссылку в браузер:<br>${escHtml(link)}</p>` +
      '<p style="color:#777;font-size:13px">Если вы не запрашивали восстановление пароля, просто проигнорируйте это письмо.</p>'
  });
}

// Создаем пул подключений к MySQL.
// На hostim.app достаточно одной переменной DATABASE_URL (mysql://user:pass@host:port/db),
// иначе берутся отдельные MYSQL_* / DB_* переменные.
const poolOptions = {
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  timezone: '+00:00',
  dateStrings: true,
  allowPublicKeyRetrieval: true
};
const db = process.env.DATABASE_URL
  ? mysql.createPool({ uri: process.env.DATABASE_URL, ...poolOptions })
  : mysql.createPool({
      host: process.env.MYSQL_HOST || process.env.DB_HOST || 'localhost',
      port: Number(process.env.MYSQL_PORT || process.env.DB_PORT || 3306),
      user: process.env.MYSQL_USER || process.env.DB_USER || 'root',
      password: process.env.MYSQL_PASSWORD || process.env.DB_PASSWORD || '',
      database: process.env.MYSQL_DATABASE || process.env.DB_NAME || 'default',
      ...poolOptions
    });

const SEED_COURSES = [
  [1, '1. Основы изучения Библии (Иона)', 0],
  [2, '2. Экспозиция послания к Ефесянам', 1],
  [3, '3. Основы самообразования', 2],
  [4, '4. Обзор Ветхого Завета', 3],
  [5, '5. Общая книга и общие задания', 4]
];

const SEED_TASKS = [
  [1, 'Прочитать книгу Ионы 30 раз', '', '2026-11-05', 'reading'],
  [1, 'План книги по смысловым блокам, цель книги, ключевой стих', '', '2027-02-01', 'written'],
  [1, 'Наблюдения: 10 (методичка) и 50 наблюдений', '', '2027-02-10', 'written'],
  [1, 'Ответы на вопросы', '', '2027-02-05', 'written'],
  [1, 'Толкование: изучение слов и контекст', '', '2027-02-15', 'written'],
  [1, 'Применение: характер Бога и характер служителя', '', '2027-02-25', 'written'],
  [1, 'Проверить, что работы по Ионе отправлены преподавателю', 'ku_serg@mail.ru', '2026-11-22', 'check'],
  [2, 'Читать: Дж. Стотт, «Послание к Ефесянам»', '279 стр.', '2027-01-03', 'reading'],
  [2, 'Отчёт по Стотту', '2 тыс. знаков', '2027-01-10', 'written'],
  [2, 'Эссе по Ефесянам (тема из 15)', '10–12 тыс. знаков', '2027-01-31', 'written'],
  [3, 'Установить и настроить Zotero и Anki, найти 1 словарную и 1 журнальную статью', '', '2026-11-22', 'admin'],
  [3, 'Годовой план чтения: 10–12 книг по четырём группам', '10–12 книг', '2026-11-22', 'admin'],
  [3, 'Прочитать руководство ЕААА «Как писать и оформлять богословские работы»', 'стр. 16–115', '2026-11-29', 'reading'],
  [3, 'Читать: С.И. Поварнин, «Как читать книги»', '60 стр.', '2026-11-29', 'reading'],
  [3, 'Отчёт по Поварнину: главные мысли, цитаты, комментарий', '2–3 тыс. знаков', '2026-12-06', 'written'],
  [3, 'Эссе «Как получить качественное богословское образование»', '10–12 тыс. знаков', '2026-12-27', 'written'],
  [4, 'Читать: «Ветхий Завет в 7 предложениях»', '~160 стр.', '2027-02-21', 'reading'],
  [4, 'Читать: А. Прокопенко, «Ветхий Завет говорит»', 'объём уточняется', null, 'reading'],
  [5, 'Читать: Х.Дж. Хендрикс, «Жить по книге»', '446 стр.', '2027-02-14', 'reading'],
  [5, 'Отчёт по «Жить по книге»', 'объём уточняется', '2027-02-21', 'written'],
  [5, 'Составить недельное расписание (5–6 ч в неделю)', '', '2026-11-22', 'admin'],
  [5, 'Внести в календарь сроки сдачи работ первого семестра', '', '2026-11-22', 'admin']
];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Безопасное преобразование даты для колонки DATE в MySQL
function toMysqlDate(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  if (ISO_DATE.test(s.slice(0, 10))) return s.slice(0, 10);
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

// Безопасное преобразование даты-времени в UTC 'YYYY-MM-DD HH:MM:SS'
function toMysqlDateTime(val, fallbackNow = false) {
  if (val === null || val === undefined || val === '') {
    return fallbackNow ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null;
  }
  const s = String(val).trim();
  // Если уже 'YYYY-MM-DD HH:MM:SS'
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (isNaN(d.getTime())) {
    return fallbackNow ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null;
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

async function getStudyPlan() {
  const [rows] = await db.query('SELECT value FROM settings WHERE `key`=?', ['study_plan']);
  if (rows.length === 0) return [];
  try {
    const parsed = JSON.parse(rows[0].value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function sanitizeStudyPlan(input) {
  if (!Array.isArray(input) || input.length > 60) {
    throw new Error('Некорректный план');
  }
  const plan = input.map((w, i) => ({
    week: Math.max(1, Math.min(99, Number(w.week) || (i + 1))),
    start: String(w.start || '').slice(0, 10),
    end: String(w.end || '').slice(0, 10),
    summary: String(w.summary || '').slice(0, 300),
    pages: Math.max(0, Math.min(9999, Number(w.pages) || 0)),
    hours: Math.max(0, Math.min(168, Number(w.hours) || 0)),
    items: Array.isArray(w.items) ? w.items.slice(0, 20).map(it => ({
      icon: String(it.icon || '📌').slice(0, 8),
      title: String(it.title || '').slice(0, 200),
      sub: String(it.sub || '').slice(0, 400)
    })).filter(it => it.title) : []
  })).filter(w => ISO_DATE.test(w.start) && ISO_DATE.test(w.end));
  plan.sort((a, b) => a.start.localeCompare(b.start));
  return plan;
}

const hashPw = pw => {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
};

const checkPw = (pw, stored) => {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const cur = crypto.scryptSync(pw, salt, 64);
  const ref = Buffer.from(h, 'hex');
  return ref.length === cur.length && crypto.timingSafeEqual(ref, cur);
};

async function issueSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const exp = new Date(Date.now() + SESSION_DAYS * 86400000);
  const expStr = exp.toISOString().slice(0, 19).replace('T', ' ');
  await db.query('INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)', [token, userId, expStr]);
  const [rows] = await db.query('SELECT id,name,login,role FROM users WHERE id=?', [userId]);
  res.json({ token, user: rows[0] });
}

// Функция инициализации и миграции
async function initDb() {
  // 1. Создаем таблицы, если их нет
  const tables = [
    `CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      login VARCHAR(255) UNIQUE NOT NULL,
      pass TEXT NOT NULL,
      role VARCHAR(50) NOT NULL DEFAULT 'participant',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token VARCHAR(255) PRIMARY KEY,
      user_id INT NOT NULL,
      expires_at DATETIME NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS courses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      title TEXT NOT NULL,
      position INT NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS tasks (
      id INT AUTO_INCREMENT PRIMARY KEY,
      course_id INT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT,
      due DATE,
      kind VARCHAR(50) NOT NULL DEFAULT 'written',
      position INT NOT NULL DEFAULT 0,
      archived INT NOT NULL DEFAULT 0,
      FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS completions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      task_id INT NOT NULL,
      user_id INT NOT NULL,
      done_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY unique_task_user (task_id, user_id),
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS password_resets (
      token_hash CHAR(64) PRIMARY KEY,
      user_id INT NOT NULL,
      expires_at DATETIME NOT NULL,
      used_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_reset_user (user_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
      \`key\` VARCHAR(255) PRIMARY KEY,
      value TEXT NOT NULL
    )`
  ];

  for (const sql of tables) {
    await db.query(sql);
  }

  // 2. АВТОМАТИЧЕСКАЯ МИГРАЦИЯ ИЗ SQLITE (выполняется только 1 раз)
  const sqlitePath = path.join(__dirname, 'data.db');

  if (fs.existsSync(sqlitePath)) {
    console.log('Найден файл data.db. Начинаем перенос данных в MySQL...');
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const sqliteDb = new DatabaseSync(sqlitePath);

      // Переносим пользователей
      const users = sqliteDb.prepare('SELECT * FROM users').all();
      for (const u of users) {
        await db.query(
          'INSERT IGNORE INTO users (id, name, login, pass, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          [
            Number(u.id),
            u.name || 'Без имени',
            u.login,
            u.pass,
            u.role || 'participant',
            toMysqlDateTime(u.created_at, true)
          ]
        );
      }
      console.log(`Перенесено пользователей: ${users.length}`);

      // Переносим курсы
      const courses = sqliteDb.prepare('SELECT * FROM courses').all();
      for (const c of courses) {
        await db.query(
          'INSERT IGNORE INTO courses (id, title, position) VALUES (?, ?, ?)',
          [Number(c.id), c.title, Number(c.position || 0)]
        );
      }
      console.log(`Перенесено курсов: ${courses.length}`);

      // Переносим задания (с безопасной датой due)
      const tasks = sqliteDb.prepare('SELECT * FROM tasks').all();
      for (const t of tasks) {
        await db.query(
          'INSERT IGNORE INTO tasks (id, course_id, title, detail, due, kind, position, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            Number(t.id),
            Number(t.course_id),
            t.title,
            t.detail || '',
            toMysqlDate(t.due),
            t.kind || 'written',
            Number(t.position || 0),
            Number(t.archived || 0)
          ]
        );
      }
      console.log(`Перенесено заданий: ${tasks.length}`);

      // Переносим отметки о выполнении
      const comps = sqliteDb.prepare('SELECT * FROM completions').all();
      for (const c of comps) {
        await db.query(
          'INSERT IGNORE INTO completions (id, task_id, user_id, done_at) VALUES (?, ?, ?, ?)',
          [
            Number(c.id),
            Number(c.task_id),
            Number(c.user_id),
            toMysqlDateTime(c.done_at, true)
          ]
        );
      }
      console.log(`Перенесено отметок о выполнении: ${comps.length}`);

      // Переносим настройки
      const settings = sqliteDb.prepare('SELECT * FROM settings').all();
      for (const s of settings) {
        await db.query(
          'INSERT IGNORE INTO settings (`key`, value) VALUES (?, ?)',
          [String(s.key), String(s.value)]
        );
      }
      console.log(`Перенесено настроек: ${settings.length}`);

      // Переносим сессии (чтобы активные пользователи не разлогинились)
      try {
        const sessions = sqliteDb.prepare('SELECT * FROM sessions').all();
        for (const s of sessions) {
          const expStr = toMysqlDateTime(s.expires_at, false);
          if (!expStr) continue;
          await db.query(
            'INSERT IGNORE INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)',
            [String(s.token), Number(s.user_id), expStr]
          );
        }
        console.log(`Перенесено сессий: ${sessions.length}`);
      } catch (se) {
        console.warn('Сессии не перенесены (не критично):', se.message);
      }

      // Закрываем SQLite, чтобы WAL точно сбросился на диск
      if (typeof sqliteDb.close === 'function') {
        sqliteDb.close();
      }

      console.log('✅ Данные успешно перенесены в MySQL!');

      // Переименовываем файл, чтобы миграция не запускалась при каждом рестарте
      fs.renameSync(sqlitePath, sqlitePath + '.migrated');
      // Заодно убираем WAL/SHM, если остались
      for (const ext of ['-wal', '-shm']) {
        const p = sqlitePath + ext;
        if (fs.existsSync(p)) {
          try { fs.renameSync(p, p + '.migrated'); } catch {}
        }
      }
    } catch (e) {
      console.error('❌ КРИТИЧЕСКАЯ ОШИБКА МИГРАЦИИ:', e);
      throw e; // Останавливаем сервер, чтобы данные не потерялись
    }
  }

  // 3. Проверяем базовые данные (сиды), только если курсов нет
  const [courseRows] = await db.query('SELECT COUNT(*) c FROM courses');
  if (courseRows[0].c === 0) {
    for (const c of SEED_COURSES) {
      await db.query('INSERT INTO courses (id, title, position) VALUES (?,?,?)', c);
    }
    for (let i = 0; i < SEED_TASKS.length; i++) {
      const t = SEED_TASKS[i];
      await db.query(
        'INSERT INTO tasks (course_id,title,detail,due,kind,position) VALUES (?,?,?,?,?,?)',
        [...t, i]
      );
    }
  }

  // 4. Создаём администратора, если его нет
  const [adminRows] = await db.query('SELECT id FROM users WHERE login=?', [ADMIN_LOGIN]);
  if (adminRows.length === 0) {
    await db.query(
      'INSERT INTO users (name,login,pass,role) VALUES (?,?,?,?)',
      ['Администратор', ADMIN_LOGIN, hashPw(ADMIN_PASSWORD), 'admin']
    );
    console.log(`Создан администратор: логин «${ADMIN_LOGIN}», пароль из ADMIN_PASSWORD`);
  }
}

const app = express();
app.set('trust proxy', 1); // за прокси hostim: правильный IP клиента и https
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

async function auth(req, res, next) {
  try {
    const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ error: 'Требуется вход' });

    const [rows] = await db.query(`
      SELECT s.expires_at, u.id, u.name, u.login, u.role
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ?
    `, [token]);

    const row = rows[0];

    if (!row) {
      return res.status(401).json({ error: 'Сессия истекла, войдите снова' });
    }

    const expMs = Date.parse(String(row.expires_at).replace(' ', 'T') + 'Z');
    if (Number.isNaN(expMs) || expMs < Date.now()) {
      await db.query('DELETE FROM sessions WHERE token=?', [token]);
      return res.status(401).json({ error: 'Сессия истекла, войдите снова' });
    }

    req.user = { id: Number(row.id), name: row.name, login: row.login, role: row.role };
    req.token = token;
    next();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
}

const canEdit = u => u.role === 'editor' || u.role === 'admin';
const requireEdit = (req, res, next) => canEdit(req.user) ? next() : res.status(403).json({ error: 'Нет прав' });
const requireAdmin = (req, res, next) => req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Только админ' });

app.post('/api/register', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 60);
    const login = String(req.body.login || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!name) return res.status(400).json({ error: 'Укажите имя и фамилию' });
    if (!login || login.length < 3) return res.status(400).json({ error: 'Укажите логин или почту (от 3 символов)' });
    if (password.length < 6) return res.status(400).json({ error: 'Пароль от 6 символов' });

    const [existing] = await db.query('SELECT id FROM users WHERE login=?', [login]);
    if (existing.length > 0) {
      return res.status(409).json({ error: 'Этот логин или почта уже заняты' });
    }

    const [info] = await db.query(
      'INSERT INTO users (name,login,pass,role) VALUES (?,?,?,?)',
      [name, login, hashPw(password), 'participant']
    );

    await issueSession(res, info.insertId);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const login = String(req.body.login || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    const [rows] = await db.query('SELECT * FROM users WHERE login=?', [login]);
    const u = rows[0];

    if (!u || !checkPw(password, u.pass)) {
      return res.status(401).json({ error: 'Неверный логин или пароль' });
    }
    await issueSession(res, Number(u.id));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.post('/api/password/forgot', async (req, res) => {
  const generic = { ok: true, message: 'Если эта почта зарегистрирована, мы отправили на неё письмо со ссылкой для сброса пароля. Проверьте также папку «Спам».' };
  try {
    const login = String(req.body.login || '').trim().toLowerCase();
    if (!isEmail(login)) return res.status(400).json({ error: 'Введите почту, с которой вы регистрировались' });
    if (tooMany('ip:' + req.ip, 10) || tooMany('login:' + login, 3)) return res.json(generic);

    const [rows] = await db.query('SELECT id, name, login FROM users WHERE login=?', [login]);
    const user = rows[0];
    if (!user) return res.json(generic); // не раскрываем, есть ли такой пользователь

    const token = crypto.randomBytes(32).toString('hex');
    await db.query('DELETE FROM password_resets WHERE user_id=? OR expires_at < UTC_TIMESTAMP()', [user.id]);
    await db.query('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?,?,?)',
      [sha256(token), user.id, utcSql(new Date(Date.now() + RESET_TTL_MIN * 60000))]);

    await sendResetMail(user, `${appUrl(req)}/#reset=${token}`);
    res.json(generic);
  } catch (e) {
    console.error('[reset] ошибка отправки письма:', e);
    res.status(500).json({ error: 'Не удалось отправить письмо. Попробуйте позже.' });
  }
});

app.post('/api/password/reset', async (req, res) => {
  try {
    const token = String(req.body.token || '');
    const password = String(req.body.password || '');
    const bad = 'Ссылка устарела или уже использована. Запросите новую.';
    if (!/^[a-f0-9]{64}$/.test(token)) return res.status(400).json({ error: bad });
    if (password.length < 6) return res.status(400).json({ error: 'Пароль от 6 символов' });
    if (tooMany('reset-ip:' + req.ip, 20)) return res.status(429).json({ error: 'Слишком много попыток, попробуйте позже' });

    const hash = sha256(token);
    const [rows] = await db.query(
      'SELECT user_id FROM password_resets WHERE token_hash=? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP()', [hash]);
    if (!rows.length) return res.status(400).json({ error: bad });

    // помечаем ссылку использованной (одноразовая)
    const [upd] = await db.query('UPDATE password_resets SET used_at=UTC_TIMESTAMP() WHERE token_hash=? AND used_at IS NULL', [hash]);
    if (upd.affectedRows !== 1) return res.status(400).json({ error: bad });

    const userId = Number(rows[0].user_id);
    await db.query('UPDATE users SET pass=? WHERE id=?', [hashPw(password), userId]);
    await db.query('DELETE FROM sessions WHERE user_id=?', [userId]); // выходим со всех устройств
    await issueSession(res, userId);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.post('/api/logout', auth, async (req, res) => {
  try {
    await db.query('DELETE FROM sessions WHERE token=?', [req.token]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.get('/api/me', auth, (req, res) => res.json({ user: req.user }));

app.get('/api/bootstrap', auth, async (req, res) => {
  try {
    const [users] = await db.query('SELECT id,name,role FROM users ORDER BY name');
    const [courses] = await db.query('SELECT * FROM courses ORDER BY position, id');
    const [tasks] = await db.query('SELECT * FROM tasks WHERE archived=0 ORDER BY position, id');
    const [completions] = await db.query('SELECT task_id,user_id,done_at FROM completions');
    const study_plan = await getStudyPlan();

    res.json({
      users: users.map(u => ({ id: Number(u.id), name: u.name, role: u.role })),
      courses: courses.map(c => ({ ...c, id: Number(c.id) })),
      tasks: tasks.map(t => ({ ...t, id: Number(t.id), course_id: Number(t.course_id) })),
      completions: completions.map(c => ({
        task_id: Number(c.task_id),
        user_id: Number(c.user_id),
        done_at: c.done_at
      })),
      study_plan
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.put('/api/study-plan', auth, requireAdmin, async (req, res) => {
  try {
    const plan = sanitizeStudyPlan(req.body.study_plan);
    await db.query(`
      INSERT INTO settings (\`key\`, value) VALUES (?, ?)
      ON DUPLICATE KEY UPDATE value=VALUES(value)
    `, ['study_plan', JSON.stringify(plan)]);
    res.json({ ok: true, study_plan: plan });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Не удалось сохранить план' });
  }
});

app.post('/api/toggle', auth, async (req, res) => {
  try {
    const taskId = Number(req.body.taskId);
    const done = !!req.body.done;
    if (!taskId) return res.status(400).json({ error: 'Нет задания' });

    if (done) {
      await db.query('INSERT IGNORE INTO completions (task_id,user_id) VALUES (?,?)', [taskId, req.user.id]);
    } else {
      await db.query('DELETE FROM completions WHERE task_id=? AND user_id=?', [taskId, req.user.id]);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.post('/api/courses', auth, requireEdit, async (req, res) => {
  try {
    const title = String(req.body.title || '').trim();
    if (!title) return res.status(400).json({ error: 'Нужно название' });

    const [max] = await db.query('SELECT MAX(position) m FROM courses');
    const pos = (max[0].m ?? 0) + 1;

    const [info] = await db.query('INSERT INTO courses (title, position) VALUES (?,?)', [title, pos]);
    res.json({ id: info.insertId });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.put('/api/courses/:id', auth, requireEdit, async (req, res) => {
  try {
    const title = String(req.body.title || '').trim();
    if (!title) return res.status(400).json({ error: 'Нужно название' });
    await db.query('UPDATE courses SET title=? WHERE id=?', [title, req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.delete('/api/courses/:id', auth, requireEdit, async (req, res) => {
  try {
    await db.query('DELETE FROM courses WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.post('/api/tasks', auth, requireEdit, async (req, res) => {
  try {
    const b = req.body;
    if (!b.course_id || !b.title) return res.status(400).json({ error: 'Нужны курс и задание' });

    const [max] = await db.query('SELECT MAX(position) m FROM tasks');
    const pos = (max[0].m ?? 0) + 1;

    const [info] = await db.query(
      'INSERT INTO tasks (course_id,title,detail,due,position) VALUES (?,?,?,?,?)',
      [b.course_id, b.title, b.detail || '', toMysqlDate(b.due), pos]
    );
    res.json({ id: info.insertId });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.put('/api/tasks/:id', auth, requireEdit, async (req, res) => {
  try {
    const b = req.body;
    await db.query(
      'UPDATE tasks SET title=?, detail=?, due=? WHERE id=?',
      [b.title, b.detail || '', toMysqlDate(b.due), req.params.id]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.delete('/api/tasks/:id', auth, requireEdit, async (req, res) => {
  try {
    await db.query('UPDATE tasks SET archived=1 WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.get('/api/users', auth, requireAdmin, async (req, res) => {
  try {
    const [users] = await db.query('SELECT id,name,login,role FROM users ORDER BY role DESC, name');
    res.json({ users: users.map(u => ({ id: Number(u.id), name: u.name, login: u.login, role: u.role })) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.put('/api/users/:id/role', auth, requireAdmin, async (req, res) => {
  try {
    const role = req.body.role;
    if (!['participant', 'editor', 'admin'].includes(role)) {
      return res.status(400).json({ error: 'Неверная роль' });
    }
    if (Number(req.params.id) === req.user.id && role !== 'admin') {
      return res.status(400).json({ error: 'Нельзя снять себя' });
    }
    await db.query('UPDATE users SET role=? WHERE id=?', [role, req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.delete('/api/users/:id', auth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (id === req.user.id) return res.status(400).json({ error: 'Нельзя удалить самого себя' });
    await db.query('DELETE FROM users WHERE id=?', [id]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.put('/api/me/profile', auth, async (req, res) => {
  try {
    const { name, login, password } = req.body || {};
    const updates = {};

    if (name !== undefined) {
      const n = String(name).trim();
      if (!n) return res.status(400).json({ error: 'Имя не может быть пустым' });
      updates.name = n.slice(0, 60);
    }

    if (login !== undefined) {
      const l = String(login).trim().toLowerCase();
      if (!l || l.length < 3) return res.status(400).json({ error: 'Логин или почта должны быть от 3 символов' });
      if (l !== req.user.login) {
        const [existing] = await db.query('SELECT id FROM users WHERE login=? AND id!=?', [l, req.user.id]);
        if (existing.length > 0) {
          return res.status(409).json({ error: 'Логин занят' });
        }
        updates.login = l;
      }
    }

    if (password) {
      if (String(password).length < 6) return res.status(400).json({ error: 'Пароль от 6 символов' });
      updates.pass = hashPw(String(password));
    }

    if (!Object.keys(updates).length) return res.json({ user: req.user });

    const keys = Object.keys(updates);
    const sets = keys.map(k => k + '=?').join(', ');
    await db.query('UPDATE users SET ' + sets + ' WHERE id=?', [...keys.map(k => updates[k]), req.user.id]);

    const [u] = await db.query('SELECT id,name,login,role FROM users WHERE id=?', [req.user.id]);
    res.json({ user: { id: Number(u[0].id), name: u[0].name, login: u[0].login, role: u[0].role } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.delete('/api/me/progress', auth, async (req, res) => {
  try {
    await db.query('DELETE FROM completions WHERE user_id=?', [req.user.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

// Запускаем сервер только после успешной инициализации БД и миграции
initDb().then(() => {
  app.listen(PORT, () => console.log('Сервер запущен на порту ' + PORT));
}).catch(err => {
  console.error('Сервер не запущен из-за ошибки БД:', err);
  process.exit(1);
});