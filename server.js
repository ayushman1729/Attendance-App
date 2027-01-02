'use strict';

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const XLSX = require('xlsx');
const {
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
} = require('./db');

const app = express();
const PORT = process.env.PORT || 3001;

app.use(express.json({ limit: '8mb' }));
app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'allow' }));

// Helper to normalize mobile number to digits
function normalizeMobile(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length > 10 && digits.startsWith('91')) {
    return digits.slice(-10);
  }
  return digits;
}

function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

// Auth middleware for admin endpoints
async function requireAdmin(req, res, next) {
  try {
    const token = getBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }
    const session = await queryOne(
      'SELECT s.token, s.admin_id, s.expires_at, a.username FROM sessions s JOIN admins a ON a.id = s.admin_id WHERE s.token = ?',
      [token]
    );
    if (!session || new Date(session.expires_at).getTime() < Date.now()) {
      if (session) {
        await execute('DELETE FROM sessions WHERE token = ?', [token]);
      }
      return res.status(401).json({ error: 'Session expired. Please log in again.' });
    }
    req.admin = { id: session.admin_id, username: session.username, token: session.token };
    next();
  } catch (err) {
    console.error('Auth error:', err);
    res.status(500).json({ error: 'Authentication error.' });
  }
}

// ================= PUBLIC ENDPOINTS =================

app.get('/api/config', async (req, res) => {
  try {
    const s = await getSettings();
    res.json({
      office_name: s.office_name,
      office_lat: s.office_lat,
      office_lng: s.office_lng,
      allowed_radius_meters: s.allowed_radius_meters,
      retention_days: s.retention_days,
      require_pin: s.require_pin,
    });
  } catch (err) {
    console.error('Config error:', err);
    res.status(500).json({ error: 'Failed to load config.' });
  }
});

// Employee lookup by mobile number (PIN required when enabled)
app.get('/api/employees/lookup/:mobile', async (req, res) => {
  try {
    const mobile = normalizeMobile(req.params.mobile);
    if (mobile.length < 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    }

    const emp = await queryOne(
      "SELECT id, employee_code, name, mobile, department, pin, active, CASE WHEN pin != '' THEN 1 ELSE 0 END AS has_pin FROM employees WHERE mobile = ?",
      [mobile]
    );

    if (!emp) {
      return res.status(404).json({ error: 'No employee found with this mobile number.' });
    }
    if (!emp.active) {
      return res.status(403).json({ error: 'This employee account is inactive. Contact admin.' });
    }

    const today = getTodayDateString();
    const settings = await getSettings();
    const pin = String(req.headers['x-employee-pin'] || req.query.pin || '').trim();

    if (settings.require_pin && emp.pin && emp.pin !== pin) {
      return res.status(401).json({
        error: pin ? 'Wrong PIN / Password. Please try again.' : 'Please enter your PIN / Password to log in.',
        pin_required: true,
      });
    }

    const todayRecords = await queryAll(
      'SELECT id, type, created_at, distance_meters FROM attendance WHERE employee_id = ? AND date = ? ORDER BY created_at DESC',
      [emp.id, today]
    );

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
  } catch (err) {
    console.error('Lookup error:', err);
    res.status(500).json({ error: 'Database error during lookup.' });
  }
});

const MISSED_OUT_MINUTES = 240; // 4 hours default credit for forgotten Check-Out on past dates

// Helper: pair alternating IN/OUT scans into sessions and calculate exact total worked minutes
// For forgotten Check-Outs on past dates (date < today), auto-credit HALF of shift_hours ONLY up to that half-shift cap
// so an accidental extra Check-In after finishing a shift (e.g. S1=6h21m, S2=accidental IN) never adds +4h/+4.5h!
function pairSessions(scans, dateStr, todayStr, shiftHours = 8) {
  const missedOutMinutes = Math.round((Math.max(1, Number(shiftHours) || 8) * 60) / 2);
  const sessions = [];
  let openIn = null;
  let totalMinutes = 0;
  let hasMissedOut = false;

  for (const s of scans) {
    if (s.type === 'IN') {
      if (openIn) {
        // Preserve any previous unclosed IN instead of silently dropping it
        const isPast = Boolean(dateStr && todayStr && dateStr < todayStr);
        if (isPast) {
          hasMissedOut = true;
          const credit = Math.max(0, missedOutMinutes - totalMinutes);
          totalMinutes += credit;
          sessions.push({ check_in: openIn, check_out: null, duration_minutes: credit, missed_out: true });
        } else {
          sessions.push({ check_in: openIn, check_out: null, duration_minutes: null, missed_out: false });
        }
      }
      openIn = s.created_at || s.time;
    } else if (s.type === 'OUT' && openIn) {
      const outTime = s.created_at || s.time;
      const diff = new Date(outTime).getTime() - new Date(openIn).getTime();
      const mins = diff > 0 ? Math.round(diff / 60000) : 0;
      totalMinutes += mins;
      sessions.push({ check_in: openIn, check_out: outTime, duration_minutes: mins, missed_out: false });
      openIn = null;
    }
  }
  if (openIn) {
    const isPast = Boolean(dateStr && todayStr && dateStr < todayStr);
    if (isPast) {
      hasMissedOut = true;
      const credit = Math.max(0, missedOutMinutes - totalMinutes);
      totalMinutes += credit;
      sessions.push({ check_in: openIn, check_out: null, duration_minutes: credit, missed_out: true });
    } else {
      sessions.push({ check_in: openIn, check_out: null, duration_minutes: null, missed_out: false });
    }
  }

  return {
    sessions,
    session_count: sessions.length,
    has_missed_out: hasMissedOut,
    total_minutes: sessions.some((x) => x.duration_minutes !== null) ? totalMinutes : null,
    first_in: sessions.length > 0 ? sessions[0].check_in : null,
    last_out: [...sessions].reverse().find((x) => x.check_out)?.check_out || null,
  };
}

// Employee self-service attendance history
app.get('/api/employees/history/:mobile', async (req, res) => {
  try {
    const mobile = normalizeMobile(req.params.mobile);
    if (mobile.length < 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    }

    const emp = await queryOne(
      'SELECT id, employee_code, name, mobile, department, pin, active, shift_hours, week_off_day FROM employees WHERE mobile = ?',
      [mobile]
    );

    if (!emp) {
      return res.status(404).json({ error: 'No employee found with this mobile number.' });
    }
    if (!emp.active) {
      return res.status(403).json({ error: 'This employee account is inactive. Contact admin.' });
    }

    const settings = await getSettings();
    const pin = String(req.headers['x-employee-pin'] || req.query.pin || '').trim();
    if (settings.require_pin && emp.pin && emp.pin !== pin) {
      return res.status(401).json({ error: 'Please enter your valid Employee PIN to view history.' });
    }

    const records = await queryAll(
      'SELECT id, type, date, created_at, distance_meters, note FROM attendance WHERE employee_id = ? ORDER BY date ASC, created_at ASC, id ASC',
      [emp.id]
    );
    const extraLeaves = await queryAll(
      'SELECT date FROM paid_leaves WHERE employee_id = ?',
      [emp.id]
    );
    const extraLeaveSet = new Set(extraLeaves.map((l) => l.date));
    const weekOffDay = emp.week_off_day === null || emp.week_off_day === undefined ? -1 : parseInt(emp.week_off_day, 10);
    const shiftHours = Math.max(1, Number(emp.shift_hours) || 8);

    const byDate = {};
    for (const r of records) {
      if (!byDate[r.date]) {
        byDate[r.date] = [];
      }
      byDate[r.date].push(r);
    }

    const todayStr = getTodayDateString();
    // Build date set covering all attended dates + recent paid holidays/leaves up to today (last 31 days)
    const dateSet = new Set(Object.keys(byDate));
    for (let i = 0; i < 31; i++) {
      const ds = addDaysIso(todayStr, -i);
      const [yy, mm, dd] = ds.split('-').map(Number);
      const dow = new Date(yy, mm - 1, dd).getDay();
      if (dow === weekOffDay || extraLeaveSet.has(ds)) {
        dateSet.add(ds);
      }
    }

    const days = [...dateSet]
      .sort((a, b) => (a < b ? 1 : -1))
      .map((date) => {
        const scans = byDate[date] || [];
        const [yy, mm, dd] = date.split('-').map(Number);
        const dow = new Date(yy, mm - 1, dd).getDay();
        const isPaidHoliday = dow === weekOffDay || extraLeaveSet.has(date);

        let holidayStatus = null;
        if (isPaidHoliday) {
          const prevDate = addDaysIso(date, -1);
          const nextDate = addDaysIso(date, 1);
          const prevAbsent = prevDate <= todayStr && !(byDate[prevDate] && byDate[prevDate].length > 0);
          const nextAbsent = nextDate <= todayStr && !(byDate[nextDate] && byDate[nextDate].length > 0);
          const isSandwiched = prevAbsent || nextAbsent;
          if (isSandwiched) holidayStatus = 'SANDWICH';
          else if (scans.length > 0) holidayStatus = 'HOLIDAY_WORKED';
          else holidayStatus = 'PAID_LEAVE';
        }

        if (scans.length > 0) {
          const paired = pairSessions(scans, date, todayStr, shiftHours);
          return {
            date,
            check_in: paired.first_in,
            check_out: paired.last_out,
            duration_minutes: paired.total_minutes,
            has_missed_out: paired.has_missed_out,
            holiday_status: holidayStatus,
            shift_hours: shiftHours,
            session_count: paired.session_count,
            sessions: paired.sessions,
            scan_count: scans.length,
          };
        }
        return {
          date,
          check_in: null,
          check_out: null,
          duration_minutes: holidayStatus === 'PAID_LEAVE' ? shiftHours * 60 : 0,
          has_missed_out: false,
          holiday_status: holidayStatus,
          shift_hours: shiftHours,
          session_count: 0,
          sessions: [],
          scan_count: 0,
        };
      });

    res.json({
      employee: {
        employee_code: emp.employee_code,
        name: emp.name,
        mobile: emp.mobile,
        department: emp.department,
      },
      retention_days: settings.retention_days,
      total_days_present: Object.keys(byDate).length,
      days,
    });
  } catch (err) {
    console.error('History error:', err);
    res.status(500).json({ error: 'Database error loading history.' });
  }
});

