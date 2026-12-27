'use strict';

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const XLSX = require('xlsx');
const {
  db,
  UPLOADS_DIR,
  hashPassword,
  verifyPassword,
  getSettings,
  setSetting,
  haversineMeters,
  cleanupOldRecords,
  getTodayDateString,
} = require('./db');

const app = express();
const PORT = process.env.PORT || 3001;

app.use(express.json({ limit: '8mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Helper to normalize mobile number to digits
function normalizeMobile(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length > 10 && digits.startsWith('91')) {
    return digits.slice(-10);
  }
  return digits;
}

// Helper: extract bearer token
function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

// Auth middleware for admin endpoints
function requireAdmin(req, res, next) {
  const token = getBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }
  const session = db
    .prepare(
      'SELECT s.token, s.admin_id, s.expires_at, a.username FROM sessions s JOIN admins a ON a.id = s.admin_id WHERE s.token = ?'
    )
    .get(token);

  if (!session || new Date(session.expires_at).getTime() < Date.now()) {
    if (session) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    }
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }

  req.admin = { id: session.admin_id, username: session.username, token: session.token };
  next();
}

// Run 2-month (60 days) cleanup on startup and every 6 hours
const startupCleanup = cleanupOldRecords();
console.log(
  `[Retention] Startup cleanup done: removed ${startupCleanup.deleted_records} records older than ${startupCleanup.retention_days} days.`
);
setInterval(() => {
  const result = cleanupOldRecords();
  if (result.deleted_records > 0) {
    console.log(
      `[Retention] Auto-cleanup removed ${result.deleted_records} records (${result.deleted_files} photos).`
    );
  }
}, 6 * 60 * 60 * 1000);

// ================= PUBLIC ENDPOINTS =================

// Public config for employee attendance UI (no secrets)
app.get('/api/config', (req, res) => {
  const s = getSettings();
  res.json({
    office_name: s.office_name,
    office_lat: s.office_lat,
    office_lng: s.office_lng,
    allowed_radius_meters: s.allowed_radius_meters,
    retention_days: s.retention_days,
    require_pin: s.require_pin,
  });
});

// Employee lookup by mobile number
app.get('/api/employees/lookup/:mobile', (req, res) => {
  const mobile = normalizeMobile(req.params.mobile);
  if (mobile.length < 10) {
    return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
  }

  const emp = db
    .prepare(
      "SELECT id, employee_code, name, mobile, department, pin, active, CASE WHEN pin != '' THEN 1 ELSE 0 END AS has_pin FROM employees WHERE mobile = ?"
    )
    .get(mobile);

  if (!emp) {
    return res.status(404).json({ error: 'No employee found with this mobile number.' });
  }
  if (!emp.active) {
    return res.status(403).json({ error: 'This employee account is inactive. Contact admin.' });
  }

  const today = getTodayDateString();
  const settings = getSettings();
  const pin = String(req.query.pin || '').trim();

  if (settings.require_pin && emp.pin && emp.pin !== pin) {
    return res.status(401).json({
      error: pin ? 'Wrong PIN / Password. Please try again.' : 'Please enter your PIN / Password to log in.',
      pin_required: true,
    });
  }

  const todayRecords = db
    .prepare(
      'SELECT id, type, created_at, distance_meters FROM attendance WHERE employee_id = ? AND date = ? ORDER BY created_at DESC'
    )
    .all(emp.id, today);

  const lastRecord = todayRecords[0] || null;
  const suggestedType = !lastRecord || lastRecord.type === 'OUT' ? 'IN' : 'OUT';

  res.json({
    employee: {
      id: emp.id,
      employee_code: emp.employee_code,
      name: emp.name,
      mobile: emp.mobile,
      department: emp.department,
    },
    today_records: todayRecords,
    suggested_type: suggestedType,
    require_pin: settings.require_pin,
  });
});

