const test = require('node:test');
const assert = require('node:assert/strict');

const MISSED_OUT_MINUTES = 240;

// Mirror of core business logic verified against server.js
function pairSessions(scans, dateStr, todayStr, shiftHours = 8) {
  const missedOutMinutes = Math.round((Math.max(1, Number(shiftHours) || 8) * 60) / 2);
  const sessions = [];
  let openIn = null;
  let totalMinutes = 0;
  let hasMissedOut = false;

  for (const s of scans) {
    if (s.type === 'IN') {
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
  };
}

function isStrictSandwich(prevAbsent, nextAbsent, hasWorked = false) {
  return !hasWorked && (prevAbsent || nextAbsent);
}

function escapeCsv(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function getTodayDateStringIST(dateObj = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dateObj);
}

test('pairSessions handles multiple completed sessions and excludes break gaps', () => {
  const res = pairSessions(
    [
      { type: 'IN', created_at: '2026-12-27T04:00:00Z' },
      { type: 'OUT', created_at: '2026-12-27T06:00:00Z' },
      { type: 'IN', created_at: '2026-12-27T07:00:00Z' },
      { type: 'OUT', created_at: '2026-12-27T09:30:00Z' },
    ],
    '2026-12-27',
    '2026-12-27'
  );
  assert.equal(res.session_count, 2);
  assert.equal(res.total_minutes, 270);
  assert.equal(res.has_missed_out, false);
});

test('pairSessions preserves consecutive IN scans instead of overwriting them', () => {
  const res = pairSessions(
    [
      { type: 'IN', created_at: '2026-12-27T16:19:00Z' },
      { type: 'IN', created_at: '2026-12-27T16:26:00Z' },
      { type: 'OUT', created_at: '2026-12-27T16:50:00Z' },
    ],
    '2026-12-27',
    '2026-12-27'
  );
  assert.equal(res.session_count, 2);
  assert.equal(res.sessions[0].check_out, null);
  assert.equal(res.sessions[1].duration_minutes, 24);
});

test('pairSessions credits half of shift_hours for missed check-out on past dates only', () => {
  const past8 = pairSessions([{ type: 'IN', created_at: '2026-12-26T04:30:00Z' }], '2026-12-26', '2026-12-27', 8);
  assert.equal(past8.has_missed_out, true);
  assert.equal(past8.total_minutes, 240);

  const past9 = pairSessions([{ type: 'IN', created_at: '2026-12-26T04:30:00Z' }], '2026-12-26', '2026-12-27', 9);
  assert.equal(past9.total_minutes, 270);

  const past7 = pairSessions([{ type: 'IN', created_at: '2026-12-26T04:30:00Z' }], '2026-12-26', '2026-12-27', 7);
  assert.equal(past7.total_minutes, 210);

  const today = pairSessions([{ type: 'IN', created_at: '2026-12-27T04:30:00Z' }], '2026-12-27', '2026-12-27', 9);
  assert.equal(today.has_missed_out, false);
  assert.equal(today.total_minutes, null);
});

test('pairSessions caps missed-out credit so accidental extra IN never inflates completed shift', () => {
  // Archana Tiwari case: S1 = 6h20m completed, S2 = accidental IN left open on 8h shift -> total stays 6h20m (credit = 0)
  const resFull = pairSessions(
    [
      { type: 'IN', created_at: '2026-12-29T05:13:00Z' },
      { type: 'OUT', created_at: '2026-12-29T11:33:00Z' },
      { type: 'IN', created_at: '2026-12-29T11:34:00Z' },
    ],
    '2026-12-29',
    '2026-12-30',
    8
  );
  assert.equal(resFull.has_missed_out, true);
  assert.equal(resFull.sessions[1].duration_minutes, 0);
  assert.equal(resFull.total_minutes, 380);

  // Short completed session (1h) + unclosed S2 on 8h shift -> tops up only 3h (missed) to reach 4h half-day
  const resShort = pairSessions(
    [
      { type: 'IN', created_at: '2026-12-29T04:00:00Z' },
      { type: 'OUT', created_at: '2026-12-29T05:00:00Z' },
      { type: 'IN', created_at: '2026-12-29T06:00:00Z' },
    ],
    '2026-12-29',
    '2026-12-30',
    8
  );
  assert.equal(resShort.sessions[1].duration_minutes, 180);
  assert.equal(resShort.total_minutes, 240);
});

test('strict sandwich leave cancels when either surrounding day is absent unless employee worked', () => {
  assert.equal(isStrictSandwich(false, false, false), false);
  assert.equal(isStrictSandwich(true, false, false), true);
  assert.equal(isStrictSandwich(false, true, false), true);
  assert.equal(isStrictSandwich(true, true, false), true);
  // Working on a Paid Leave day always keeps Holiday + Work (never Sandwich)
  assert.equal(isStrictSandwich(true, true, true), false);
  assert.equal(isStrictSandwich(false, true, true), false);
});

test('escapeCsv neutralizes Excel formula injection', () => {
  assert.equal(escapeCsv('=CMD()'), `"'=CMD()"`);
  assert.equal(escapeCsv('+1+1'), `"'+1+1"`);
  assert.equal(escapeCsv('-100'), `"'-100"`);
  assert.equal(escapeCsv('@SUM(A1)'), `"'@SUM(A1)"`);
  assert.equal(escapeCsv('Normal "Name"'), `"Normal ""Name"""`);
});

test('getTodayDateStringIST uses Asia/Kolkata instead of UTC', () => {
  // 2026-12-27 20:00 UTC is 2026-12-28 01:30 IST
  const istDate = getTodayDateStringIST(new Date('2026-12-27T20:00:00Z'));
  assert.equal(istDate, '2026-12-28');
});

test('natural numeric sorting orders EMP001, EMP002, EMP010, EMP100 correctly', () => {
  const raw = [{ employee_code: 'EMP100' }, { employee_code: 'EMP010' }, { employee_code: 'EMP002' }, { employee_code: 'EMP001' }];
  const sorted = [...raw].sort((a, b) =>
    a.employee_code.localeCompare(b.employee_code, undefined, { numeric: true, sensitivity: 'base' })
  );
  assert.deepEqual(
    sorted.map((x) => x.employee_code),
    ['EMP001', 'EMP002', 'EMP010', 'EMP100']
  );
});