// Serialize concurrent attendance writes per employee to prevent double IN/OUT race conditions
const employeeAttendanceLocks = new Map();
function withEmployeeLock(empId, fn) {
  const prev = employeeAttendanceLocks.get(empId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  employeeAttendanceLocks.set(empId, run);
  run.finally(() => {
    if (employeeAttendanceLocks.get(empId) === run) {
      employeeAttendanceLocks.delete(empId);
    }
  });
  return run;
}

// Mark attendance (photo stored in DB + disk on SQLite, strict GPS geofence)
app.post('/api/attendance', async (req, res) => {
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

    const emp = await queryOne('SELECT * FROM employees WHERE mobile = ?', [mobile]);
    if (!emp) {
      return res.status(404).json({ error: 'Employee not found for this mobile number.' });
    }
    if (!emp.active) {
      return res.status(403).json({ error: 'Employee account is inactive.' });
    }

    const settings = await getSettings();
    if (settings.require_pin && emp.pin && emp.pin !== pin) {
      return res.status(401).json({ error: 'Invalid Employee PIN.' });
    }

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
      return res.status(400).json({ error: 'Valid GPS location is required to mark attendance.' });
    }

    const distance = haversineMeters(lat, lng, settings.office_lat, settings.office_lng);
    if (distance > settings.allowed_radius_meters) {
      return res.status(403).json({
        error: `You are ${distance}m away from ${settings.office_name}. Maximum allowed distance is ${settings.allowed_radius_meters}m.`,
        distance_meters: distance,
        allowed_radius_meters: settings.allowed_radius_meters,
      });
    }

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

    const result = await withEmployeeLock(emp.id, async () => {
      const now = new Date().toISOString();
      const today = getTodayDateString();

      // Strict alternating IN -> OUT -> IN -> OUT (supports multiple breaks/sessions per day, blocks double IN or double OUT)
      const todayExisting = await queryAll(
        'SELECT type, created_at FROM attendance WHERE employee_id = ? AND date = ? ORDER BY created_at DESC LIMIT 1',
        [emp.id, today]
      );
      const lastScan = todayExisting[0] || null;
      const fmtTodayTime = (iso) =>
        new Date(iso).toLocaleTimeString('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        });

      if (type === 'IN' && lastScan && lastScan.type === 'IN') {
        return {
          status: 409,
          body: {
            error: `You are already checked in (since ${fmtTodayTime(lastScan.created_at)}). Please mark Check-Out first.`,
          },
        };
      }
      if (type === 'OUT' && (!lastScan || lastScan.type === 'OUT')) {
        return {
          status: 400,
          body: {
            error: lastScan
              ? `You already checked out at ${fmtTodayTime(lastScan.created_at)}. Mark Check-In when you return.`
              : 'Please mark Check-In first before marking Check-Out.',
          },
        };
      }

      // Write photo to disk ONLY after all validation passes; clean up if DB insert fails
      const filename = `att_${emp.id}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
      const diskPath = path.join(UPLOADS_DIR, filename);
      let wroteToDisk = false;
      if (!isPostgres) {
        fs.writeFileSync(diskPath, buffer);
        wroteToDisk = true;
      }

      let newId;
      try {
        newId = await insertAndGetId(
          `INSERT INTO attendance
           (employee_id, employee_name, mobile, type, photo_filename, photo_data, latitude, longitude, accuracy, distance_meters, status, note, date, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PRESENT', ?, ?, ?)`,
          [
            emp.id,
            emp.name,
            emp.mobile,
            type,
            filename,
            photoData,
            lat,
            lng,
            Number.isFinite(accuracy) ? Math.round(accuracy) : 0,
            distance,
            note,
            today,
            now,
          ]
        );
      } catch (dbErr) {
        if (wroteToDisk) {
          try {
            fs.unlinkSync(diskPath);
          } catch (_) {}
        }
        throw dbErr;
      }

      return {
        status: 201,
        body: {
          message: `${type === 'IN' ? 'Check-In' : 'Check-Out'} marked successfully for ${emp.name}!`,
          record: {
            id: newId,
            employee_name: emp.name,
            mobile: emp.mobile,
            type,
            distance_meters: distance,
            date: today,
            created_at: now,
          },
        },
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    console.error('Error marking attendance:', err);
    res.status(500).json({ error: 'Server error while saving attendance.' });
  }
});

// ================= ADMIN AUTH =================

// Simple in-memory rate limiter for admin login (max 10 failed attempts per IP per 15 min)
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_RATE_MAX = 10;
const adminLoginAttempts = new Map();

app.post('/api/admin/login', async (req, res) => {
  try {
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    const nowMs = Date.now();
    const entry = adminLoginAttempts.get(ip);
    if (entry && nowMs - entry.firstAt < LOGIN_RATE_WINDOW_MS && entry.count >= LOGIN_RATE_MAX) {
      const waitMin = Math.ceil((LOGIN_RATE_WINDOW_MS - (nowMs - entry.firstAt)) / 60000);
      return res.status(429).json({ error: `Too many failed login attempts. Try again in ${waitMin} min.` });
    }

    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required.' });
    }

    const admin = await queryOne('SELECT * FROM admins WHERE username = ?', [username]);
    if (!admin || !verifyPassword(password, admin.password_hash)) {
      if (!entry || nowMs - entry.firstAt >= LOGIN_RATE_WINDOW_MS) {
        adminLoginAttempts.set(ip, { count: 1, firstAt: nowMs });
      } else {
        entry.count += 1;
      }
      return res.status(401).json({ error: 'Invalid username or password.' });
    }
    adminLoginAttempts.delete(ip);

    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    await execute('INSERT INTO sessions (token, admin_id, expires_at, created_at) VALUES (?, ?, ?, ?)', [
      token,
      admin.id,
      expiresAt.toISOString(),
      now.toISOString(),
    ]);

    res.json({
      token,
      admin: { id: admin.id, username: admin.username },
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Server error during login.' });
  }
});

app.post('/api/admin/logout', requireAdmin, async (req, res) => {
  await execute('DELETE FROM sessions WHERE token = ?', [req.admin.token]);
  res.json({ message: 'Logged out.' });
});

app.get('/api/admin/me', requireAdmin, (req, res) => {
  res.json({ admin: { id: req.admin.id, username: req.admin.username } });
});

// Protected photo serving (serves from DB photo_data first, disk fallback for older local records)
app.get('/api/admin/photos/:filename', async (req, res) => {
  try {
    const token = req.query.token || getBearerToken(req);
    if (!token) return res.status(401).send('Unauthorized');
    const session = await queryOne('SELECT expires_at FROM sessions WHERE token = ?', [String(token)]);
    if (!session || new Date(session.expires_at).getTime() < Date.now()) {
      return res.status(401).send('Session expired');
    }

    const safeName = path.basename(req.params.filename);
    const row = await queryOne('SELECT photo_data FROM attendance WHERE photo_filename = ?', [safeName]);
    if (row && row.photo_data) {
      const m = row.photo_data.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (m) {
        const buf = Buffer.from(m[2], 'base64');
        res.setHeader('Content-Type', m[1]);
        res.setHeader('Cache-Control', 'private, max-age=86400');
        return res.send(buf);
      }
    }

    const fullPath = path.join(UPLOADS_DIR, safeName);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).send('Photo not found');
    }
    res.sendFile(fullPath);
  } catch (err) {
    console.error('Photo serve error:', err);
    res.status(500).send('Failed to load photo');
  }
});

// ================= ADMIN DASHBOARD & RECORDS =================

app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  try {
    const today = getTodayDateString();
    const settings = await getSettings();

    const totalEmployees = Number((await queryOne('SELECT COUNT(*) AS count FROM employees WHERE active = 1')).count);
    const presentToday = Number(
      (await queryOne("SELECT COUNT(DISTINCT employee_id) AS count FROM attendance WHERE date = ? AND type = 'IN'", [today])).count
    );
    const totalRecords = Number((await queryOne('SELECT COUNT(*) AS count FROM attendance')).count);
    const todayTotalScans = Number((await queryOne('SELECT COUNT(*) AS count FROM attendance WHERE date = ?', [today])).count);

    const cutoffDate = new Date(Date.now() - settings.retention_days * 24 * 60 * 60 * 1000).toISOString();
    const expirableCount = Number(
      (await queryOne('SELECT COUNT(*) AS count FROM attendance WHERE created_at < ?', [cutoffDate])).count
    );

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
  } catch (err) {
    console.error('Stats error:', err);
    res.status(500).json({ error: 'Failed to load stats.' });
  }
});

app.get('/api/admin/attendance', requireAdmin, async (req, res) => {
  try {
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
      clauses.push('(LOWER(employee_name) LIKE LOWER(?) OR mobile LIKE ?)');
      const like = `%${String(search).trim()}%`;
      params.push(like, like);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await queryAll(
      `SELECT id, employee_id, employee_name, mobile, type, photo_filename, latitude, longitude, accuracy, distance_meters, status, note, date, created_at
       FROM attendance ${where} ORDER BY created_at DESC LIMIT 500`,
      params
    );

    res.json({ records: rows });
  } catch (err) {
    console.error('Attendance list error:', err);
    res.status(500).json({ error: 'Failed to load attendance records.' });
  }
});

app.delete('/api/admin/attendance/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const row = await queryOne('SELECT photo_filename FROM attendance WHERE id = ?', [id]);
    if (!row) {
      return res.status(404).json({ error: 'Record not found.' });
    }
    await execute('DELETE FROM attendance WHERE id = ?', [id]);

    if (!isPostgres && row.photo_filename) {
      const filePath = path.join(UPLOADS_DIR, path.basename(row.photo_filename));
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch (_) {}
      }
    }
    res.json({ message: 'Attendance record deleted.' });
  } catch (err) {
    console.error('Delete attendance error:', err);
    res.status(500).json({ error: 'Failed to delete record.' });
  }
});

app.get('/api/admin/attendance/export', requireAdmin, async (req, res) => {
  try {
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
    const rows = await queryAll(
      `SELECT id, employee_name, mobile, type, date, created_at, distance_meters, latitude, longitude, note
       FROM attendance ${where} ORDER BY created_at DESC`,
      params
    );

    const escapeCsv = (val) => {
      let s = String(val ?? '');
      // Prevent Excel/CSV formula injection (=, +, -, @, tab, CR)
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return `"${s.replace(/"/g, '""')}"`;
    };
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
          escapeCsv(fmtTimeIST(r.created_at)),
          r.distance_meters,
          r.latitude,
          r.longitude,
          escapeCsv(r.note),
        ].join(',')
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="attendance_${getTodayDateString()}.csv"`);
    res.send('\uFEFF' + lines.join('\r\n'));
  } catch (err) {
    console.error('Export CSV error:', err);
    res.status(500).json({ error: 'Failed to export CSV.' });
  }
});

// Monthly per-employee daily attendance report
app.get('/api/admin/report', requireAdmin, async (req, res) => {
  try {
    const employeeId = parseInt(req.query.employee_id, 10);
    const now = new Date();
    const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : defaultMonth;

    const [yearNum, monthNum] = month.split('-').map(Number);
    const daysInMonth = new Date(yearNum, monthNum, 0).getDate();
    const fromDate = `${month}-01`;
    const toDate = `${month}-${String(daysInMonth).padStart(2, '0')}`;
    const queryFrom = addDaysIso(fromDate, -1);
    const queryTo = addDaysIso(toDate, 1);
    const todayStr = getTodayDateString();

    if (!employeeId) {
      return res.status(400).json({ error: 'Please select an employee.' });
    }

    const emp = await queryOne(
      'SELECT id, employee_code, name, mobile, department, shift_hours, week_off_day FROM employees WHERE id = ?',
      [employeeId]
    );
    if (!emp) {
      return res.status(404).json({ error: 'Employee not found.' });
    }

    const shiftHours = Math.max(1, Number(emp.shift_hours) || 8);
    const weekOffDay = emp.week_off_day === null || emp.week_off_day === undefined ? -1 : parseInt(emp.week_off_day, 10);

    const records = await queryAll(
      'SELECT id, type, date, created_at, distance_meters, note FROM attendance WHERE employee_id = ? AND date >= ? AND date <= ? ORDER BY date ASC, created_at ASC, id ASC',
      [employeeId, queryFrom, queryTo]
    );
    const extraLeaves = await queryAll(
      'SELECT date FROM paid_leaves WHERE employee_id = ? AND date >= ? AND date <= ?',
      [employeeId, fromDate, toDate]
    );
    const extraLeaveSet = new Set(extraLeaves.map((l) => l.date));

    const byDate = {};
    for (const r of records) {
      if (!byDate[r.date]) byDate[r.date] = [];
      byDate[r.date].push(r);
    }

    const days = [];
    let presentDays = 0;
    let absentDays = 0;
    let paidLeaveDays = 0;
    let totalMinutes = 0;

    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${month}-${String(day).padStart(2, '0')}`;
      const dt = new Date(yearNum, monthNum - 1, day);
      const dayOfWeek = dt.getDay();
      const dayName = dt.toLocaleDateString('en-IN', { weekday: 'short' });
      const scans = byDate[dateStr];
      const hasWorked = Boolean(scans && scans.length > 0);
      const isFuture = dateStr > todayStr;
      const isPaidHoliday = dayOfWeek === weekOffDay || extraLeaveSet.has(dateStr);

      let status = 'FUTURE';
      let holidayStatus = null;
      let durationMinutes = null;
      let firstIn = null;
      let lastOut = null;
      let sessionCount = 0;
      let sessionsList = [];
      let hasMissedOut = false;

      if (hasWorked) {
        status = 'PRESENT';
        presentDays++;
        const paired = pairSessions(scans, dateStr, todayStr, shiftHours);
        firstIn = paired.first_in;
        lastOut = paired.last_out;
        durationMinutes = paired.total_minutes;
        sessionCount = paired.session_count;
        sessionsList = paired.sessions;
        hasMissedOut = paired.has_missed_out;
        if (durationMinutes !== null) totalMinutes += durationMinutes;
      }

      if (isPaidHoliday) {
        if (isFuture) {
          paidLeaveDays++;
          holidayStatus = 'PAID_LEAVE_UPCOMING';
          if (!hasWorked) status = 'PAID_LEAVE_UPCOMING';
        } else {
          const prevDate = addDaysIso(dateStr, -1);
          const nextDate = addDaysIso(dateStr, 1);
          const prevAbsent = prevDate <= todayStr && !(byDate[prevDate] && byDate[prevDate].length > 0);
          const nextAbsent = nextDate <= todayStr && !(byDate[nextDate] && byDate[nextDate].length > 0);
          const isSandwiched = prevAbsent || nextAbsent;
          paidLeaveDays++;

          if (isSandwiched) {
            if (hasWorked) {
              holidayStatus = 'SANDWICH_WORKED';
            } else {
              holidayStatus = 'SANDWICH';
              status = 'SANDWICH';
              durationMinutes = 0;
            }
          } else {
            totalMinutes += shiftHours * 60;
            if (hasWorked) {
              holidayStatus = 'HOLIDAY_WORKED';
            } else {
              holidayStatus = 'PAID_LEAVE';
              status = 'PAID_LEAVE';
              durationMinutes = shiftHours * 60;
            }
          }
        }
      } else if (!hasWorked && !isFuture) {
        status = 'ABSENT';
        absentDays++;
      }

      days.push({
        date: dateStr,
        day_name: dayName,
        status,
        holiday_status: holidayStatus,
        shift_hours: shiftHours,
        check_in: firstIn,
        check_out: lastOut,
        duration_minutes: durationMinutes,
        has_missed_out: hasMissedOut,
        session_count: sessionCount,
        sessions: sessionsList,
        scan_count: scans ? scans.length : 0,
      });
    }

    res.json({
      employee: emp,
      month,
      summary: {
        present_days: presentDays,
        absent_days: absentDays,
        paid_leave_days: paidLeaveDays,
        total_minutes: totalMinutes,
      },
      days,
    });
  } catch (err) {
    console.error('Report error:', err);
    res.status(500).json({ error: 'Failed to generate report.' });
  }
});