// Employee self-service attendance history (last 60 days / 2 months)
app.get('/api/employees/history/:mobile', (req, res) => {
  const mobile = normalizeMobile(req.params.mobile);
  if (mobile.length < 10) {
    return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
  }

  const emp = db
    .prepare('SELECT id, employee_code, name, mobile, department, pin, active FROM employees WHERE mobile = ?')
    .get(mobile);

  if (!emp) {
    return res.status(404).json({ error: 'No employee found with this mobile number.' });
  }
  if (!emp.active) {
    return res.status(403).json({ error: 'This employee account is inactive. Contact admin.' });
  }

  const settings = getSettings();
  const pin = String(req.query.pin || '').trim();
  if (settings.require_pin && emp.pin && emp.pin !== pin) {
    return res.status(401).json({ error: 'Please enter your valid Employee PIN to view history.' });
  }

  const records = db
    .prepare(
      'SELECT id, type, date, created_at, distance_meters, note FROM attendance WHERE employee_id = ? ORDER BY created_at ASC'
    )
    .all(emp.id);

  // Group by date: first Check-In, last Check-Out, total duration
  const byDate = {};
  for (const r of records) {
    if (!byDate[r.date]) {
      byDate[r.date] = { date: r.date, check_in: null, check_out: null, scans: [] };
    }
    byDate[r.date].scans.push({ type: r.type, time: r.created_at, distance_meters: r.distance_meters });
    if (r.type === 'IN' && !byDate[r.date].check_in) {
      byDate[r.date].check_in = r.created_at;
    }
    if (r.type === 'OUT') {
      byDate[r.date].check_out = r.created_at;
    }
  }

  const days = Object.values(byDate)
    .map((d) => {
      let duration_minutes = null;
      if (d.check_in && d.check_out) {
        const diff = new Date(d.check_out).getTime() - new Date(d.check_in).getTime();
        if (diff > 0) duration_minutes = Math.round(diff / 60000);
      }
      return {
        date: d.date,
        check_in: d.check_in,
        check_out: d.check_out,
        duration_minutes,
        scan_count: d.scans.length,
      };
    })
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  res.json({
    employee: {
      employee_code: emp.employee_code,
      name: emp.name,
      mobile: emp.mobile,
      department: emp.department,
    },
    retention_days: settings.retention_days,
    total_days_present: days.length,
    days,
  });
});

// Mark attendance (photo + GPS geofence + mobile lookup)
app.post('/api/attendance', (req, res) => {
  try {
    const mobile = normalizeMobile(req.body.mobile);
    const type = req.body.type === 'OUT' ? 'OUT' : 'IN';
    const note = String(req.body.note || '').trim().slice(0, 200);
    const pin = String(req.body.pin || '').trim();
    const photoData = String(req.body.photo || '');
    const lat = Number(req.body.latitude);
    const lng = Number(req.body.longitude);
    const accuracy = Number(req.body.accuracy || 0);

    if (mobile.length < 10) {
      return res.status(400).json({ error: 'Valid 10-digit mobile number is required.' });
    }

    const emp = db.prepare('SELECT * FROM employees WHERE mobile = ?').get(mobile);
    if (!emp) {
      return res.status(404).json({ error: 'Employee not found for this mobile number.' });
    }
    if (!emp.active) {
      return res.status(403).json({ error: 'Employee account is inactive.' });
    }

    const settings = getSettings();
    if (settings.require_pin && emp.pin && emp.pin !== pin) {
      return res.status(401).json({ error: 'Invalid Employee PIN.' });
    }

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
      return res.status(400).json({ error: 'Valid GPS location is required to mark attendance.' });
    }

    // Server-side geofence validation
    const distance = haversineMeters(lat, lng, settings.office_lat, settings.office_lng);
    if (distance > settings.allowed_radius_meters) {
      return res.status(403).json({
        error: `You are ${distance}m away from ${settings.office_name}. Maximum allowed distance is ${settings.allowed_radius_meters}m.`,
        distance_meters: distance,
        allowed_radius_meters: settings.allowed_radius_meters,
      });
    }

    // Validate base64 photo
    const match = photoData.match(/^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/i);
    if (!match) {
      return res.status(400).json({ error: 'Please capture a selfie photo before submitting.' });
    }
    const ext = match[1].toLowerCase() === 'png' ? 'png' : 'jpg';
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length < 500) {
      return res.status(400).json({ error: 'Captured photo appears invalid or empty.' });
    }
    if (buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Photo size is too large (max 5 MB).' });
    }

    const filename = `att_${emp.id}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(UPLOADS_DIR, filename), buffer);

    const now = new Date().toISOString();
    const today = getTodayDateString();

    const info = db
      .prepare(
        `INSERT INTO attendance
         (employee_id, employee_name, mobile, type, photo_filename, latitude, longitude, accuracy, distance_meters, status, note, date, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PRESENT', ?, ?, ?)`
      )
      .run(
        emp.id,
        emp.name,
        emp.mobile,
        type,
        filename,
        lat,
        lng,
        Number.isFinite(accuracy) ? Math.round(accuracy) : 0,
        distance,
        note,
        today,
        now
      );

    res.status(201).json({
      message: `${type === 'IN' ? 'Check-In' : 'Check-Out'} marked successfully for ${emp.name}!`,
      record: {
        id: info.lastInsertRowid,
        employee_name: emp.name,
        mobile: emp.mobile,
        type,
        distance_meters: distance,
        date: today,
        created_at: now,
      },
    });
  } catch (err) {
    console.error('Error marking attendance:', err);
    res.status(500).json({ error: 'Server error while saving attendance.' });
  }
});

