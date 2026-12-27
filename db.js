'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'attendance.db');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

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

function initDb() {
  db.exec(`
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

    CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date);
    CREATE INDEX IF NOT EXISTS idx_attendance_created ON attendance(created_at);
    CREATE INDEX IF NOT EXISTS idx_attendance_employee ON attendance(employee_id);
  `);

  const now = new Date().toISOString();

  // Default admin: admin / admin123
  const adminCount = db.prepare('SELECT COUNT(*) AS count FROM admins').get().count;
  if (adminCount === 0) {
    db.prepare('INSERT INTO admins (username, password_hash, created_at) VALUES (?, ?, ?)').run(
      'admin',
      hashPassword('admin123'),
      now
    );
  }

  // Default settings (2 months = 60 days retention)
  const defaults = {
    office_name: 'Head Office',
    office_lat: '28.6139',
    office_lng: '77.2090',
    allowed_radius_meters: '50',
    retention_days: '45',
    require_pin: '1',
    last_cleanup_at: now,
    last_cleanup_deleted: '0',
  };

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(defaults)) {
    insertSetting.run(key, value);
  }

  // Seed demo employees if empty so user can test mobile lookup immediately
  const empCount = db.prepare('SELECT COUNT(*) AS count FROM employees').get().count;
  if (empCount === 0) {
    const insertEmp = db.prepare(
      'INSERT INTO employees (employee_code, name, mobile, department, pin, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
    );
    insertEmp.run('EMP001', 'Rahul Sharma', '9876543210', 'Sales', '1234', now);
    insertEmp.run('EMP002', 'Priya Verma', '9876543211', 'Operations', '1234', now);
    insertEmp.run('EMP003', 'Amit Kumar', '9876543212', 'Support', '1234', now);
  }
}

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  return {
    office_name: map.office_name || 'Head Office',
    office_lat: parseFloat(map.office_lat || '28.6139'),
    office_lng: parseFloat(map.office_lng || '77.2090'),
    allowed_radius_meters: Math.max(10, parseFloat(map.allowed_radius_meters || '50')),
    retention_days: Math.max(1, parseInt(map.retention_days || '45', 10)),
    require_pin: map.require_pin === '1',
    last_cleanup_at: map.last_cleanup_at || null,
    last_cleanup_deleted: parseInt(map.last_cleanup_deleted || '0', 10),
  };
}

function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000; // Earth radius in meters
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

function cleanupOldRecords() {
  const settings = getSettings();
  const days = settings.retention_days || 45;
  const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const oldRows = db
    .prepare('SELECT id, photo_filename FROM attendance WHERE created_at < ?')
    .all(cutoffDate);

  let deletedFiles = 0;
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

  const info = db.prepare('DELETE FROM attendance WHERE created_at < ?').run(cutoffDate);

  // Clean expired sessions too
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString());

  const now = new Date().toISOString();
  setSetting('last_cleanup_at', now);
  setSetting('last_cleanup_deleted', String(info.changes || 0));

  return {
    deleted_records: info.changes || 0,
    deleted_files: deletedFiles,
    retention_days: days,
    cutoff_iso: cutoffDate,
    ran_at: now,
  };
}

function getTodayDateString() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

initDb();

module.exports = {
  db,
  UPLOADS_DIR,
  hashPassword,
  verifyPassword,
  getSettings,
  setSetting,
  haversineMeters,
  cleanupOldRecords,
  getTodayDateString,
};