function sortByEmployeeCode(list) {
  return [...list].sort((a, b) =>
    String(a.employee_code || '').localeCompare(String(b.employee_code || ''), undefined, {
      numeric: true,
      sensitivity: 'base',
    })
  );
}

// Daily summary across ALL employees for a single selected date
app.get('/api/admin/daily-report', requireAdmin, async (req, res) => {
  try {
    const todayStr = getTodayDateString();
    const rawDate = String(req.query.date || '').trim();
    const dateStr = rawDate ? rawDate : todayStr;
    if (!isValidIsoDate(dateStr)) {
      return res.status(400).json({ error: 'Valid date (YYYY-MM-DD) is required.' });
    }

    const prevDate = addDaysIso(dateStr, -1);
    const nextDate = addDaysIso(dateStr, 1);
    const isFuture = dateStr > todayStr;

    const employees = sortByEmployeeCode(
      await queryAll(
        'SELECT id, employee_code, name, mobile, department, shift_hours, week_off_day FROM employees WHERE active = 1'
      )
    );
    const allScans = await queryAll(
      'SELECT employee_id, type, date, created_at FROM attendance WHERE date >= ? AND date <= ? ORDER BY date ASC, created_at ASC, id ASC',
      [prevDate, nextDate]
    );
    const paidLeaves = await queryAll('SELECT employee_id FROM paid_leaves WHERE date = ?', [dateStr]);
    const extraLeaveSet = new Set(paidLeaves.map((l) => l.employee_id));

    const attMap = {};
    for (const r of allScans) {
      if (!attMap[r.employee_id]) attMap[r.employee_id] = {};
      if (!attMap[r.employee_id][r.date]) attMap[r.employee_id][r.date] = [];
      attMap[r.employee_id][r.date].push(r);
    }

    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    const dayOfWeek = dt.getDay();

    let presentCount = 0;
    let absentCount = 0;
    let paidLeaveCount = 0;
    let missedOutCount = 0;
    let activeCount = 0;

    const rows = employees.map((emp) => {
      const shiftHours = Math.max(1, Number(emp.shift_hours) || 8);
      const weekOffDay = emp.week_off_day === null || emp.week_off_day === undefined ? -1 : parseInt(emp.week_off_day, 10);
      const empAtt = attMap[emp.id] || {};
      const scans = empAtt[dateStr] || [];
      const hasWorked = scans.length > 0;
      const isPaidHoliday = dayOfWeek === weekOffDay || extraLeaveSet.has(emp.id);

      let status = isFuture ? 'FUTURE' : 'ABSENT';
      let holidayStatus = null;
      let durationMinutes = null;
      let firstIn = null;
      let lastOut = null;
      let sessionsList = [];
      let hasMissedOut = false;
      let hasOpen = false;

      if (hasWorked) {
        status = 'PRESENT';
        presentCount++;
        const paired = pairSessions(scans, dateStr, todayStr, shiftHours);
        firstIn = paired.first_in;
        lastOut = paired.last_out;
        durationMinutes = paired.total_minutes;
        sessionsList = paired.sessions;
        hasMissedOut = paired.has_missed_out;
        hasOpen = sessionsList.some((s) => !s.check_out);
        if (hasMissedOut) missedOutCount++;
        else if (hasOpen) activeCount++;
      }

      if (isPaidHoliday) {
        if (isFuture) {
          holidayStatus = 'PAID_LEAVE_UPCOMING';
          if (!hasWorked) status = 'PAID_LEAVE_UPCOMING';
        } else {
          const prevAbsent = prevDate <= todayStr && !(empAtt[prevDate] && empAtt[prevDate].length > 0);
          const nextAbsent = nextDate <= todayStr && !(empAtt[nextDate] && empAtt[nextDate].length > 0);
          const isSandwiched = prevAbsent || nextAbsent;
          if (isSandwiched) {
            if (hasWorked) {
              holidayStatus = 'SANDWICH_WORKED';
            } else {
              holidayStatus = 'SANDWICH';
              status = 'SANDWICH';
              durationMinutes = 0;
            }
          } else {
            paidLeaveCount++;
            if (hasWorked) {
              holidayStatus = 'HOLIDAY_WORKED';
            } else {
              holidayStatus = 'PAID_LEAVE';
              status = 'PAID_LEAVE';
              durationMinutes = shiftHours * 60;
            }
          }
        }
      } else if (!hasWorked && !isFuture) {
        absentCount++;
      }

      return {
        employee_id: emp.id,
        employee_code: emp.employee_code,
        name: emp.name,
        mobile: emp.mobile,
        department: emp.department,
        status,
        holiday_status: holidayStatus,
        shift_hours: shiftHours,
        check_in: firstIn,
        check_out: lastOut,
        duration_minutes: durationMinutes,
        has_missed_out: hasMissedOut,
        has_open: hasOpen,
        sessions: sessionsList,
        scan_count: scans.length,
      };
    });

    res.json({
      date: dateStr,
      summary: {
        total: employees.length,
        present: presentCount,
        absent: absentCount,
        paid_leave: paidLeaveCount,
        missed_out: missedOutCount,
        active: activeCount,
      },
      rows,
    });
  } catch (err) {
    console.error('Daily report error:', err);
    res.status(500).json({ error: 'Failed to load daily report.' });
  }
});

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
  return h > 0 ? `${h} hr ${m} min` : `${m} min`;
}