// ================= ADMIN AUTH =================

app.post('/api/admin/login', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  const admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(username);
  if (!admin || !verifyPassword(password, admin.password_hash)) {
    return res.status(401).json({ error: 'Invalid username or password.' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000); // 7 days

  db.prepare('INSERT INTO sessions (token, admin_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
    token,
    admin.id,
    expiresAt.toISOString(),
    now.toISOString()
  );

  res.json({
    token,
    admin: { id: admin.id, username: admin.username },
  });
});

app.post('/api/admin/logout', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.admin.token);
  res.json({ message: 'Logged out.' });
});

app.get('/api/admin/me', requireAdmin, (req, res) => {
  res.json({ admin: { id: req.admin.id, username: req.admin.username } });
});

// Protected photo serving
app.get('/api/admin/photos/:filename', (req, res) => {
  const token = req.query.token || getBearerToken(req);
  if (!token) return res.status(401).send('Unauthorized');
  const session = db.prepare('SELECT expires_at FROM sessions WHERE token = ?').get(String(token));
  if (!session || new Date(session.expires_at).getTime() < Date.now()) {
    return res.status(401).send('Session expired');
  }

  const safeName = path.basename(req.params.filename);
  const fullPath = path.join(UPLOADS_DIR, safeName);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).send('Photo not found');
  }
  res.sendFile(fullPath);
});

// ================= ADMIN DASHBOARD & RECORDS =================

app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const today = getTodayDateString();
  const settings = getSettings();

  const totalEmployees = db.prepare('SELECT COUNT(*) AS count FROM employees WHERE active = 1').get().count;
  const presentToday = db
    .prepare("SELECT COUNT(DISTINCT employee_id) AS count FROM attendance WHERE date = ? AND type = 'IN'")
    .get(today).count;
  const totalRecords = db.prepare('SELECT COUNT(*) AS count FROM attendance').get().count;
  const todayTotalScans = db.prepare('SELECT COUNT(*) AS count FROM attendance WHERE date = ?').get(today).count;

  const cutoffDate = new Date(Date.now() - settings.retention_days * 24 * 60 * 60 * 1000).toISOString();
  const expirableCount = db
    .prepare('SELECT COUNT(*) AS count FROM attendance WHERE created_at < ?')
    .get(cutoffDate).count;

  res.json({
    total_employees: totalEmployees,
    present_today: presentToday,
    absent_today: Math.max(0, totalEmployees - presentToday),
    today_scans: todayTotalScans,
    total_records: totalRecords,
    retention_days: settings.retention_days,
    cutoff_date: cutoffDate.slice(0, 10),
    expirable_count: expirableCount,
    last_cleanup_at: settings.last_cleanup_at,
    last_cleanup_deleted: settings.last_cleanup_deleted,
  });
});

