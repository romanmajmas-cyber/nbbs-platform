import { DatabaseSync } from 'node:sqlite';
import mysql from 'mysql2/promise';
import path from 'node:path';

// Подключаемся к старому файлу SQLite
const sqliteDb = new DatabaseSync(path.join(process.cwd(), 'data.db'));

// ВНИМАНИЕ! Вставьте сюда данные, которые вам выдал Hostim при создании БД
const dbConfig = {
  host: 'ВСТАВЬТЕ_ХОСТ_ИЗ_HOSTIM',
  user: 'ВСТАВЬТЕ_ЮЗЕРА_ИЗ_HOSTIM',
  password: 'ВСТАВЬТЕ_ПАРОЛЬ_ИЗ_HOSTIM',
  database: 'ВСТАВЬТЕ_ИМЯ_БД_ИЗ_HOSTIM'
};

async function migrate() {
  console.log('Начинаем миграцию...');
  const mysqlDb = await mysql.createConnection(dbConfig);

  // 1. Юзеры
  const users = sqliteDb.prepare('SELECT * FROM users').all();
  for (const u of users) {
    await mysqlDb.query(
      'INSERT IGNORE INTO users (id, name, login, pass, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [u.id, u.name, u.login, u.pass, u.role, u.created_at]
    );
  }
  console.log(`Перенесено пользователей: ${users.length}`);

  // 2. Курсы
  const courses = sqliteDb.prepare('SELECT * FROM courses').all();
  for (const c of courses) {
    await mysqlDb.query(
      'INSERT IGNORE INTO courses (id, title, position) VALUES (?, ?, ?)',
      [c.id, c.title, c.position]
    );
  }
  console.log(`Перенесено курсов: ${courses.length}`);

  // 3. Задания
  const tasks = sqliteDb.prepare('SELECT * FROM tasks').all();
  for (const t of tasks) {
    await mysqlDb.query(
      'INSERT IGNORE INTO tasks (id, course_id, title, detail, due, kind, position, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [t.id, t.course_id, t.title, t.detail, t.due, t.kind, t.position, t.archived]
    );
  }
  console.log(`Перенесено заданий: ${tasks.length}`);

  // 4. Отметки о выполнении
  const comps = sqliteDb.prepare('SELECT * FROM completions').all();
  for (const c of comps) {
    await mysqlDb.query(
      'INSERT IGNORE INTO completions (id, task_id, user_id, done_at) VALUES (?, ?, ?, ?)',
      [c.id, c.task_id, c.user_id, c.done_at]
    );
  }
  console.log(`Перенесено отметок о выполнении: ${comps.length}`);

  // 5. Настройки (план)
  const settings = sqliteDb.prepare('SELECT * FROM settings').all();
  for (const s of settings) {
    await mysqlDb.query(
      'INSERT IGNORE INTO settings (`key`, value) VALUES (?, ?)',
      [s.key, s.value]
    );
  }
  console.log(`Перенесено настроек: ${settings.length}`);

  console.log('✅ Миграция успешно завершена!');
  await mysqlDb.end();
}

migrate().catch(console.error);