function fmtTimeIST(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

// Export Excel (.xlsx) for ALL employees over custom date range
app.get('/api/admin/report/export-xlsx', async (req, res) => {
  try {
    const token = req.query.token || getBearerToken(req);
    if (!token) return res.status(401).json({ error: 'Authentication required.' });
    const session = await queryOne('SELECT expires_at FROM sessions WHERE token = ?', [String(token)]);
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
      ? await queryAll('SELECT id, employee_code, name, mobile, department, shift_hours FROM employees WHERE id = ?', [employeeId])
      : sortByEmployeeCode(
          await queryAll('SELECT id, employee_code, name, mobile, department, shift_hours FROM employees')
        );

    const allRecords = await queryAll(
      'SELECT employee_id, type, date, created_at FROM attendance WHERE date >= ? AND date <= ? ORDER BY date ASC, created_at ASC, id ASC',
      [from, to]
    );

    const map = {};
    for (const r of allRecords) {
      if (!map[r.employee_id]) map[r.employee_id] = {};
      if (!map[r.employee_id][r.date]) map[r.employee_id][r.date] = [];
      map[r.employee_id][r.date].push(r);
    }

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
        const scans = empMap[d];
        const isFuture = d > defaultTo;
        if (scans && scans.length > 0) {
          presentDays++;
          const paired = pairSessions(scans, d, defaultTo, emp.shift_hours);
          const hasMissed = paired.has_missed_out;
          const durMin = paired.total_minutes;
          if (durMin !== null) totalMinutes += durMin;
          if (hasMissed) {
            row[d] = `${fmtMinutesSimple(durMin)} (Missed)`;
          } else {
            row[d] = durMin !== null ? fmtMinutesSimple(durMin) : 'P';
          }
          detailRows.push({
            Date: d,
            Code: emp.employee_code,
            Name: emp.name,
            Mobile: emp.mobile,
            Status: hasMissed ? 'MISSED OUT' : 'PRESENT',
            Sessions: paired.session_count,
            'First Check-In': fmtTimeIST(paired.first_in),
            'Last Check-Out': fmtTimeIST(paired.last_out),
            'Working Time': hasMissed ? `${fmtMinutesSimple(durMin)} (Missed Out)` : fmtMinutesSimple(durMin),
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
            Sessions: 0,
            'First Check-In': '',
            'Last Check-Out': '',
            'Working Time': '',
            Minutes: 0,
          });
        } else {
          row[d] = '';
        }
      }

      row['Present Days'] = presentDays;
      row['Absent Days'] = absentDays;
      row['Total Hours'] = fmtMinutesSimple(totalMinutes) || '0 min';
      row['Total Minutes'] = totalMinutes;
      summaryRows.push(row);
    }

    const wb = XLSX.utils.book_new();
    const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
    const wsDetails = XLSX.utils.json_to_sheet(detailRows);
    wsDetails['!cols'] = [
      { wch: 13 }, // Date
      { wch: 10 }, // Code
      { wch: 24 }, // Name
      { wch: 14 }, // Mobile
      { wch: 13 }, // Status
      { wch: 10 }, // Sessions
      { wch: 14 }, // First Check-In
      { wch: 14 }, // Last Check-Out
      { wch: 18 }, // Working Time
      { wch: 10 }, // Minutes
    ];
    XLSX.utils.book_append_sheet(wb, wsSummary, 'Monthly Summary');
    XLSX.utils.book_append_sheet(wb, wsDetails, 'Daily Details');

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const label = employeeId && employees[0] ? employees[0].employee_code : 'all_employees';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="attendance_${label}_${from}_to_${to}.xlsx"`);
    res.send(buf);
  } catch (err) {
    console.error('Excel export error:', err);
    res.status(500).json({ error: 'Failed to export Excel report.' });
  }
});

function isValidIsoDate(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ''))) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Admin manual Check-Out for a forgotten session (requires admin password)
app.post('/api/admin/attendance/manual-checkout', requireAdmin, async (req, res) => {
  try {
    const employeeId = parseInt(req.body.employee_id, 10);
    const date = String(req.body.date || '').trim();
    const time = String(req.body.time || '').trim(); // HH:MM (IST)
    const note = String(req.body.note || '').trim().slice(0, 180) || 'Manual Check-Out by Admin';
    const adminPassword = String(req.body.admin_password || '');

    if (!adminPassword) {
      return res.status(401).json({ error: 'Admin password is required.' });
    }
    const admin = await queryOne('SELECT password_hash FROM admins WHERE id = ?', [req.admin.id]);
    if (!admin || !verifyPassword(adminPassword, admin.password_hash)) {
      return res.status(401).json({ error: 'Wrong admin password.' });
    }
    if (!employeeId || !isValidIsoDate(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      return res.status(400).json({ error: 'Valid employee, real calendar date, and 24h time (HH:MM) are required.' });
    }
    if (date > getTodayDateString()) {
      return res.status(400).json({ error: 'Manual Check-Out cannot be set for a future date.' });
    }

    const emp = await queryOne('SELECT * FROM employees WHERE id = ?', [employeeId]);
    if (!emp) {
      return res.status(404).json({ error: 'Employee not found.' });
    }

    const dayScans = await queryAll(
      'SELECT id, type, created_at FROM attendance WHERE employee_id = ? AND date = ? ORDER BY created_at ASC, id ASC',
      [employeeId, date]
    );
    if (dayScans.length === 0) {
      return res.status(400).json({ error: 'No attendance record found on this date.' });
    }
    const lastScan = dayScans[dayScans.length - 1];

    // Parse HH:MM in IST (+05:30)
    const outDate = new Date(`${date}T${time}:00+05:30`);
    if (Number.isNaN(outDate.getTime())) {
      return res.status(400).json({ error: 'Invalid Check-Out time.' });
    }
    if (date === getTodayDateString() && outDate.getTime() > Date.now() + 60000) {
      return res.status(400).json({ error: 'Check-Out time cannot be in the future for today.' });
    }

    const outIso = outDate.toISOString();

    if (lastScan.type === 'OUT') {
      // Edit existing last Check-Out (validate it stays after the previous IN scan)
      const prevIn = [...dayScans].reverse().find((s) => s.type === 'IN');
      if (prevIn && outDate.getTime() <= new Date(prevIn.created_at).getTime()) {
        return res.status(400).json({ error: 'Check-Out time must be after the Check-In time.' });
      }
      await execute(
        'UPDATE attendance SET created_at = ?, note = ? WHERE id = ?',
        [outIso, note, lastScan.id]
      );
      return res.json({
        message: `Check-Out time updated for ${emp.name} on ${date} to ${time}.`,
        id: lastScan.id,
      });
    }

    // Add missing Check-Out after open IN scan
    if (outDate.getTime() <= new Date(lastScan.created_at).getTime()) {
      return res.status(400).json({ error: 'Check-Out time must be after the Check-In time.' });
    }

    const settings = await getSettings();
    const newId = await insertAndGetId(
      `INSERT INTO attendance
       (employee_id, employee_name, mobile, type, photo_filename, photo_data, latitude, longitude, accuracy, distance_meters, status, note, date, created_at)
       VALUES (?, ?, ?, 'OUT', 'manual_admin_out', '', ?, ?, 0, 0, 'PRESENT', ?, ?, ?)`,
      [emp.id, emp.name, emp.mobile, settings.office_lat, settings.office_lng, note, date, outIso]
    );

    res.status(201).json({
      message: `Manual Check-Out saved for ${emp.name} on ${date} at ${time}.`,
      id: newId,
    });
  } catch (err) {
    console.error('Manual checkout error:', err);
    res.status(500).json({ error: 'Failed to save manual Check-Out.' });
  }
});

// Admin manual full-day attendance or edit Check-In & Check-Out (supports single or multiple sessions; requires admin password)
app.post('/api/admin/attendance/manual-mark', requireAdmin, async (req, res) => {
  try {
    const employeeId = parseInt(req.body.employee_id, 10);
    const date = String(req.body.date || '').trim();
    const mode = req.body.mode === 'edit' ? 'edit' : 'add';
    const note = String(req.body.note || '').trim().slice(0, 180) || (mode === 'edit' ? 'Edited by Admin' : 'Manual Attendance by Admin');
    const adminPassword = String(req.body.admin_password || '');

    const rawSessions = Array.isArray(req.body.sessions) && req.body.sessions.length > 0
      ? req.body.sessions
      : [{ in_time: req.body.in_time, out_time: req.body.out_time }];

    if (!adminPassword) {
      return res.status(401).json({ error: 'Admin password is required.' });
    }
    const admin = await queryOne('SELECT password_hash FROM admins WHERE id = ?', [req.admin.id]);
    if (!admin || !verifyPassword(adminPassword, admin.password_hash)) {
      return res.status(401).json({ error: 'Wrong admin password.' });
    }
    if (!employeeId || !isValidIsoDate(date)) {
      return res.status(400).json({ error: 'Valid employee and date are required.' });
    }
    if (date > getTodayDateString()) {
      return res.status(400).json({ error: 'Manual attendance cannot be marked for a future date.' });
    }

    const parsedSessions = [];
    for (let i = 0; i < rawSessions.length; i++) {
      const inTime = String(rawSessions[i]?.in_time || '').trim();
      const outTime = String(rawSessions[i]?.out_time || '').trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(inTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(outTime)) {
        return res.status(400).json({ error: `Valid Check-In and Check-Out time required for Session ${i + 1}.` });
      }
      const inDate = new Date(`${date}T${inTime}:00+05:30`);
      const outDate = new Date(`${date}T${outTime}:00+05:30`);
      if (Number.isNaN(inDate.getTime()) || Number.isNaN(outDate.getTime()) || outDate.getTime() <= inDate.getTime()) {
        return res.status(400).json({ error: `Session ${i + 1}: Check-Out time must be after Check-In time.` });
      }
      if (date === getTodayDateString() && outDate.getTime() > Date.now() + 60000) {
        return res.status(400).json({ error: `Session ${i + 1}: Check-Out time cannot be in the future for today.` });
      }
      parsedSessions.push({ inIso: inDate.toISOString(), outIso: outDate.toISOString() });
    }

    const emp = await queryOne('SELECT * FROM employees WHERE id = ?', [employeeId]);
    if (!emp) {
      return res.status(404).json({ error: 'Employee not found.' });
    }

    const dayScans = await queryAll(
      'SELECT id, type, created_at FROM attendance WHERE employee_id = ? AND date = ? ORDER BY created_at ASC, id ASC',
      [employeeId, date]
    );
    const settings = await getSettings();

    if (mode === 'edit' && dayScans.length > 0) {
      const inScans = dayScans.filter((s) => s.type === 'IN');
      const outScans = dayScans.filter((s) => s.type === 'OUT');
      for (let i = 0; i < parsedSessions.length; i++) {
        const sess = parsedSessions[i];
        if (inScans[i]) {
          await execute('UPDATE attendance SET created_at = ?, note = ? WHERE id = ?', [sess.inIso, note, inScans[i].id]);
        } else {
          await insertAndGetId(
            `INSERT INTO attendance
             (employee_id, employee_name, mobile, type, photo_filename, photo_data, latitude, longitude, accuracy, distance_meters, status, note, date, created_at)
             VALUES (?, ?, ?, 'IN', 'manual_admin_in', '', ?, ?, 0, 0, 'PRESENT', ?, ?, ?)`,
            [emp.id, emp.name, emp.mobile, settings.office_lat, settings.office_lng, note, date, sess.inIso]
          );
        }
        if (outScans[i]) {
          await execute('UPDATE attendance SET created_at = ?, note = ? WHERE id = ?', [sess.outIso, note, outScans[i].id]);
        } else {
          await insertAndGetId(
            `INSERT INTO attendance
             (employee_id, employee_name, mobile, type, photo_filename, photo_data, latitude, longitude, accuracy, distance_meters, status, note, date, created_at)
             VALUES (?, ?, ?, 'OUT', 'manual_admin_out', '', ?, ?, 0, 0, 'PRESENT', ?, ?, ?)`,
            [emp.id, emp.name, emp.mobile, settings.office_lat, settings.office_lng, note, date, sess.outIso]
          );
        }
      }
      return res.json({
        message: `Updated ${parsedSessions.length > 1 ? `${parsedSessions.length} sessions` : 'Check-In & Check-Out'} for ${emp.name} on ${date}.`,
      });
    }

    if (dayScans.length > 0) {
      return res.status(400).json({ error: 'Attendance already exists for this date. Use Edit instead.' });
    }

    for (const sess of parsedSessions) {
      await insertAndGetId(
        `INSERT INTO attendance
         (employee_id, employee_name, mobile, type, photo_filename, photo_data, latitude, longitude, accuracy, distance_meters, status, note, date, created_at)
         VALUES (?, ?, ?, 'IN', 'manual_admin_in', '', ?, ?, 0, 0, 'PRESENT', ?, ?, ?)`,
        [emp.id, emp.name, emp.mobile, settings.office_lat, settings.office_lng, note, date, sess.inIso]
      );
      await insertAndGetId(
        `INSERT INTO attendance
         (employee_id, employee_name, mobile, type, photo_filename, photo_data, latitude, longitude, accuracy, distance_meters, status, note, date, created_at)
         VALUES (?, ?, ?, 'OUT', 'manual_admin_out', '', ?, ?, 0, 0, 'PRESENT', ?, ?, ?)`,
        [emp.id, emp.name, emp.mobile, settings.office_lat, settings.office_lng, note, date, sess.outIso]
      );
    }

    res.status(201).json({
      message: `Manual attendance saved for ${emp.name} on ${date}.`,
    });
  } catch (err) {
    console.error('Manual mark error:', err);
    res.status(500).json({ error: 'Failed to save manual attendance.' });
  }
});

// ================= EMPLOYEE ADVANCES / DUES (SELF-SERVICE) =================

app.get('/api/employees/advances/:mobile', async (req, res) => {
  try {
    const mobile = normalizeMobile(req.params.mobile);
    if (mobile.length < 10) {
      return res.status(400).json({ error: 'Valid 10-digit mobile number is required.' });
    }
    const emp = await queryOne(
      'SELECT id, employee_code, name, mobile, department, pin, active, shift_hours, week_off_day FROM employees WHERE mobile = ?',
      [mobile]
    );
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    if (!emp.active) return res.status(403).json({ error: 'Employee account is inactive.' });

    const settings = await getSettings();
    const pin = String(req.headers['x-employee-pin'] || req.query.pin || '').trim();
    if (settings.require_pin && emp.pin && emp.pin !== pin) {
      return res.status(401).json({ error: 'Valid Employee PIN required to view advances.' });
    }

    const entries = await queryAll(
      'SELECT id, amount, type, note, date, created_at FROM advances WHERE employee_id = ? ORDER BY date DESC, created_at DESC',
      [emp.id]
    );

    let totalGiven = 0;
    let totalPaid = 0;
    for (const e of entries) {
      const amt = Number(e.amount) || 0;
      if (e.type === 'GIVEN') totalGiven += amt;
      else if (e.type === 'PAID') totalPaid += amt;
    }

    res.json({
      employee: { id: emp.id, employee_code: emp.employee_code, name: emp.name, mobile: emp.mobile },
      total_given: Math.round(totalGiven * 100) / 100,
      total_paid: Math.round(totalPaid * 100) / 100,
      balance_due: Math.round((totalGiven - totalPaid) * 100) / 100,
      entries,
    });
  } catch (err) {
    console.error('Employee advances error:', err);
    res.status(500).json({ error: 'Failed to load advance details.' });
  }
});

// ================= ADMIN ADVANCES / DUES =================

app.get('/api/admin/advances', requireAdmin, async (req, res) => {
  try {
    const employeeId = req.query.employee_id ? parseInt(req.query.employee_id, 10) : null;
    const employees = sortByEmployeeCode(
      await queryAll('SELECT id, employee_code, name, mobile, department, active FROM employees')
    );
    const allEntries = employeeId
      ? await queryAll(
          'SELECT id, employee_id, employee_name, mobile, amount, type, note, date, created_at FROM advances WHERE employee_id = ? ORDER BY date DESC, created_at DESC',
          [employeeId]
        )
      : await queryAll(
          'SELECT id, employee_id, employee_name, mobile, amount, type, note, date, created_at FROM advances ORDER BY date DESC, created_at DESC LIMIT 500'
        );

    // Per-employee totals from full advances table
    const totalsRows = await queryAll(
      'SELECT employee_id, type, SUM(amount) AS total FROM advances GROUP BY employee_id, type'
    );
    const totalsMap = {};
    for (const r of totalsRows) {
      if (!totalsMap[r.employee_id]) totalsMap[r.employee_id] = { given: 0, paid: 0 };
      if (r.type === 'GIVEN') totalsMap[r.employee_id].given = Number(r.total) || 0;
      if (r.type === 'PAID') totalsMap[r.employee_id].paid = Number(r.total) || 0;
    }

    let grandDue = 0;
    const summary = employees.map((e) => {
      const t = totalsMap[e.id] || { given: 0, paid: 0 };
      const due = Math.round((t.given - t.paid) * 100) / 100;
      grandDue += due;
      return {
        employee_id: e.id,
        employee_code: e.employee_code,
        name: e.name,
        mobile: e.mobile,
        department: e.department,
        active: e.active,
        total_given: Math.round(t.given * 100) / 100,
        total_paid: Math.round(t.paid * 100) / 100,
        balance_due: due,
      };
    });

    res.json({
      total_due: Math.round(grandDue * 100) / 100,
      summary,
      entries: allEntries,
    });
  } catch (err) {
    console.error('Admin advances get error:', err);
    res.status(500).json({ error: 'Failed to load advances.' });
  }
});

app.post('/api/admin/advances', requireAdmin, async (req, res) => {
  try {
    const employeeId = parseInt(req.body.employee_id, 10);
    const amount = Number(req.body.amount);
    const type = req.body.type === 'PAID' ? 'PAID' : 'GIVEN';
    const note = String(req.body.note || '').trim().slice(0, 200);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) ? String(req.body.date) : getTodayDateString();

    if (!employeeId) return res.status(400).json({ error: 'Please select an employee.' });
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Please enter a valid positive amount.' });
    }

    const emp = await queryOne('SELECT id, name, mobile FROM employees WHERE id = ?', [employeeId]);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });

    const now = new Date().toISOString();
    const roundedAmt = Math.round(amount * 100) / 100;
    const newId = await insertAndGetId(
      'INSERT INTO advances (employee_id, employee_name, mobile, amount, type, note, date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [emp.id, emp.name, emp.mobile, roundedAmt, type, note, date, now]
    );

    res.status(201).json({
      message: `${type === 'GIVEN' ? 'Advance' : 'Payment'} of ₹${roundedAmt} saved for ${emp.name}.`,
      entry: { id: newId, employee_id: emp.id, employee_name: emp.name, mobile: emp.mobile, amount: roundedAmt, type, note, date, created_at: now },
    });
  } catch (err) {
    console.error('Add advance error:', err);
    res.status(500).json({ error: 'Failed to save advance entry.' });
  }
});

app.delete('/api/admin/advances', requireAdmin, async (req, res) => {
  try {
    const adminPassword = String(req.headers['x-admin-password'] || (req.body && req.body.admin_password) || '');
    if (!adminPassword) {
      return res.status(401).json({ error: 'Admin password is required to clear all advances.' });
    }
    const admin = await queryOne('SELECT password_hash FROM admins WHERE id = ?', [req.admin.id]);
    if (!admin || !verifyPassword(adminPassword, admin.password_hash)) {
      return res.status(401).json({ error: 'Wrong admin password.' });
    }
    const info = await execute('DELETE FROM advances');
    res.json({ message: `Cleared ${info.changes || 0} advance entries.` });
  } catch (err) {
    console.error('Clear advances error:', err);
    res.status(500).json({ error: 'Failed to clear advances.' });
  }
});

app.delete('/api/admin/advances/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const adminPassword = String(req.headers['x-admin-password'] || (req.body && req.body.admin_password) || '');
    if (!adminPassword) {
      return res.status(401).json({ error: 'Admin password is required to delete an advance entry.' });
    }
    const admin = await queryOne('SELECT password_hash FROM admins WHERE id = ?', [req.admin.id]);
    if (!admin || !verifyPassword(adminPassword, admin.password_hash)) {
      return res.status(401).json({ error: 'Wrong admin password.' });
    }
    const info = await execute('DELETE FROM advances WHERE id = ?', [id]);
    if (!info.changes) return res.status(404).json({ error: 'Advance entry not found.' });
    res.json({ message: 'Advance entry deleted.' });
  } catch (err) {
    console.error('Delete advance error:', err);
    res.status(500).json({ error: 'Failed to delete advance entry.' });
  }
});

// ================= ADMIN SALARY, PAID LEAVES & SANDWICH RULE =================

function addDaysIso(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

async function computeMonthlySalaries(month) {
  const [yearNum, monthNum] = month.split('-').map(Number);
  const daysInMonth = new Date(yearNum, monthNum, 0).getDate();
  const fromDate = `${month}-01`;
  const toDate = `${month}-${String(daysInMonth).padStart(2, '0')}`;
  // Buffer 1 day before & after month for accurate sandwich leave checks
  const queryFrom = addDaysIso(fromDate, -1);
  const queryTo = addDaysIso(toDate, 1);
  const todayStr = getTodayDateString();

  const employees = sortByEmployeeCode(
    await queryAll(
      'SELECT id, employee_code, name, mobile, department, active, monthly_salary, shift_hours, week_off_day FROM employees'
    )
  );
  const allAttendance = await queryAll(
    'SELECT employee_id, type, date, created_at FROM attendance WHERE date >= ? AND date <= ? ORDER BY date ASC, created_at ASC, id ASC',
    [queryFrom, queryTo]
  );
  const allPaidLeaves = await queryAll(
    'SELECT id, employee_id, date, note FROM paid_leaves WHERE date >= ? AND date <= ? ORDER BY date ASC',
    [fromDate, toDate]
  );
  const allAdvances = await queryAll(
    'SELECT employee_id, type, SUM(amount) AS total FROM advances GROUP BY employee_id, type'
  );

  // Index attendance by employee -> date -> scans[]
  const attMap = {};
  for (const r of allAttendance) {
    if (!attMap[r.employee_id]) attMap[r.employee_id] = {};
    if (!attMap[r.employee_id][r.date]) attMap[r.employee_id][r.date] = [];
    attMap[r.employee_id][r.date].push(r);
  }

  // Index paid leaves by employee -> Set of dates + full list
  const leaveSetMap = {};
  const leaveListMap = {};
  for (const l of allPaidLeaves) {
    if (!leaveSetMap[l.employee_id]) {
      leaveSetMap[l.employee_id] = new Set();
      leaveListMap[l.employee_id] = [];
    }
    leaveSetMap[l.employee_id].add(l.date);
    leaveListMap[l.employee_id].push(l);
  }

  // Index advance balance due by employee
  const advDueMap = {};
  for (const a of allAdvances) {
    if (!advDueMap[a.employee_id]) advDueMap[a.employee_id] = 0;
    const amt = Number(a.total) || 0;
    if (a.type === 'GIVEN') advDueMap[a.employee_id] += amt;
    else if (a.type === 'PAID') advDueMap[a.employee_id] -= amt;
  }

  let totalGross = 0;
  let totalAdvanceDue = 0;
  let totalNetPayable = 0;

  const rows = employees.map((emp) => {
    const monthlySalary = Math.max(0, Number(emp.monthly_salary) || 0);
    const shiftHours = Math.max(1, Number(emp.shift_hours) || 8);
    const weekOffDay = emp.week_off_day === null || emp.week_off_day === undefined ? -1 : parseInt(emp.week_off_day, 10);

    const perDaySalary = monthlySalary / daysInMonth;
    const perHourRate = perDaySalary / shiftHours;

    const empAtt = attMap[emp.id] || {};
    const empLeaves = leaveSetMap[emp.id] || new Set();

    let workedMinutes = 0;
    let overtimeMinutes = 0;
    let presentDays = 0;
    let absentDays = 0;
    let paidLeaveDays = 0;
    let paidLeaveCreditDays = 0;
    let holidayWorkedDays = 0;
    let sandwichedDays = 0;
    let grossRaw = 0;
    const dailyBreakdown = [];
    const shiftMinutes = shiftHours * 60;

    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${month}-${String(day).padStart(2, '0')}`;
      const isFuture = dateStr > todayStr;

      const dt = new Date(yearNum, monthNum - 1, day);
      const dayOfWeek = dt.getDay();
      const dayName = dt.toLocaleDateString('en-IN', { weekday: 'short' });
      const scans = empAtt[dateStr];
      const hasWorked = !isFuture && scans && scans.length > 0;
      const isPaidHoliday = dayOfWeek === weekOffDay || empLeaves.has(dateStr);

      let dayMins = 0;
      let dayPay = 0;
      let dayStatus = 'ABSENT';
      let dayOtMins = 0;
      let hasMissedOut = false;

      if (hasWorked) {
        const paired = pairSessions(scans, dateStr, todayStr, shiftHours);
        dayMins = paired.total_minutes || 0;
        hasMissedOut = paired.has_missed_out;
        workedMinutes += dayMins;
        presentDays++;
      }

      if (isPaidHoliday) {
        if (isFuture) {
          paidLeaveDays++;
          dayStatus = 'PAID_LEAVE_UPCOMING';
        } else {
          const prevDate = addDaysIso(dateStr, -1);
          const nextDate = addDaysIso(dateStr, 1);
          const prevAbsent = prevDate <= todayStr && !(empAtt[prevDate] && empAtt[prevDate].length > 0);
          const nextAbsent = nextDate <= todayStr && !(empAtt[nextDate] && empAtt[nextDate].length > 0);
          const isSandwiched = prevAbsent || nextAbsent;

          paidLeaveDays++;
          if (isSandwiched) {
            sandwichedDays++;
            if (hasWorked) {
              dayStatus = 'SANDWICH_WORKED';
              dayPay = (dayMins / 60) * perHourRate;
              dayOtMins = dayMins - shiftMinutes;
            } else {
              dayStatus = 'SANDWICH';
            }
          } else {
            paidLeaveCreditDays++;
            dayPay = perDaySalary;
            if (hasWorked) {
              holidayWorkedDays++;
              dayStatus = 'HOLIDAY_WORKED';
              dayPay += (dayMins / 60) * perHourRate;
              dayOtMins = dayMins;
            } else {
              dayStatus = 'PAID_LEAVE';
            }
          }
        }
      } else {
        if (hasWorked) {
          dayStatus = 'PRESENT';
          dayPay = (dayMins / 60) * perHourRate;
          dayOtMins = dayMins - shiftMinutes;
        } else {
          absentDays++;
          dayStatus = isFuture ? 'ABSENT_UPCOMING' : 'ABSENT';
        }
      }

      if (dayOtMins > 0) overtimeMinutes += dayOtMins;
      grossRaw += dayPay;

      dailyBreakdown.push({
        date: dateStr,
        day_name: dayName,
        status: dayStatus,
        is_paid_holiday: isPaidHoliday,
        worked_minutes: dayMins,
        ot_minutes: dayOtMins,
        has_missed_out: hasMissedOut,
        day_pay: Math.round(dayPay * 100) / 100,
      });
    }

    const grossSalary = Math.round(grossRaw);
    const advanceDue = Math.round((advDueMap[emp.id] || 0) * 100) / 100;
    const netPayable = Math.round(grossSalary - advanceDue);

    totalGross += grossSalary;
    totalAdvanceDue += advanceDue;
    totalNetPayable += netPayable;

    return {
      employee_id: emp.id,
      employee_code: emp.employee_code,
      name: emp.name,
      mobile: emp.mobile,
      department: emp.department,
      monthly_salary: monthlySalary,
      shift_hours: shiftHours,
      week_off_day: weekOffDay,
      per_day_salary: Math.round(perDaySalary * 100) / 100,
      per_hour_rate: Math.round(perHourRate * 100) / 100,
      days_in_month: daysInMonth,
      worked_minutes: workedMinutes,
      overtime_minutes: overtimeMinutes,
      present_days: presentDays,
      absent_days: absentDays,
      paid_leave_days: paidLeaveDays,
      paid_leave_credit_days: paidLeaveCreditDays,
      paid_leave_credit_minutes: paidLeaveCreditDays * shiftMinutes,
      holiday_worked_days: holidayWorkedDays,
      sandwiched_days: sandwichedDays,
      paid_leaves_list: leaveListMap[emp.id] || [],
      daily_breakdown: dailyBreakdown,
      gross_salary: grossSalary,
      advance_due: advanceDue,
      net_payable: netPayable,
    };
  });

  return {
    month,
    days_in_month: daysInMonth,
    summary: {
      total_gross: Math.round(totalGross),
      total_advance_due: Math.round(totalAdvanceDue * 100) / 100,
      total_net_payable: Math.round(totalNetPayable),
    },
    rows,
  };
}