app.get('/api/admin/attendance', requireAdmin, (req, res) => {
  const { from, to, search, type } = req.query;
  const clauses = [];
  const params = [];

  if (from) {
    clauses.push('date >= ?');
    params.push(String(from));
  }
  if (to) {
    clauses.push('date <= ?');
    params.push(String(to));
  }
  if (type === 'IN' || type === 'OUT') {
    clauses.push('type = ?');
    params.push(type);
  }
  if (search) {
    clauses.push('(employee_name LIKE ? OR mobile LIKE ?)');
    const like = `%${String(search).trim()}%`;
    params.push(like, like);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM attendance ${where} ORDER BY created_at DESC LIMIT 500`)
    .all(...params);

  res.json({ records: rows });
});

app.delete('/api/admin/attendance/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = db.prepare('SELECT photo_filename FROM attendance WHERE id = ?').get(id);
  if (!row) {
    return res.status(404).json({ error: 'Record not found.' });
  }
  db.prepare('DELETE FROM attendance WHERE id = ?').run(id);

  if (row.photo_filename) {
    const filePath = path.join(UPLOADS_DIR, path.basename(row.photo_filename));
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch (_) {}
    }
  }
  res.json({ message: 'Attendance record deleted.' });
});

app.get('/api/admin/attendance/export', requireAdmin, (req, res) => {
  const { from, to } = req.query;
  const clauses = [];
  const params = [];
  if (from) {
    clauses.push('date >= ?');
    params.push(String(from));
  }
  if (to) {
    clauses.push('date <= ?');
    params.push(String(to));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM attendance ${where} ORDER BY created_at DESC`).all(...params);

  const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
  const headers = ['ID', 'Employee Name', 'Mobile', 'Type', 'Date', 'Timestamp', 'Distance (m)', 'Latitude', 'Longitude', 'Note'];
  const lines = [headers.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.id,
        escapeCsv(r.employee_name),
        escapeCsv(r.mobile),
        r.type,
        r.date,
        r.created_at,
        r.distance_meters,
        r.latitude,
        r.longitude,
        escapeCsv(r.note),
      ].join(',')
    );
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="attendance_${getTodayDateString()}.csv"`);
  res.send(lines.join('\n'));
});

// Monthly per-employee daily attendance report
app.get('/api/admin/report', requireAdmin, (req, res) => {
  const employeeId = parseInt(req.query.employee_id, 10);
  const now = new Date();
  const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : defaultMonth;

  const [yearNum, monthNum] = month.split('-').map(Number);
  const daysInMonth = new Date(yearNum, monthNum, 0).getDate();
  const fromDate = `${month}-01`;
  const toDate = `${month}-${String(daysInMonth).padStart(2, '0')}`;
  const todayStr = getTodayDateString();

  if (!employeeId) {
    return res.status(400).json({ error: 'Please select an employee.' });
  }

  const emp = db
    .prepare('SELECT id, employee_code, name, mobile, department FROM employees WHERE id = ?')
    .get(employeeId);
  if (!emp) {
    return res.status(404).json({ error: 'Employee not found.' });
  }

  const records = db
    .prepare(
      'SELECT id, type, date, created_at, distance_meters, note FROM attendance WHERE employee_id = ? AND date >= ? AND date <= ? ORDER BY created_at ASC'
    )
    .all(employeeId, fromDate, toDate);

  const byDate = {};
  for (const r of records) {
    if (!byDate[r.date]) {
      byDate[r.date] = { check_in: null, check_out: null, scans: 0 };
    }
    byDate[r.date].scans++;
    if (r.type === 'IN' && !byDate[r.date].check_in) byDate[r.date].check_in = r.created_at;
    if (r.type === 'OUT') byDate[r.date].check_out = r.created_at;
  }

  const days = [];
  let presentDays = 0;
  let absentDays = 0;
  let totalMinutes = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${month}-${String(day).padStart(2, '0')}`;
    const dt = new Date(yearNum, monthNum - 1, day);
    const dayName = dt.toLocaleDateString('en-IN', { weekday: 'short' });
    const entry = byDate[dateStr];
    const isFuture = dateStr > todayStr;

    let status = 'FUTURE';
    let durationMinutes = null;
    if (entry) {
      status = 'PRESENT';
      presentDays++;
      if (entry.check_in && entry.check_out) {
        const diff = new Date(entry.check_out).getTime() - new Date(entry.check_in).getTime();
        if (diff > 0) {
          durationMinutes = Math.round(diff / 60000);
          totalMinutes += durationMinutes;
        }
      }
    } else if (!isFuture) {
      status = 'ABSENT';
      absentDays++;
    }

    days.push({
      date: dateStr,
      day_name: dayName,
      status,
      check_in: entry ? entry.check_in : null,
      check_out: entry ? entry.check_out : null,
      duration_minutes: durationMinutes,
      scan_count: entry ? entry.scans : 0,
    });
  }

  res.json({
    employee: emp,
    month,
    summary: {
      present_days: presentDays,
      absent_days: absentDays,
      total_minutes: totalMinutes,
    },
    days,
  });
});

