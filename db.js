'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATABASE_URL = process.env.DATABASE_URL || '';
const isPostgres = /^postgres(ql)?:\/\//i.test(DATABASE_URL);

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'attendance.db');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

let pool = null;
let sqliteDb = null;

if (isPostgres) {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 10,
  });
} else {
  const { DatabaseSync } = require('node:sqlite');
  sqliteDb = new DatabaseSync(DB_PATH);
  sqliteDb.exec('PRAGMA journal_mode = WAL;');
  sqliteDb.exec('PRAGMA foreign_keys = ON;');
}

// Convert SQLite `?` placeholders to PostgreSQL `$1, $2, ...`
function toPgSql(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

async function queryAll(sql, params = []) {
  if (isPostgres) {
    const res = await pool.query(toPgSql(sql), params);
    return res.rows;
  }
  return sqliteDb.prepare(sql).all(...params);
}

async function queryOne(sql, params = []) {
  const rows = await queryAll(sql, params);
  return rows[0] || null;
}

async function execute(sql, params = []) {
  if (isPostgres) {
    const res = await pool.query(toPgSql(sql), params);
    return { changes: res.rowCount || 0 };
  }
  const info = sqliteDb.prepare(sql).run(...params);
  return { changes: info.changes || 0, lastInsertRowid: info.lastInsertRowid };
}

async function insertAndGetId(sql, params = []) {
  if (isPostgres) {
    const pgSql = toPgSql(sql) + ' RETURNING id';
    const res = await pool.query(pgSql, params);
    return res.rows[0] ? res.rows[0].id : null;
  }
  const info = sqliteDb.prepare(sql).run(...params);
  return info.lastInsertRowid;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, originalHash] = stored.split(':');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  const a = Buffer.from(originalHash, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function initDb() {
  if (isPostgres) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS admins (
        id SERIAL PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS employees (
        id SERIAL PRIMARY KEY,
        employee_code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        mobile TEXT UNIQUE NOT NULL,
        department TEXT DEFAULT 'General',
        pin TEXT DEFAULT '',
        monthly_salary DOUBLE PRECISION DEFAULT 0,
        shift_hours DOUBLE PRECISION DEFAULT 8,
        week_off_day INTEGER DEFAULT -1,
        active INTEGER DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS attendance (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        employee_name TEXT NOT NULL,
        mobile TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('IN', 'OUT')),
        photo_filename TEXT NOT NULL,
        photo_data TEXT DEFAULT '',
        latitude DOUBLE PRECISION NOT NULL,
        longitude DOUBLE PRECISION NOT NULL,
        accuracy DOUBLE PRECISION DEFAULT 0,
        distance_meters DOUBLE PRECISION NOT NULL,
        status TEXT NOT NULL DEFAULT 'PRESENT',
        note TEXT DEFAULT '',
        date TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS advances (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        employee_name TEXT NOT NULL,
        mobile TEXT NOT NULL,
        amount DOUBLE PRECISION NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('GIVEN', 'PAID')),
        note TEXT DEFAULT '',
        date TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paid_leaves (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        date TEXT NOT NULL,
        note TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        UNIQUE(employee_id, date)
      );

      CREATE TABLE IF NOT EXISTS business_entries (
        id SERIAL PRIMARY KEY,
        month TEXT NOT NULL,
        entry_type TEXT NOT NULL CHECK(entry_type IN ('EMI', 'EXPENSE', 'EARNING')),
        title TEXT NOT NULL,
        amount DOUBLE PRECISION NOT NULL,
        date TEXT NOT NULL,
        note TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS customer_dues (
        id SERIAL PRIMARY KEY,
        customer_name TEXT NOT NULL,
        mobile TEXT NOT NULL,
        amount DOUBLE PRECISION NOT NULL,
        paid_amount DOUBLE PRECISION DEFAULT 0,
        due_date TEXT NOT NULL,
        note TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'PAID')),
        paid_at TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date);
      CREATE INDEX IF NOT EXISTS idx_attendance_created ON attendance(created_at);
      CREATE INDEX IF NOT EXISTS idx_attendance_employee ON attendance(employee_id);
      CREATE INDEX IF NOT EXISTS idx_advances_employee ON advances(employee_id);
      CREATE INDEX IF NOT EXISTS idx_business_entries_month ON business_entries(month);
      CREATE INDEX IF NOT EXISTS idx_customer_dues_status_date ON customer_dues(status, due_date);
    `);

    // Safe column migrations for existing PostgreSQL (Supabase) databases
    const pgAlters = [
      'ALTER TABLE employees ADD COLUMN IF NOT EXISTS monthly_salary DOUBLE PRECISION DEFAULT 0',
      'ALTER TABLE employees ADD COLUMN IF NOT EXISTS shift_hours DOUBLE PRECISION DEFAULT 8',
      'ALTER TABLE employees ADD COLUMN IF NOT EXISTS week_off_day INTEGER DEFAULT -1',
    ];
    for (const stmt of pgAlters) {
      try {
        await pool.query(stmt);
      } catch (_) {}
    }
  } else {
    sqliteDb.exec(`
      CREATE TABLE IF NOT EXISTS admins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        admin_id INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS employees (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        mobile TEXT UNIQUE NOT NULL,
        department TEXT DEFAULT 'General',
        pin TEXT DEFAULT '',
        monthly_salary REAL DEFAULT 0,
        shift_hours REAL DEFAULT 8,
        week_off_day INTEGER DEFAULT -1,
        active INTEGER DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS attendance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        employee_name TEXT NOT NULL,
        mobile TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('IN', 'OUT')),
        photo_filename TEXT NOT NULL,
        photo_data TEXT DEFAULT '',
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        accuracy REAL DEFAULT 0,
        distance_meters REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'PRESENT',
        note TEXT DEFAULT '',
        date TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS advances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        employee_name TEXT NOT NULL,
        mobile TEXT NOT NULL,
        amount REAL NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('GIVEN', 'PAID')),
        note TEXT DEFAULT '',
        date TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS paid_leaves (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        note TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        UNIQUE(employee_id, date),
        FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS business_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        month TEXT NOT NULL,
        entry_type TEXT NOT NULL CHECK(entry_type IN ('EMI', 'EXPENSE', 'EARNING')),
        title TEXT NOT NULL,
        amount REAL NOT NULL,
        date TEXT NOT NULL,
        note TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS customer_dues (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_name TEXT NOT NULL,
        mobile TEXT NOT NULL,
        amount REAL NOT NULL,
        paid_amount REAL DEFAULT 0,
        due_date TEXT NOT NULL,
        note TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'PAID')),
        paid_at TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date);
      CREATE INDEX IF NOT EXISTS idx_attendance_created ON attendance(created_at);
      CREATE INDEX IF NOT EXISTS idx_attendance_employee ON attendance(employee_id);
      CREATE INDEX IF NOT EXISTS idx_advances_employee ON advances(employee_id);
      CREATE INDEX IF NOT EXISTS idx_business_entries_month ON business_entries(month);
      CREATE INDEX IF NOT EXISTS idx_customer_dues_status_date ON customer_dues(status, due_date);
    `);

    // Add photo_data and salary columns to existing local SQLite DB if missing
    const sqliteAlters = [
      "ALTER TABLE attendance ADD COLUMN photo_data TEXT DEFAULT ''",
      'ALTER TABLE employees ADD COLUMN monthly_salary REAL DEFAULT 0',
      'ALTER TABLE employees ADD COLUMN shift_hours REAL DEFAULT 8',
      'ALTER TABLE employees ADD COLUMN week_off_day INTEGER DEFAULT -1',
    ];
    for (const stmt of sqliteAlters) {
      try {
        sqliteDb.exec(stmt);
      } catch (_) {}
    }
  }

  const now = new Date().toISOString();

  // Default admin: admin / admin123
  const adminRow = await queryOne('SELECT COUNT(*) AS count FROM admins');
  if (Number(adminRow.count) === 0) {
    await execute('INSERT INTO admins (username, password_hash, created_at) VALUES (?, ?, ?)', [
      'admin',
      hashPassword('admin123'),
      now,
    ]);
  }

  // Default settings (50m radius, 60 days retention, PIN required)
  const defaults = {
    office_name: 'Head Office',
    office_lat: '28.6139',
    office_lng: '77.2090',
    allowed_radius_meters: '50',
    retention_days: '60',
    require_pin: '1',
    last_cleanup_at: now,
    last_cleanup_deleted: '0',
  };

  for (const [key, value] of Object.entries(defaults)) {
    if (isPostgres) {
      await execute('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [key, value]);
    } else {
      await execute('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', [key, value]);
    }
  }

  // Seed demo employees if empty
  const empRow = await queryOne('SELECT COUNT(*) AS count FROM employees');
  if (Number(empRow.count) === 0) {
    const sql =
      'INSERT INTO employees (employee_code, name, mobile, department, pin, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)';
    await execute(sql, ['EMP001', 'Rahul Sharma', '9876543210', 'Sales', '1234', now]);
    await execute(sql, ['EMP002', 'Priya Verma', '9876543211', 'Operations', '1234', now]);
    await execute(sql, ['EMP003', 'Amit Kumar', '9876543212', 'Support', '1234', now]);
  }
}

async function getSettings() {
  const rows = await queryAll('SELECT key, value FROM settings');
  const map = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  return {
    office_name: map.office_name || 'Head Office',
    office_lat: parseFloat(map.office_lat || '28.6139'),
    office_lng: parseFloat(map.office_lng || '77.2090'),
    allowed_radius_meters: Math.max(10, parseFloat(map.allowed_radius_meters || '50')),
    retention_days: Math.max(1, parseInt(map.retention_days || '60', 10)),
    require_pin: map.require_pin === '1',
    last_cleanup_at: map.last_cleanup_at || null,
    last_cleanup_deleted: parseInt(map.last_cleanup_deleted || '0', 10),
  };
}

async function setSetting(key, value) {
  await execute(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    [key, String(value)]
  );
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

async function cleanupOldRecords() {
  const settings = await getSettings();
  const days = settings.retention_days || 60;
  const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const oldRows = await queryAll('SELECT id, photo_filename FROM attendance WHERE created_at < ?', [cutoffDate]);

  let deletedFiles = 0;
  if (!isPostgres) {
    for (const row of oldRows) {
      if (row.photo_filename) {
        const filePath = path.join(UPLOADS_DIR, path.basename(row.photo_filename));
        if (fs.existsSync(filePath)) {
          try {
            fs.unlinkSync(filePath);
            deletedFiles++;
          } catch (err) {
            console.error('Failed to delete old photo:', filePath, err.message);
          }
        }
      }
    }
  }

  const info = await execute('DELETE FROM attendance WHERE created_at < ?', [cutoffDate]);
  await execute('DELETE FROM sessions WHERE expires_at < ?', [new Date().toISOString()]);

  const now = new Date().toISOString();
  await setSetting('last_cleanup_at', now);
  await setSetting('last_cleanup_deleted', String(info.changes || 0));

  return {
    deleted_records: info.changes || 0,
    deleted_files: deletedFiles,
    retention_days: days,
    cutoff_iso: cutoffDate,
    ran_at: now,
  };
}

function getTodayDateString() {
  // Always compute date in India Standard Time (Asia/Kolkata), regardless of server UTC timezone
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

module.exports = {
  isPostgres,
  UPLOADS_DIR,
  initDb,
  queryAll,
  queryOne,
  execute,
  insertAndGetId,
  hashPassword,
  verifyPassword,
  getSettings,
  setSetting,
  haversineMeters,
  cleanupOldRecords,
  getTodayDateString,
};