app.get('/api/admin/salary', requireAdmin, async (req, res) => {
  try {
    const now = new Date();
    const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : defaultMonth;
    const data = await computeMonthlySalaries(month);
    res.json(data);
  } catch (err) {
    console.error('Salary calculation error:', err);
    res.status(500).json({ error: 'Failed to calculate salaries.' });
  }
});

app.put('/api/admin/salary/config/:employeeId', requireAdmin, async (req, res) => {
  try {
    const employeeId = parseInt(req.params.employeeId, 10);
    const monthlySalary = Math.max(0, Number(req.body.monthly_salary) || 0);
    const shiftHours = Math.max(1, Math.min(24, Number(req.body.shift_hours) || 8));
    const weekOffDay = parseInt(req.body.week_off_day, 10);
    const safeWeekOff = Number.isFinite(weekOffDay) && weekOffDay >= -1 && weekOffDay <= 6 ? weekOffDay : -1;

    const info = await execute(
      'UPDATE employees SET monthly_salary = ?, shift_hours = ?, week_off_day = ? WHERE id = ?',
      [monthlySalary, shiftHours, safeWeekOff, employeeId]
    );
    if (!info.changes) return res.status(404).json({ error: 'Employee not found.' });
    res.json({ message: 'Salary & weekly off settings saved!' });
  } catch (err) {
    console.error('Salary config error:', err);
    res.status(500).json({ error: 'Failed to save salary settings.' });
  }
});