// Helper: compute date range list (YYYY-MM-DD) capped at 120 days
function getDateRangeList(fromStr, toStr) {
  const dates = [];
  const start = new Date(`${fromStr}T00:00:00`);
  const end = new Date(`${toStr}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return dates;
  }
  const cur = new Date(start);
  while (cur <= end && dates.length < 120) {
    const y = cur.getFullYear();
    const m = String(cur.getMonth() + 1).padStart(2, '0');
    const d = String(cur.getDate()).padStart(2, '0');
    dates.push(`${y}-${m}-${d}`);
    cur.setDate(cur.getDate() + 1);
  }
  return dates;
}

function fmtMinutesSimple(mins) {
  if (mins === null || mins === undefined) return '';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function fmtTimeIST(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
}

// Export Excel (.xlsx) for ALL employees (or single employee) over custom date range
app.get('/api/admin/report/export-xlsx', (req, res) => {
  const token = req.query.token || getBearerToken(req);
  if (!token) return res.status(401).json({ error: 'Authentication required.' });
  const session = db.prepare('SELECT expires_at FROM sessions WHERE token = ?').get(String(token));
  if (!session || new Date(session.expires_at).getTime() < Date.now()) {
    return res.status(401).json({ error: 'Session expired.' });
  }

  const now = new Date();
  const defaultFrom = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  const defaultTo = getTodayDateString();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? String(req.query.from) : defaultFrom;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? String(req.query.to) : defaultTo;
  const employeeId = req.query.employee_id ? parseInt(req.query.employee_id, 10) : null;

  const dates = getDateRangeList(from, to);
  if (dates.length === 0) {
    return res.status(400).json({ error: 'Invalid date range.' });
  }

  const employees = employeeId
    ? db.prepare('SELECT id, employee_code, name, mobile, department FROM employees WHERE id = ?').all(employeeId)
    : db.prepare('SELECT id, employee_code, name, mobile, department FROM employees ORDER BY name ASC').all();

  const allRecords = db
    .prepare(
      'SELECT employee_id, type, date, created_at FROM attendance WHERE date >= ? AND date <= ? ORDER BY created_at ASC'
    )
    .all(from, to);

  // Map: empId -> date -> { check_in, check_out }
  const map = {};
  for (const r of allRecords) {
    if (!map[r.employee_id]) map[r.employee_id] = {};
    if (!map[r.employee_id][r.date]) map[r.employee_id][r.date] = { check_in: null, check_out: null };
    const slot = map[r.employee_id][r.date];
    if (r.type === 'IN' && !slot.check_in) slot.check_in = r.created_at;
    if (r.type === 'OUT') slot.check_out = r.created_at;
  }

  // Sheet 1: Summary matrix (1 row per employee, 1 column per date + totals)
  const summaryRows = [];
  const detailRows = [];

  for (const emp of employees) {
    let presentDays = 0;
    let absentDays = 0;
    let totalMinutes = 0;
    const row = {
      Code: emp.employee_code,
      Name: emp.name,
      Mobile: emp.mobile,
      Department: emp.department,
    };

    const empMap = map[emp.id] || {};
    for (const d of dates) {
      const entry = empMap[d];
      const isFuture = d > defaultTo;
      if (entry) {
        presentDays++;
        let durMin = null;
        if (entry.check_in && entry.check_out) {
          const diff = new Date(entry.check_out).getTime() - new Date(entry.check_in).getTime();
          if (diff > 0) {
            durMin = Math.round(diff / 60000);
            totalMinutes += durMin;
          }
        }
        row[d] = durMin !== null ? fmtMinutesSimple(durMin) : 'P';
        detailRows.push({
          Date: d,
          Code: emp.employee_code,
          Name: emp.name,
          Mobile: emp.mobile,
          Status: 'PRESENT',
          'Check-In': fmtTimeIST(entry.check_in),
          'Check-Out': fmtTimeIST(entry.check_out),
          'Working Time': fmtMinutesSimple(durMin),
          Minutes: durMin || 0,
        });
      } else if (!isFuture) {
        absentDays++;
        row[d] = 'A';
        detailRows.push({
          Date: d,
          Code: emp.employee_code,
          Name: emp.name,
          Mobile: emp.mobile,
          Status: 'ABSENT',
          'Check-In': '',
          'Check-Out': '',
          'Working Time': '',
          Minutes: 0,
        });
      } else {
        row[d] = '';
      }
    }

    row['Present Days'] = presentDays;
    row['Absent Days'] = absentDays;
    row['Total Hours'] = fmtMinutesSimple(totalMinutes) || '0m';
    row['Total Minutes'] = totalMinutes;
    summaryRows.push(row);
  }

  const wb = XLSX.utils.book_new();
  const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
  const wsDetails = XLSX.utils.json_to_sheet(detailRows);
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Monthly Summary');
  XLSX.utils.book_append_sheet(wb, wsDetails, 'Daily Details');

  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const label = employeeId && employees[0] ? employees[0].employee_code : 'all_employees';
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="attendance_${label}_${from}_to_${to}.xlsx"`);
  res.send(buf);
});