app.post('/api/admin/paid-leaves', requireAdmin, async (req, res) => {
  try {
    const employeeId = parseInt(req.body.employee_id, 10);
    const date = String(req.body.date || '').trim();
    const note = String(req.body.note || '').trim().slice(0, 120) || 'Paid Leave';
    if (!employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'Valid employee and date are required.' });
    }
    const existing = await queryOne('SELECT id FROM paid_leaves WHERE employee_id = ? AND date = ?', [employeeId, date]);
    if (existing) {
      return res.status(409).json({ error: 'Paid leave already added for this date.' });
    }
    const now = new Date().toISOString();
    const id = await insertAndGetId(
      'INSERT INTO paid_leaves (employee_id, date, note, created_at) VALUES (?, ?, ?, ?)',
      [employeeId, date, note, now]
    );
    res.status(201).json({ message: `Paid leave added for ${date}.`, id });
  } catch (err) {
    console.error('Add paid leave error:', err);
    res.status(500).json({ error: 'Failed to add paid leave.' });
  }
});

app.delete('/api/admin/paid-leaves/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await execute('DELETE FROM paid_leaves WHERE id = ?', [id]);
    res.json({ message: 'Paid leave removed.' });
  } catch (err) {
    console.error('Delete paid leave error:', err);
    res.status(500).json({ error: 'Failed to remove paid leave.' });
  }
});

app.get('/api/admin/salary/export-xlsx', async (req, res) => {
  try {
    const token = req.query.token || getBearerToken(req);
    if (!token) return res.status(401).json({ error: 'Authentication required.' });
    const session = await queryOne('SELECT expires_at FROM sessions WHERE token = ?', [String(token)]);
    if (!session || new Date(session.expires_at).getTime() < Date.now()) {
      return res.status(401).json({ error: 'Session expired.' });
    }
    const now = new Date();
    const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : defaultMonth;
    const data = await computeMonthlySalaries(month);
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    const excelRows = data.rows.map((r) => ({
      Code: r.employee_code,
      Name: r.name,
      Mobile: r.mobile,
      'Monthly Salary (₹)': r.monthly_salary,
      'Shift Hours': r.shift_hours,
      'Weekly Off': r.week_off_day >= 0 ? dayNames[r.week_off_day] : 'None',
      'Per Day (₹)': r.per_day_salary,
      'Per Hour (₹)': r.per_hour_rate,
      'Present Days': r.present_days,
      'Absent Days': r.absent_days,
      'Paid Leaves': r.paid_leave_days,
      'Holiday Worked (Double)': r.holiday_worked_days,
      'Sandwich Cancelled': r.sandwiched_days,
      'Hours Worked': fmtMinutesSimple(r.worked_minutes) || '0m',
      'Gross Salary (₹)': r.gross_salary,
      'Advance Due (₹)': r.advance_due,
      'Net Payable (₹)': r.net_payable,
    }));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(excelRows);
    XLSX.utils.book_append_sheet(wb, ws, 'Monthly Salary');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="salary_${month}.xlsx"`);
    res.send(buf);
  } catch (err) {
    console.error('Salary export error:', err);
    res.status(500).json({ error: 'Failed to export salary sheet.' });
  }
});

// ================= ADMIN EMPLOYEES CRUD =================

app.get('/api/admin/employees', requireAdmin, async (req, res) => {
  try {
    const rows = sortByEmployeeCode(
      await queryAll(
        'SELECT id, employee_code, name, mobile, department, pin, active, created_at FROM employees'
      )
    );
    res.json({ employees: rows });
  } catch (err) {
    console.error('List employees error:', err);
    res.status(500).json({ error: 'Failed to load employees.' });
  }
});

app.post('/api/admin/employees', requireAdmin, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const mobile = normalizeMobile(req.body.mobile);
    const department = String(req.body.department || 'General').trim() || 'General';
    const pin = String(req.body.pin || '').trim();

    if (!name) return res.status(400).json({ error: 'Employee name is required.' });
    if (mobile.length !== 10) return res.status(400).json({ error: 'Mobile number must be 10 digits.' });

    const existing = await queryOne('SELECT id FROM employees WHERE mobile = ?', [mobile]);
    if (existing) {
      return res.status(409).json({ error: 'An employee with this mobile number already exists.' });
    }

    const maxRow = await queryOne('SELECT COALESCE(MAX(id), 0) AS m FROM employees');
    const code = `EMP${String(Number(maxRow.m) + 1).padStart(3, '0')}`;
    const now = new Date().toISOString();

    const newId = await insertAndGetId(
      'INSERT INTO employees (employee_code, name, mobile, department, pin, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
      [code, name, mobile, department, pin, now]
    );

    res.status(201).json({
      message: 'Employee added successfully.',
      employee: { id: newId, employee_code: code, name, mobile, department, pin, active: 1, created_at: now },
    });
  } catch (err) {
    console.error('Add employee error:', err);
    res.status(500).json({ error: 'Failed to add employee.' });
  }
});

app.put('/api/admin/employees/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await queryOne('SELECT * FROM employees WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Employee not found.' });

    const name = req.body.name !== undefined ? String(req.body.name).trim() : existing.name;
    const mobile = req.body.mobile !== undefined ? normalizeMobile(req.body.mobile) : existing.mobile;
    const department = req.body.department !== undefined ? String(req.body.department).trim() : existing.department;
    const pin = req.body.pin !== undefined ? String(req.body.pin).trim() : existing.pin;
    const active = req.body.active !== undefined ? (req.body.active ? 1 : 0) : existing.active;

    if (!name) return res.status(400).json({ error: 'Name is required.' });
    if (mobile.length !== 10) return res.status(400).json({ error: 'Mobile must be 10 digits.' });

    const dup = await queryOne('SELECT id FROM employees WHERE mobile = ? AND id != ?', [mobile, id]);
    if (dup) return res.status(409).json({ error: 'Another employee already uses this mobile number.' });

    await execute(
      'UPDATE employees SET name = ?, mobile = ?, department = ?, pin = ?, active = ? WHERE id = ?',
      [name, mobile, department, pin, active, id]
    );

    res.json({ message: 'Employee updated.' });
  } catch (err) {
    console.error('Update employee error:', err);
    res.status(500).json({ error: 'Failed to update employee.' });
  }
});

app.delete('/api/admin/employees/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const adminPassword = String(req.headers['x-admin-password'] || (req.body && req.body.admin_password) || '');
    if (!adminPassword) {
      return res.status(401).json({ error: 'Admin password is required to delete an employee.' });
    }
    const admin = await queryOne('SELECT password_hash FROM admins WHERE id = ?', [req.admin.id]);
    if (!admin || !verifyPassword(adminPassword, admin.password_hash)) {
      return res.status(401).json({ error: 'Wrong admin password. Employee was NOT deleted.' });
    }
    if (!isPostgres) {
      const photos = await queryAll('SELECT photo_filename FROM attendance WHERE employee_id = ?', [id]);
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
    }
    const info = await execute('DELETE FROM employees WHERE id = ?', [id]);
    if (!info.changes) return res.status(404).json({ error: 'Employee not found.' });
    res.json({ message: 'Employee and their attendance records deleted.' });
  } catch (err) {
    console.error('Delete employee error:', err);
    res.status(500).json({ error: 'Failed to delete employee.' });
  }
});

// ================= ADMIN EXPENSES, EMI & PROFIT =================

app.get('/api/admin/finance', requireAdmin, async (req, res) => {
  try {
    const todayStr = getTodayDateString();
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : todayStr.slice(0, 7);
    const salaryData = await computeMonthlySalaries(month);
    const staffSalary = Math.round((salaryData.summary?.total_gross || 0) * 100) / 100;

    const entries = await queryAll(
      'SELECT id, month, entry_type, title, amount, date, note, created_at FROM business_entries WHERE month = ? ORDER BY date DESC, id DESC',
      [month]
    );

    let totalEarnings = 0;
    let totalEmi = 0;
    let totalOtherExpenses = 0;
    for (const e of entries) {
      const amt = Number(e.amount) || 0;
      if (e.entry_type === 'EARNING') totalEarnings += amt;
      else if (e.entry_type === 'EMI') totalEmi += amt;
      else totalOtherExpenses += amt;
    }

    totalEarnings = Math.round(totalEarnings * 100) / 100;
    totalEmi = Math.round(totalEmi * 100) / 100;
    totalOtherExpenses = Math.round(totalOtherExpenses * 100) / 100;
    const totalExpenses = Math.round((staffSalary + totalEmi + totalOtherExpenses) * 100) / 100;
    const netProfit = Math.round((totalEarnings - totalExpenses) * 100) / 100;

    res.json({
      month,
      summary: {
        total_earnings: totalEarnings,
        staff_salary: staffSalary,
        total_emi: totalEmi,
        total_other_expenses: totalOtherExpenses,
        total_expenses: totalExpenses,
        net_profit: netProfit,
      },
      entries,
    });
  } catch (err) {
    console.error('Admin finance get error:', err);
    res.status(500).json({ error: 'Failed to load expenses & profit.' });
  }
});

app.post('/api/admin/finance', requireAdmin, async (req, res) => {
  try {
    const entryType = String(req.body.entry_type || '').toUpperCase();
    const title = String(req.body.title || '').trim().slice(0, 120);
    const amount = Number(req.body.amount);
    const date = isValidIsoDate(String(req.body.date || '')) ? String(req.body.date) : getTodayDateString();
    const month = /^\d{4}-\d{2}$/.test(String(req.body.month || '')) ? String(req.body.month) : date.slice(0, 7);
    const note = String(req.body.note || '').trim().slice(0, 200);

    if (!['EMI', 'EXPENSE', 'EARNING'].includes(entryType)) {
      return res.status(400).json({ error: 'Type must be EMI, EXPENSE, or EARNING.' });
    }
    if (!title) {
      return res.status(400).json({ error: 'Title / description is required.' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Amount must be greater than 0.' });
    }

    const now = new Date().toISOString();
    const rounded = Math.round(amount * 100) / 100;
    const newId = await insertAndGetId(
      'INSERT INTO business_entries (month, entry_type, title, amount, date, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [month, entryType, title, rounded, date, note, now]
    );
    res.status(201).json({
      message: `${title} (₹${rounded}) added.`,
      id: newId,
    });
  } catch (err) {
    console.error('Add finance entry error:', err);
    res.status(500).json({ error: 'Failed to save entry.' });
  }
});

app.put('/api/admin/finance/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const entryType = String(req.body.entry_type || '').toUpperCase();
    const title = String(req.body.title || '').trim().slice(0, 120);
    const amount = Number(req.body.amount);
    const date = isValidIsoDate(String(req.body.date || '')) ? String(req.body.date) : getTodayDateString();
    const month = /^\d{4}-\d{2}$/.test(String(req.body.month || '')) ? String(req.body.month) : date.slice(0, 7);
    const note = String(req.body.note || '').trim().slice(0, 200);

    if (!['EMI', 'EXPENSE', 'EARNING'].includes(entryType)) {
      return res.status(400).json({ error: 'Type must be EMI, EXPENSE, or EARNING.' });
    }
    if (!title) {
      return res.status(400).json({ error: 'Title / description is required.' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Amount must be greater than 0.' });
    }

    const rounded = Math.round(amount * 100) / 100;
    const info = await execute(
      'UPDATE business_entries SET month = ?, entry_type = ?, title = ?, amount = ?, date = ?, note = ? WHERE id = ?',
      [month, entryType, title, rounded, date, note, id]
    );
    if (!info.changes) return res.status(404).json({ error: 'Entry not found.' });
    res.json({ message: `${title} updated.` });
  } catch (err) {
    console.error('Update finance entry error:', err);
    res.status(500).json({ error: 'Failed to update entry.' });
  }
});

app.post('/api/admin/finance/copy-emi', requireAdmin, async (req, res) => {
  try {
    const month = String(req.body.month || '');
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ error: 'Valid target month (YYYY-MM) is required.' });
    }
    const [y, m] = month.split('-').map(Number);
    const prevDt = new Date(y, m - 2, 1);
    const prevMonth = `${prevDt.getFullYear()}-${String(prevDt.getMonth() + 1).padStart(2, '0')}`;

    const prevFixed = await queryAll(
      "SELECT entry_type, title, amount, note FROM business_entries WHERE month = ? AND entry_type IN ('EMI', 'EXPENSE')",
      [prevMonth]
    );
    if (prevFixed.length === 0) {
      return res.status(404).json({ error: `No EMI or expense entries found in ${prevMonth}.` });
    }

    const existing = await queryAll(
      "SELECT entry_type, title FROM business_entries WHERE month = ? AND entry_type IN ('EMI', 'EXPENSE')",
      [month]
    );
    const existingKeys = new Set(existing.map((e) => `${e.entry_type}|${e.title.toLowerCase()}`));

    let copied = 0;
    const now = new Date().toISOString();
    const defaultDate = `${month}-01`;
    for (const item of prevFixed) {
      const key = `${item.entry_type}|${item.title.toLowerCase()}`;
      if (existingKeys.has(key)) continue;
      await insertAndGetId(
        'INSERT INTO business_entries (month, entry_type, title, amount, date, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [month, item.entry_type, item.title, item.amount, defaultDate, item.note || '', now]
      );
      existingKeys.add(key);
      copied++;
    }

    res.json({ message: copied > 0 ? `Copied ${copied} EMI/expense entries from ${prevMonth}.` : `All ${prevMonth} EMI/expense entries are already in ${month}.` });
  } catch (err) {
    console.error('Copy EMI error:', err);
    res.status(500).json({ error: 'Failed to copy previous month entries.' });
  }
});

app.delete('/api/admin/finance/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const adminPassword = String(req.headers['x-admin-password'] || (req.body && req.body.admin_password) || '');
    if (!adminPassword) {
      return res.status(401).json({ error: 'Admin password is required to delete an entry.' });
    }
    const admin = await queryOne('SELECT password_hash FROM admins WHERE id = ?', [req.admin.id]);
    if (!admin || !verifyPassword(adminPassword, admin.password_hash)) {
      return res.status(401).json({ error: 'Wrong admin password.' });
    }
    const info = await execute('DELETE FROM business_entries WHERE id = ?', [id]);
    if (!info.changes) return res.status(404).json({ error: 'Entry not found.' });
    res.json({ message: 'Entry deleted.' });
  } catch (err) {
    console.error('Delete finance entry error:', err);
    res.status(500).json({ error: 'Failed to delete entry.' });
  }
});

app.get('/api/admin/finance/export-xlsx', async (req, res) => {
  try {
    const token = req.query.token || getBearerToken(req);
    if (!token) return res.status(401).json({ error: 'Authentication required.' });
    const session = await queryOne('SELECT expires_at FROM sessions WHERE token = ?', [String(token)]);
    if (!session || new Date(session.expires_at).getTime() < Date.now()) {
      return res.status(401).json({ error: 'Session expired.' });
    }
    const todayStr = getTodayDateString();
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : todayStr.slice(0, 7);
    const salaryData = await computeMonthlySalaries(month);
    const staffSalary = Math.round((salaryData.summary?.total_gross || 0) * 100) / 100;
    const entries = await queryAll(
      'SELECT entry_type, title, amount, date, note FROM business_entries WHERE month = ? ORDER BY date DESC, id DESC',
      [month]
    );

    let totalEarnings = 0;
    let totalEmi = 0;
    let totalOther = 0;
    const excelRows = [
      { Date: month, Type: 'SALARY (AUTO)', Title: 'Total Staff Salary', 'Amount (₹)': staffSalary, Note: 'Auto-synced from Salary tab' },
    ];
    for (const e of entries) {
      const amt = Number(e.amount) || 0;
      if (e.entry_type === 'EARNING') totalEarnings += amt;
      else if (e.entry_type === 'EMI') totalEmi += amt;
      else totalOther += amt;
      excelRows.push({
        Date: e.date,
        Type: e.entry_type,
        Title: e.title,
        'Amount (₹)': amt,
        Note: e.note || '',
      });
    }
    const totalExp = Math.round((staffSalary + totalEmi + totalOther) * 100) / 100;
    const netProfit = Math.round((totalEarnings - totalExp) * 100) / 100;
    excelRows.push({ Date: '', Type: '', Title: '', 'Amount (₹)': '', Note: '' });
    excelRows.push({ Date: month, Type: 'SUMMARY', Title: 'Total Earnings', 'Amount (₹)': Math.round(totalEarnings * 100) / 100, Note: '' });
    excelRows.push({ Date: month, Type: 'SUMMARY', Title: 'Total Expenses (Salary + EMI + Other)', 'Amount (₹)': totalExp, Note: `EMI: ₹${totalEmi}, Other: ₹${totalOther}` });
    excelRows.push({ Date: month, Type: 'SUMMARY', Title: 'Net Profit / Savings', 'Amount (₹)': netProfit, Note: '' });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(excelRows);
    XLSX.utils.book_append_sheet(wb, ws, 'Expenses & Profit');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="expenses_profit_${month}.xlsx"`);
    res.send(buf);
  } catch (err) {
    console.error('Finance export error:', err);
    res.status(500).json({ error: 'Failed to export expenses & profit.' });
  }
});

// ================= ADMIN CUSTOMER DUES & REMINDERS =================

app.get('/api/admin/dues', requireAdmin, async (req, res) => {
  try {
    const todayStr = getTodayDateString();
    const rows = await queryAll(
      'SELECT id, customer_name, mobile, amount, paid_amount, due_date, note, status, paid_at, created_at FROM customer_dues ORDER BY status ASC, due_date ASC, id DESC'
    );

    let totalPendingAmount = 0;
    let pendingCount = 0;
    let overdueCount = 0;
    let dueTodayCount = 0;
    const alerts = [];

    const enriched = rows.map((r) => {
      const amt = Number(r.amount) || 0;
      const paid = Number(r.paid_amount) || 0;
      const remaining = Math.max(0, Math.round((amt - paid) * 100) / 100);
      const isOverdue = r.status === 'PENDING' && r.due_date < todayStr;
      const isDueToday = r.status === 'PENDING' && r.due_date === todayStr;

      if (r.status === 'PENDING') {
        pendingCount++;
        totalPendingAmount += remaining;
        if (isOverdue) overdueCount++;
        if (isDueToday) dueTodayCount++;
        if (isOverdue || isDueToday) {
          alerts.push({
            id: r.id,
            customer_name: r.customer_name,
            mobile: r.mobile,
            remaining,
            due_date: r.due_date,
            is_overdue: isOverdue,
            note: r.note,
          });
        }
      }
      return {
        ...r,
        amount: amt,
        paid_amount: paid,
        remaining,
        is_overdue: isOverdue,
        is_due_today: isDueToday,
      };
    });

    res.json({
      today: todayStr,
      summary: {
        total_pending_amount: Math.round(totalPendingAmount * 100) / 100,
        pending_count: pendingCount,
        overdue_count: overdueCount,
        due_today_count: dueTodayCount,
        alert_count: alerts.length,
      },
      alerts,
      rows: enriched,
    });
  } catch (err) {
    console.error('Admin dues get error:', err);
    res.status(500).json({ error: 'Failed to load customer dues.' });
  }
});