// ================= ADMIN EMPLOYEES CRUD =================

app.get('/api/admin/employees', requireAdmin, (req, res) => {
  const rows = db
    .prepare('SELECT id, employee_code, name, mobile, department, pin, active, created_at FROM employees ORDER BY id DESC')
    .all();
  res.json({ employees: rows });
});

app.post('/api/admin/employees', requireAdmin, (req, res) => {
  const name = String(req.body.name || '').trim();
  const mobile = normalizeMobile(req.body.mobile);
  const department = String(req.body.department || 'General').trim() || 'General';
  const pin = String(req.body.pin || '').trim();

  if (!name) return res.status(400).json({ error: 'Employee name is required.' });
  if (mobile.length !== 10) return res.status(400).json({ error: 'Mobile number must be 10 digits.' });

  const existing = db.prepare('SELECT id FROM employees WHERE mobile = ?').get(mobile);
  if (existing) {
    return res.status(409).json({ error: 'An employee with this mobile number already exists.' });
  }

  const maxId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM employees').get().m;
  const code = `EMP${String(maxId + 1).padStart(3, '0')}`;
  const now = new Date().toISOString();

  const info = db
    .prepare(
      'INSERT INTO employees (employee_code, name, mobile, department, pin, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
    )
    .run(code, name, mobile, department, pin, now);

  res.status(201).json({
    message: 'Employee added successfully.',
    employee: { id: info.lastInsertRowid, employee_code: code, name, mobile, department, pin, active: 1, created_at: now },
  });
});