app.post('/api/admin/dues', requireAdmin, async (req, res) => {
  try {
    const customerName = String(req.body.customer_name || '').trim().slice(0, 100);
    const mobile = normalizeMobile(req.body.mobile);
    const amount = Number(req.body.amount);
    const paidAmount = Math.max(0, Number(req.body.paid_amount) || 0);
    const dueDate = String(req.body.due_date || '').trim();
    const note = String(req.body.note || '').trim().slice(0, 220);

    if (!customerName) {
      return res.status(400).json({ error: 'Customer name is required.' });
    }
    if (mobile.length < 10) {
      return res.status(400).json({ error: 'Valid 10-digit mobile number is required.' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Due amount must be greater than 0.' });
    }
    if (!isValidIsoDate(dueDate)) {
      return res.status(400).json({ error: 'Valid reminder / due date is required.' });
    }

    const roundedAmt = Math.round(amount * 100) / 100;
    const roundedPaid = Math.min(roundedAmt, Math.round(paidAmount * 100) / 100);
    const status = roundedPaid >= roundedAmt ? 'PAID' : 'PENDING';
    const now = new Date().toISOString();

    const newId = await insertAndGetId(
      'INSERT INTO customer_dues (customer_name, mobile, amount, paid_amount, due_date, note, status, paid_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [customerName, mobile, roundedAmt, roundedPaid, dueDate, note, status, status === 'PAID' ? now : '', now]
    );
    res.status(201).json({ message: `Due saved for ${customerName}.`, id: newId });
  } catch (err) {
    console.error('Add customer due error:', err);
    res.status(500).json({ error: 'Failed to save customer due.' });
  }
});

app.put('/api/admin/dues/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await queryOne('SELECT * FROM customer_dues WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Customer due not found.' });

    const now = new Date().toISOString();
    if (req.body.action === 'mark_paid') {
      await execute("UPDATE customer_dues SET status = 'PAID', paid_amount = amount, paid_at = ? WHERE id = ?", [now, id]);
      return res.json({ message: `Marked as Paid for ${existing.customer_name}.` });
    }
    if (req.body.action === 'reopen') {
      await execute("UPDATE customer_dues SET status = 'PENDING', paid_at = '' WHERE id = ?", [id]);
      return res.json({ message: `Reopened due for ${existing.customer_name}.` });
    }

    const customerName = String(req.body.customer_name || existing.customer_name).trim().slice(0, 100);
    const mobile = req.body.mobile !== undefined ? normalizeMobile(req.body.mobile) : existing.mobile;
    const amount = req.body.amount !== undefined ? Number(req.body.amount) : Number(existing.amount);
    const paidAmount = req.body.paid_amount !== undefined ? Math.max(0, Number(req.body.paid_amount) || 0) : Number(existing.paid_amount) || 0;
    const dueDate = req.body.due_date !== undefined ? String(req.body.due_date).trim() : existing.due_date;
    const note = req.body.note !== undefined ? String(req.body.note).trim().slice(0, 220) : existing.note;

    if (!customerName || mobile.length < 10 || !Number.isFinite(amount) || amount <= 0 || !isValidIsoDate(dueDate)) {
      return res.status(400).json({ error: 'Valid name, 10-digit mobile, amount, and due date are required.' });
    }

    const roundedAmt = Math.round(amount * 100) / 100;
    const roundedPaid = Math.min(roundedAmt, Math.round(paidAmount * 100) / 100);
    const status = roundedPaid >= roundedAmt ? 'PAID' : 'PENDING';

    await execute(
      'UPDATE customer_dues SET customer_name = ?, mobile = ?, amount = ?, paid_amount = ?, due_date = ?, note = ?, status = ?, paid_at = ? WHERE id = ?',
      [customerName, mobile, roundedAmt, roundedPaid, dueDate, note, status, status === 'PAID' ? (existing.paid_at || now) : '', id]
    );
    res.json({ message: `Updated due for ${customerName}.` });
  } catch (err) {
    console.error('Update customer due error:', err);
    res.status(500).json({ error: 'Failed to update customer due.' });
  }
});

app.delete('/api/admin/dues/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const adminPassword = String(req.headers['x-admin-password'] || (req.body && req.body.admin_password) || '');
    if (!adminPassword) {
      return res.status(401).json({ error: 'Admin password is required to delete a customer due.' });
    }
    const admin = await queryOne('SELECT password_hash FROM admins WHERE id = ?', [req.admin.id]);
    if (!admin || !verifyPassword(adminPassword, admin.password_hash)) {
      return res.status(401).json({ error: 'Wrong admin password.' });
    }
    const info = await execute('DELETE FROM customer_dues WHERE id = ?', [id]);
    if (!info.changes) return res.status(404).json({ error: 'Customer due not found.' });
    res.json({ message: 'Customer due deleted.' });
  } catch (err) {
    console.error('Delete customer due error:', err);
    res.status(500).json({ error: 'Failed to delete customer due.' });
  }
});

app.get('/api/admin/dues/export-xlsx', async (req, res) => {
  try {
    const token = req.query.token || getBearerToken(req);
    if (!token) return res.status(401).json({ error: 'Authentication required.' });
    const session = await queryOne('SELECT expires_at FROM sessions WHERE token = ?', [String(token)]);
    if (!session || new Date(session.expires_at).getTime() < Date.now()) {
      return res.status(401).json({ error: 'Session expired.' });
    }
    const todayStr = getTodayDateString();
    const filter = String(req.query.filter || 'PENDING').toUpperCase();
    const rows = await queryAll(
      'SELECT customer_name, mobile, amount, paid_amount, due_date, note, status FROM customer_dues ORDER BY status ASC, due_date ASC, id DESC'
    );

    const filtered = rows.filter((r) => {
      if (filter === 'PENDING') return r.status === 'PENDING';
      if (filter === 'ALERT') return r.status === 'PENDING' && r.due_date <= todayStr;
      if (filter === 'PAID') return r.status === 'PAID';
      return true;
    });

    const excelRows = filtered.map((r) => {
      const amt = Number(r.amount) || 0;
      const paid = Number(r.paid_amount) || 0;
      const remaining = Math.max(0, Math.round((amt - paid) * 100) / 100);
      let statusLabel = 'Upcoming';
      if (r.status === 'PAID') statusLabel = 'Paid';
      else if (r.due_date < todayStr) statusLabel = 'Overdue';
      else if (r.due_date === todayStr) statusLabel = 'Due Today';
      return {
        'Customer Name': r.customer_name,
        Mobile: r.mobile,
        'Total Due (₹)': amt,
        'Paid (₹)': paid,
        'Remaining Due (₹)': r.status === 'PAID' ? 0 : remaining,
        'Reminder Date': r.due_date,
        Status: statusLabel,
        Note: r.note || '',
      };
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(excelRows);
    XLSX.utils.book_append_sheet(wb, ws, 'Customer Dues');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="customer_dues_${todayStr}.xlsx"`);
    res.send(buf);
  } catch (err) {
    console.error('Dues export error:', err);
    res.status(500).json({ error: 'Failed to export customer dues.' });
  }
});

// ================= ADMIN SETTINGS & CLEANUP =================

app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    res.json({ settings: await getSettings() });
  } catch (err) {
    console.error('Settings get error:', err);
    res.status(500).json({ error: 'Failed to load settings.' });
  }
});

app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const { office_name, office_lat, office_lng, allowed_radius_meters, retention_days, require_pin } = req.body;

    if (office_name !== undefined) await setSetting('office_name', String(office_name).trim() || 'Head Office');
    if (office_lat !== undefined && Number.isFinite(Number(office_lat))) {
      await setSetting('office_lat', String(Number(office_lat)));
    }
    if (office_lng !== undefined && Number.isFinite(Number(office_lng))) {
      await setSetting('office_lng', String(Number(office_lng)));
    }
    if (allowed_radius_meters !== undefined && Number.isFinite(Number(allowed_radius_meters))) {
      await setSetting('allowed_radius_meters', String(Math.max(10, Number(allowed_radius_meters))));
    }
    if (retention_days !== undefined && Number.isFinite(Number(retention_days))) {
      await setSetting('retention_days', String(Math.max(1, Math.min(365, parseInt(retention_days, 10)))));
    }
    if (require_pin !== undefined) {
      await setSetting('require_pin', require_pin ? '1' : '0');
    }

    res.json({ message: 'Settings saved successfully.', settings: await getSettings() });
  } catch (err) {
    console.error('Settings save error:', err);
    res.status(500).json({ error: 'Failed to save settings.' });
  }
});

app.post('/api/admin/cleanup', requireAdmin, async (req, res) => {
  try {
    const result = await cleanupOldRecords();
    res.json({
      message: `Cleanup complete: removed ${result.deleted_records} old record(s) and ${result.deleted_files} photo(s).`,
      result,
    });
  } catch (err) {
    console.error('Cleanup error:', err);
    res.status(500).json({ error: 'Failed to run cleanup.' });
  }
});

// Forgot password reset (protected by ADMIN_RESET_KEY env var on Render, or default notice if unset)
app.post('/api/admin/forgot-password', async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const recoveryKey = String(req.body.recovery_key || '').trim();
    const newPassword = String(req.body.new_password || '');
    const envKey = process.env.ADMIN_RESET_KEY || '';

    if (!envKey) {
      return res.status(400).json({
        error: 'Set ADMIN_RESET_KEY in Render Environment Variables to enable password reset (for security).',
      });
    }
    if (!username || !recoveryKey || newPassword.length < 6) {
      return res.status(400).json({ error: 'Username/mobile, recovery key, and new password (min 6 chars) are required.' });
    }
    if (recoveryKey !== envKey) {
      return res.status(401).json({ error: 'Invalid recovery key.' });
    }

    const admin = await queryOne('SELECT * FROM admins WHERE username = ?', [username]);
    if (!admin) {
      return res.status(404).json({ error: 'Admin account not found.' });
    }
    await execute('UPDATE admins SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), admin.id]);
    await execute('DELETE FROM sessions WHERE admin_id = ?', [admin.id]);
    res.json({ message: 'Admin password reset successfully! You can now log in.' });
  } catch (err) {
    console.error('Forgot password error:', err);
    res.status(500).json({ error: 'Server error resetting password.' });
  }
});

app.put('/api/admin/password', requireAdmin, async (req, res) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password || String(new_password).length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }
    const admin = await queryOne('SELECT * FROM admins WHERE id = ?', [req.admin.id]);
    if (!verifyPassword(current_password, admin.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    await execute('UPDATE admins SET password_hash = ? WHERE id = ?', [hashPassword(new_password), req.admin.id]);
    // Log out all other devices immediately (keep current session or log out all)
    await execute('DELETE FROM sessions WHERE admin_id = ? AND token != ?', [req.admin.id, req.admin.token]);
    res.json({ message: 'Password updated! All other logged-in devices have been signed out.' });
  } catch (err) {
    console.error('Password update error:', err);
    res.status(500).json({ error: 'Failed to update password.' });
  }
});

// ================= STARTUP =================

async function start() {
  await initDb();
  const startupCleanup = await cleanupOldRecords();
  console.log(
    `[DB] Mode: ${isPostgres ? 'PostgreSQL (Supabase/Cloud)' : 'SQLite (Local)'}`
  );
  console.log(
    `[Retention] Startup cleanup done: removed ${startupCleanup.deleted_records} records older than ${startupCleanup.retention_days} days.`
  );
  setInterval(() => {
    cleanupOldRecords()
      .then((result) => {
        if (result.deleted_records > 0) {
          console.log(`[Retention] Auto-cleanup removed ${result.deleted_records} records (${result.deleted_files} photos).`);
        }
      })
      .catch((err) => console.error('[Retention] Auto-cleanup error:', err.message));
  }, 6 * 60 * 60 * 1000);

  app.listen(PORT, () => {
    console.log(`Attendance App running at http://localhost:${PORT}`);
  });
}

start().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