app.put('/api/admin/employees/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = db.prepare('SELECT * FROM employees WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Employee not found.' });

  const name = req.body.name !== undefined ? String(req.body.name).trim() : existing.name;
  const mobile = req.body.mobile !== undefined ? normalizeMobile(req.body.mobile) : existing.mobile;
  const department = req.body.department !== undefined ? String(req.body.department).trim() : existing.department;
  const pin = req.body.pin !== undefined ? String(req.body.pin).trim() : existing.pin;
  const active = req.body.active !== undefined ? (req.body.active ? 1 : 0) : existing.active;

  if (!name) return res.status(400).json({ error: 'Name is required.' });
  if (mobile.length !== 10) return res.status(400).json({ error: 'Mobile must be 10 digits.' });

  const dup = db.prepare('SELECT id FROM employees WHERE mobile = ? AND id != ?').get(mobile, id);
  if (dup) return res.status(409).json({ error: 'Another employee already uses this mobile number.' });

  db.prepare(
    'UPDATE employees SET name = ?, mobile = ?, department = ?, pin = ?, active = ? WHERE id = ?'
  ).run(name, mobile, department, pin, active, id);

  res.json({ message: 'Employee updated.' });
});

app.delete('/api/admin/employees/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  // Delete associated photo files
  const photos = db.prepare('SELECT photo_filename FROM attendance WHERE employee_id = ?').all(id);
  for (const p of photos) {
    if (p.photo_filename) {
      const fp = path.join(UPLOADS_DIR, path.basename(p.photo_filename));
      if (fs.existsSync(fp)) {
        try {
          fs.unlinkSync(fp);
        } catch (_) {}
      }
    }
  }
  const info = db.prepare('DELETE FROM employees WHERE id = ?').run(id);
  if (!info.changes) return res.status(404).json({ error: 'Employee not found.' });
  res.json({ message: 'Employee and their attendance records deleted.' });
});

// ================= ADMIN SETTINGS & CLEANUP =================

app.get('/api/admin/settings', requireAdmin, (req, res) => {
  res.json({ settings: getSettings() });
});

app.put('/api/admin/settings', requireAdmin, (req, res) => {
  const { office_name, office_lat, office_lng, allowed_radius_meters, retention_days, require_pin } = req.body;

  if (office_name !== undefined) setSetting('office_name', String(office_name).trim() || 'Head Office');
  if (office_lat !== undefined && Number.isFinite(Number(office_lat))) {
    setSetting('office_lat', String(Number(office_lat)));
  }
  if (office_lng !== undefined && Number.isFinite(Number(office_lng))) {
    setSetting('office_lng', String(Number(office_lng)));
  }
  if (allowed_radius_meters !== undefined && Number.isFinite(Number(allowed_radius_meters))) {
    setSetting('allowed_radius_meters', String(Math.max(10, Number(allowed_radius_meters))));
  }
  if (retention_days !== undefined && Number.isFinite(Number(retention_days))) {
    setSetting('retention_days', String(Math.max(1, Math.min(365, parseInt(retention_days, 10)))));
  }
  if (require_pin !== undefined) {
    setSetting('require_pin', require_pin ? '1' : '0');
  }

  res.json({ message: 'Settings saved successfully.', settings: getSettings() });
});

app.post('/api/admin/cleanup', requireAdmin, (req, res) => {
  const result = cleanupOldRecords();
  res.json({
    message: `Cleanup complete: removed ${result.deleted_records} old record(s) and ${result.deleted_files} photo(s).`,
    result,
  });
});

app.put('/api/admin/password', requireAdmin, (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password || String(new_password).length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  }
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
  if (!verifyPassword(current_password, admin.password_hash)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hashPassword(new_password), req.admin.id);
  res.json({ message: 'Password updated successfully.' });
});

app.listen(PORT, () => {
  console.log(`Attendance App running at http://localhost:${PORT}`);
});
