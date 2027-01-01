'use strict';

// Auto-retry GET requests once after 450ms on transient mobile network/wake-up blips
async function fetchGetWithRetry(url, options = {}) {
  try {
    return await fetch(url, options);
  } catch (err) {
    await new Promise((r) => setTimeout(r, 450));
    return fetch(url, options);
  }
}

// Global helper for toast notifications
window.showToast = function (message, type = 'info') {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = `toast ${type}`;
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
};

// Shared Haversine helper
window.calcDistanceMeters = function (lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
};

const state = {
  config: null,
  employee: null,
  type: 'IN',
  location: null, // { lat, lng, accuracy, distance }
  photoData: null, // base64 JPEG
  stream: null,
};

// Elements
const navEmployee = document.getElementById('navEmployee');
const navAdmin = document.getElementById('navAdmin');
const employeeView = document.getElementById('employeeView');
const adminView = document.getElementById('adminView');

const liveClock = document.getElementById('liveClock');
const liveDate = document.getElementById('liveDate');
const officeBadge = document.getElementById('officeBadge');
const retentionBadge = document.getElementById('retentionBadge');
const radiusHint = document.getElementById('radiusHint');

const mobileInput = document.getElementById('mobileInput');
const lookupBtn = document.getElementById('lookupBtn');
const empPreview = document.getElementById('empPreview');
const empAvatar = document.getElementById('empAvatar');
const empName = document.getElementById('empName');
const empMeta = document.getElementById('empMeta');
const empTodayStatus = document.getElementById('empTodayStatus');
const empError = document.getElementById('empError');
const pinWrapper = document.getElementById('pinWrapper');
const pinInput = document.getElementById('pinInput');
const empLogoutBtn = document.getElementById('empLogoutBtn');

const locationBox = document.getElementById('locationBox');
const locationStatus = document.getElementById('locationStatus');
const locationDetail = document.getElementById('locationDetail');
const getLocationBtn = document.getElementById('getLocationBtn');

const cameraVideo = document.getElementById('cameraVideo');
const photoPreview = document.getElementById('photoPreview');
const blinkBadge = document.getElementById('blinkBadge');
const blinkToggle = document.getElementById('blinkToggle');
const cameraPlaceholder = document.getElementById('cameraPlaceholder');
const cameraCanvas = document.getElementById('cameraCanvas');
const startCameraBtn = document.getElementById('startCameraBtn');
const captureBtn = document.getElementById('captureBtn');
const retakeBtn = document.getElementById('retakeBtn');

let faceLandmarker = null;
let blinkLoopId = null;
let lastVideoTime = -1;
let eyesWereClosed = false;
let blinkInitPromise = null;

const typeInBtn = document.getElementById('typeInBtn');
const typeOutBtn = document.getElementById('typeOutBtn');
const noteInput = document.getElementById('noteInput');
const submitAttendanceBtn = document.getElementById('submitAttendanceBtn');
const submitMessage = document.getElementById('submitMessage');
const myHistoryCard = document.getElementById('myHistoryCard');
const myHistoryMeta = document.getElementById('myHistoryMeta');
const myHistorySummary = document.getElementById('myHistorySummary');
const myHistoryBody = document.getElementById('myHistoryBody');
const toggleMyAdvanceBtn = document.getElementById('toggleMyAdvanceBtn');
const empDueBadge = document.getElementById('empDueBadge');
const myAdvancePanel = document.getElementById('myAdvancePanel');
const myAdvSummary = document.getElementById('myAdvSummary');
const myAdvanceBody = document.getElementById('myAdvanceBody');

if (toggleMyAdvanceBtn && myAdvancePanel) {
  toggleMyAdvanceBtn.addEventListener('click', () => {
    myAdvancePanel.classList.toggle('hidden');
  });
}

function formatINR(val) {
  const n = Number(val) || 0;
  return '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getTodayIstIso() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

async function loadMyAdvances(mobile) {
  if (!mobile || !empDueBadge) return;
  try {
    const pinVal = pinInput ? pinInput.value.trim() : '';
    const headers = pinVal ? { 'x-employee-pin': pinVal } : {};
    const res = await fetch(`/api/employees/advances/${encodeURIComponent(mobile)}`, { headers });
    if (!res.ok) return;
    const data = await res.json();
    const due = Number(data.balance_due) || 0;
    empDueBadge.textContent = formatINR(due);
    empDueBadge.style.color = due > 0 ? 'var(--danger)' : 'var(--success)';
    if (myAdvSummary) {
      myAdvSummary.textContent = `Total Due: ${formatINR(due)}`;
      myAdvSummary.style.color = due > 0 ? 'var(--danger)' : 'var(--success)';
    }
    if (myAdvanceBody) {
      const entries = data.entries || [];
      if (entries.length === 0) {
        myAdvanceBody.innerHTML = '<tr><td colspan="3" class="empty-state" style="padding:12px;">No advance entries yet.</td></tr>';
      } else {
        myAdvanceBody.innerHTML = entries
          .map((e) => {
            const isPaid = e.type === 'PAID';
            const amtColor = isPaid ? 'var(--success)' : 'var(--text)';
            const amtText = isPaid ? `−${formatINR(e.amount)}` : formatINR(e.amount);
            return `
              <tr>
                <td style="white-space:nowrap;">${escapeHtml(e.date)}</td>
                <td style="font-weight:700;color:${amtColor};white-space:nowrap;">${amtText}</td>
                <td style="color:var(--text-muted);">${escapeHtml(e.note || '—')}</td>
              </tr>
            `;
          })
          .join('');
      }
    }
  } catch (_) {}
}

// Navigation switch
navEmployee.addEventListener('click', () => {
  navEmployee.classList.add('active');
  navAdmin.classList.remove('active');
  employeeView.classList.remove('hidden');
  adminView.classList.add('hidden');
  loadPublicConfig();
});

navAdmin.addEventListener('click', () => {
  navAdmin.classList.add('active');
  navEmployee.classList.remove('active');
  adminView.classList.remove('hidden');
  employeeView.classList.add('hidden');
  stopCamera();
  if (typeof window.initAdminView === 'function') {
    window.initAdminView();
  }
});

// Live Clock + Animated Sun/Moon Sky Card (real IST solar position)
const SC_DAY = 864e5;
const SC_IST = 198e5;
const SC_RAD = Math.PI / 180;
let scLat = 26.613161;
let scLng = 83.768819;
let scAnim = null;
const scCalm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function scSunTimes(now) {
  const n = Math.floor((now + SC_IST) / SC_DAY) - 10957;
  const j = n - scLng / 360;
  const M = ((357.5291 + 0.98560028 * j) % 360) * SC_RAD;
  const C = 1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M);
  const L = ((M / SC_RAD + C + 282.9372) % 360) * SC_RAD;
  const noon = 2451545 + j + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  const dec = Math.asin(Math.sin(L) * Math.sin(23.44 * SC_RAD));
  const cosW = (Math.sin(-0.833 * SC_RAD) - Math.sin(scLat * SC_RAD) * Math.sin(dec)) / (Math.cos(scLat * SC_RAD) * Math.cos(dec));
  const w = Math.acos(Math.max(-1, Math.min(1, cosW))) / SC_RAD;
  const ms = (J) => (J - 2440587.5) * SC_DAY;
  return { rise: ms(noon - w / 360), set: ms(noon + w / 360) };
}

function scMix(a, b, k) {
  return (
    '#' +
    [1, 3, 5]
      .map((i) =>
        Math.round(parseInt(a.substr(i, 2), 16) * (1 - k) + parseInt(b.substr(i, 2), 16) * k)
          .toString(16)
          .padStart(2, '0')
      )
      .join('')
  );
}

// Extra stars + shooting star (night) and flying birds (day)
let scBirds = null;
(function initSunCardExtras() {
  const stars = document.getElementById('scStars');
  const card = document.getElementById('sunCard');
  const svg = card ? card.querySelector('svg') : null;
  if (!stars || !svg) return;
  const NS = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs, parent) => {
    const el = document.createElementNS(NS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    return parent.appendChild(el);
  };
  for (let i = 0; i < 45; i++) {
    mk('circle', { cx: -110 + ((i * 137.5) % 540), cy: 6 + ((i * 61.8) % 98), r: i % 9 === 0 ? 1.1 : 0.55 }, stars)
      .style.animationDelay = -(i % 7) * 0.45 + 's';
  }
  mk('line', { class: 'sc-shoot', x1: 310, y1: 14, x2: 330, y2: 5 }, stars);

  scBirds = document.createElementNS(NS, 'g');
  scBirds.setAttribute('class', 'sc-bird');
  scBirds.innerHTML =
    '<g class="sc-flock">' +
    [
      [0, 46, 1],
      [-16, 38, 0.8],
      [-18, 56, 0.7],
      [-34, 48, 0.6],
      [-40, 34, 0.55],
    ]
      .map(
        ([x, y, k], i) =>
          `<g transform="translate(${x} ${y}) scale(${k})"><path style="animation-delay:-${i * 0.17}s" d="M-8 0Q-4-5 0 0Q4-5 8 0"/></g>`
      )
      .join('') +
    '</g>';
  svg.appendChild(scBirds);
})();

function drawSunCard(t) {
  const card = document.getElementById('sunCard');
  const sun = document.getElementById('scSun');
  const moon = document.getElementById('scMoon');
  const stars = document.getElementById('scStars');
  const h1 = document.getElementById('scH1');
  const h2 = document.getElementById('scH2');
  const c1 = document.getElementById('scC1');
  const c2 = document.getElementById('scC2');
  if (!card || !sun || !moon || !stars) return;

  const { rise, set } = scSunTimes(t);
  const isDay = t >= rise && t <= set;
  let p;
  if (isDay) {
    p = (t - rise) / (set - rise);
  } else {
    const start = t > set ? set : scSunTimes(t - SC_DAY).set;
    const end = t > set ? scSunTimes(t + SC_DAY).rise : rise;
    p = (t - start) / (end - start);
  }
  const x = 20 + 280 * p;
  const y = 114 - 240 * p * (1 - p);
  sun.setAttribute('transform', `translate(${x} ${y})`);
  moon.setAttribute('transform', `translate(${x} ${y})`);
  sun.style.display = isDay ? '' : 'none';
  moon.style.display = isDay ? 'none' : '';
  if (scBirds) scBirds.style.display = isDay ? '' : 'none';

  const edge = Math.max(0, 1 - Math.min(Math.abs(t - rise), Math.abs(t - set)) / 45e5);
  const light = isDay ? Math.min(1, Math.min(t - rise, set - t) / 54e5) : 0;
  if (isDay) {
    card.style.setProperty('--sc-top', scMix('#3d4a86', '#1565c0', light));
    card.style.setProperty('--sc-bottom', scMix('#f2a266', '#a9dcff', light));
  } else {
    card.style.setProperty('--sc-top', scMix('#070b1a', '#2c3563', edge));
    card.style.setProperty('--sc-bottom', scMix('#1c2750', '#d9825a', edge));
  }

  const h = isDay ? Math.min(1, 4 * p * (1 - p) * 1.4) : 0;
  const glowColor = scMix('#ff5a1f', '#ffe9a8', h);
  card.querySelectorAll('.sc-sg').forEach((e) => e.setAttribute('stop-color', glowColor));
  if (h1) h1.setAttribute('fill', scMix('#1c2647', '#4f86a8', light));
  if (h2) h2.setAttribute('fill', scMix('#111730', '#2f6b4f', light));
  if (c1) c1.setAttribute('opacity', isDay ? String(0.35 + 0.45 * light) : '0');
  if (c2) c2.setAttribute('opacity', isDay ? String(0.35 + 0.45 * light) : '0');

  const cr = card.getBoundingClientRect();
  const sr = sun.getBoundingClientRect();
  card.style.setProperty('--sc-day', isDay ? String(0.35 + 0.65 * light) : '0');
  if (isDay && cr.width > 0) {
    card.style.setProperty('--sc-sx', `${sr.left + sr.width / 2 - cr.left}px`);
    card.style.setProperty('--sc-sy', `${sr.top + sr.height / 2 - cr.top}px`);
  }

  stars.style.opacity = isDay ? '0' : String(1 - edge);
}

function playSunIntro() {
  const now = Date.now();
  const { rise, set } = scSunTimes(now);
  const from = now < rise ? scSunTimes(now - SC_DAY).set : now > set ? set : rise;
  if (scCalm) {
    drawSunCard(now);
    return;
  }
  cancelAnimationFrame(scAnim);
  let start;
  const step = (ts) => {
    if (start === undefined) start = ts;
    const k = Math.min((ts - start) / 2200, 1);
    const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    drawSunCard(from + (now - from) * e);
    if (k < 1) {
      scAnim = requestAnimationFrame(step);
    } else {
      scAnim = null;
      drawSunCard(Date.now());
    }
  };
  scAnim = requestAnimationFrame(step);
}

let scLastDrawAt = 0;
function updateClock(forceSky = false) {
  if (document.hidden && !forceSky) return;
  const now = Date.now();
  liveClock.textContent = new Date(now).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
  liveDate.textContent = new Date(now).toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  // Update sun/moon sky math once per minute (or immediately when reopened/forced)
  if (!scAnim && (forceSky || now - scLastDrawAt >= 60000)) {
    scLastDrawAt = now;
    drawSunCard(now);
  }
}

document.addEventListener('visibilitychange', () => {
  const card = document.getElementById('sunCard');
  if (card) card.classList.toggle('sc-paused', document.hidden);
  if (!document.hidden) updateClock(true);
});

playSunIntro();
updateClock(true);
setInterval(() => updateClock(false), 1000);

// Load public config
async function loadPublicConfig() {
  try {
    const res = await fetch('/api/config');
    const data = await res.json();
    state.config = data;
    if (Number.isFinite(Number(data.office_lat)) && Number.isFinite(Number(data.office_lng))) {
      scLat = Number(data.office_lat);
      scLng = Number(data.office_lng);
      if (!scAnim) drawSunCard(Date.now());
    }
    if (officeBadge) officeBadge.textContent = data.office_name;
    if (retentionBadge) retentionBadge.textContent = `Auto-delete: ${data.retention_days} days`;
    radiusHint.textContent = `Max ${data.allowed_radius_meters}m`;
    if (data.require_pin) {
      pinWrapper.classList.remove('hidden');
    } else {
      pinWrapper.classList.add('hidden');
    }
    if (state.location) {
      evaluateLocation(state.location.lat, state.location.lng, state.location.accuracy);
    }
  } catch (err) {
    console.error('Failed to load config:', err);
  }
}
window.loadPublicConfig = loadPublicConfig;

function formatTimeShort(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function formatDuration(mins) {
  if (mins === null || mins === undefined) return '—';
  const sign = mins < 0 ? '-' : '';
  const abs = Math.abs(Math.round(mins));
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return h > 0 ? `${sign}${h} hr ${m} min` : `${sign}${m} min`;
}

let lastMyHistoryData = null;

function getCurrentMonthRangeIst() {
  const today = getTodayIstIso(); // YYYY-MM-DD
  const [y, m] = today.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return {
    from: `${y}-${String(m).padStart(2, '0')}-01`,
    to: `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
    year: y,
    month: m - 1, // 0-indexed
  };
}

function fmtShortDateLabel(iso) {
  if (!iso) return '';
  const dt = new Date(iso + 'T00:00:00');
  return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

const initHistRange = getCurrentMonthRangeIst();
let histRange = { from: initHistRange.from, to: initHistRange.to };
let calViewYear = initHistRange.year;
let calViewMonth = initHistRange.month;
let calDraftStart = initHistRange.from;
let calDraftEnd = initHistRange.to;

function updateRangeBtnLabel() {
  const lbl = document.getElementById('myHistRangeLabel');
  if (!lbl) return;
  if (histRange.from && histRange.to) {
    lbl.textContent = `${fmtShortDateLabel(histRange.from)} – ${fmtShortDateLabel(histRange.to)}`;
  } else if (histRange.from) {
    lbl.textContent = `From ${fmtShortDateLabel(histRange.from)}`;
  } else {
    lbl.textContent = 'Select date range';
  }
}

function renderCalRangePicker() {
  const titleEl = document.getElementById('calMonthTitle');
  const hintEl = document.getElementById('calHint');
  const gridEl = document.getElementById('calGrid');
  if (!titleEl || !gridEl) return;

  const viewDt = new Date(calViewYear, calViewMonth, 1);
  titleEl.textContent = viewDt.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  if (hintEl) {
    if (calDraftStart && !calDraftEnd) {
      hintEl.textContent = `Start: ${fmtShortDateLabel(calDraftStart)} — now select end date`;
    } else if (calDraftStart && calDraftEnd) {
      hintEl.textContent = `${fmtShortDateLabel(calDraftStart)} – ${fmtShortDateLabel(calDraftEnd)}`;
    } else {
      hintEl.textContent = 'Select start date';
    }
  }

  const firstDow = viewDt.getDay();
  const dim = new Date(calViewYear, calViewMonth + 1, 0).getDate();
  const ym = `${calViewYear}-${String(calViewMonth + 1).padStart(2, '0')}`;
  let html = ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d) => `<div class="cal-dow">${d}</div>`).join('');
  for (let i = 0; i < firstDow; i++) html += '<div></div>';

  for (let day = 1; day <= dim; day++) {
    const ds = `${ym}-${String(day).padStart(2, '0')}`;
    const cls = ['cal-day'];
    const isStart = calDraftStart && ds === calDraftStart;
    const isEnd = calDraftEnd && ds === calDraftEnd;
    if (isStart || isEnd) cls.push('cal-edge');
    else if (calDraftStart && calDraftEnd && ds > calDraftStart && ds < calDraftEnd) cls.push('cal-in-range');
    html += `<button type="button" class="${cls.join(' ')}" data-range-date="${ds}">${day}</button>`;
  }

  gridEl.innerHTML = html;
  gridEl.querySelectorAll('[data-range-date]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const picked = btn.dataset.rangeDate;
      if (!calDraftStart || (calDraftStart && calDraftEnd)) {
        calDraftStart = picked;
        calDraftEnd = '';
      } else {
        if (picked < calDraftStart) {
          calDraftEnd = calDraftStart;
          calDraftStart = picked;
        } else {
          calDraftEnd = picked;
        }
      }
      renderCalRangePicker();
    });
  });
}

(function wireHistoryRangePicker() {
  const btn = document.getElementById('myHistRangeBtn');
  const panel = document.getElementById('myHistCalPanel');
  const prevBtn = document.getElementById('calPrevMonth');
  const nextBtn = document.getElementById('calNextMonth');
  const cancelBtn = document.getElementById('calCancelBtn');
  const setBtn = document.getElementById('calSetBtn');

  updateRangeBtnLabel();

  if (btn && panel) {
    btn.addEventListener('click', () => {
      const isHidden = panel.classList.contains('hidden');
      if (isHidden) {
        calDraftStart = histRange.from;
        calDraftEnd = histRange.to;
        if (histRange.from) {
          const [y, m] = histRange.from.split('-').map(Number);
          calViewYear = y;
          calViewMonth = m - 1;
        }
        renderCalRangePicker();
        panel.classList.remove('hidden');
      } else {
        panel.classList.add('hidden');
      }
    });
  }
  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      calViewMonth--;
      if (calViewMonth < 0) {
        calViewMonth = 11;
        calViewYear--;
      }
      renderCalRangePicker();
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      calViewMonth++;
      if (calViewMonth > 11) {
        calViewMonth = 0;
        calViewYear++;
      }
      renderCalRangePicker();
    });
  }
  if (cancelBtn && panel) {
    cancelBtn.addEventListener('click', () => panel.classList.add('hidden'));
  }
  if (setBtn && panel) {
    setBtn.addEventListener('click', () => {
      if (calDraftStart && !calDraftEnd) calDraftEnd = calDraftStart;
      if (calDraftStart && calDraftEnd) {
        histRange = { from: calDraftStart, to: calDraftEnd };
        updateRangeBtnLabel();
        renderMyHistory();
      }
      panel.classList.add('hidden');
    });
  }
})();

function renderMyHistory() {
  if (!lastMyHistoryData || !myHistoryCard) return;
  const data = lastMyHistoryData;
  const fromVal = histRange.from;
  const toVal = histRange.to;

  const filteredDays = (data.days || []).filter((d) => {
    if (fromVal && d.date < fromVal) return false;
    if (toVal && d.date > toVal) return false;
    return true;
  });

  let presentCount = 0;
  let workedMins = 0;
  let paidLeaveMins = 0;
  for (const d of filteredDays) {
    if (d.scan_count && d.scan_count > 0) {
      presentCount++;
      if (typeof d.duration_minutes === 'number') workedMins += d.duration_minutes;
    }
    if (d.holiday_status === 'PAID_LEAVE' || d.holiday_status === 'HOLIDAY_WORKED') {
      paidLeaveMins += (d.shift_hours || 8) * 60;
    }
  }
  const combinedMins = workedMins + paidLeaveMins;
  const hrsText =
    paidLeaveMins > 0
      ? `${formatDuration(combinedMins)} (${formatDuration(workedMins)} work + ${formatDuration(paidLeaveMins)} Paid Leave)`
      : formatDuration(workedMins);

  updateRangeBtnLabel();
  if (myHistoryMeta) myHistoryMeta.textContent = '';
  myHistorySummary.innerHTML =
    `<div>${escapeHtml(data.employee.name)} — Present days: <strong>${presentCount}</strong></div>` +
    `<div style="margin-top:3px;">Total Hours: <strong style="color:var(--primary);font-size:0.96rem;">${hrsText}</strong></div>`;

  if (filteredDays.length === 0) {
    myHistoryBody.innerHTML = '<tr><td colspan="4" class="empty-state" style="padding:18px;">No records in selected date range.</td></tr>';
  } else {
    const todayIso = getTodayIstIso();
    myHistoryBody.innerHTML = filteredDays
      .map((d) => {
        const dt = new Date(d.date + 'T00:00:00');
        const dateLabel = dt.toLocaleDateString('en-IN', {
          day: '2-digit',
          month: 'short',
          weekday: 'short',
        });
        const isPast = d.date < todayIso;
        const openTag = isPast
          ? '<span style="color:var(--danger);font-size:0.74rem;font-weight:700;">Missed Out</span>'
          : '<span style="color:var(--success);font-size:0.74rem;font-weight:600;">Active</span>';
        const sessions = d.sessions && d.sessions.length > 0 ? d.sessions : [];
        const multi = sessions.length > 1;
        const hasOpen = sessions.some((s) => !s.check_out);
        const inCol = multi
          ? sessions
              .map(
                (s, idx) =>
                  `<div style="white-space:nowrap;line-height:1.6;"><span style="color:var(--text-muted);font-size:0.72rem;font-weight:700;">S${idx + 1}:</span> <span style="color:var(--success);font-weight:600;">${formatTimeShort(s.check_in)}</span></div>`
              )
              .join('')
          : `<span style="color:var(--success);font-weight:600;white-space:nowrap;">${formatTimeShort(d.check_in)}</span>`;
        const outCol = multi
          ? sessions
              .map(
                (s, idx) =>
                  `<div style="white-space:nowrap;line-height:1.6;"><span style="color:var(--text-muted);font-size:0.72rem;font-weight:700;">S${idx + 1}:</span> ${
                    s.check_out
                      ? `<span style="color:var(--warning);font-weight:600;">${formatTimeShort(s.check_out)}</span>`
                      : openTag
                  }</div>`
              )
              .join('')
          : hasOpen
            ? openTag
            : `<span style="color:var(--warning);font-weight:600;white-space:nowrap;">${formatTimeShort(d.check_out)}</span>`;
        if (d.holiday_status === 'PAID_LEAVE' && (!d.scan_count || d.scan_count === 0)) {
          return `
            <tr>
              <td style="font-weight:600;vertical-align:top;white-space:nowrap;">${dateLabel}</td>
              <td colspan="2" style="vertical-align:top;"><span class="pill pill-primary" style="font-size:0.74rem;">Paid Leave</span></td>
              <td style="font-weight:700;color:var(--primary);vertical-align:top;white-space:nowrap;">${d.shift_hours || 8} hr (Paid Leave)</td>
            </tr>
          `;
        }
        if (d.holiday_status === 'SANDWICH' && (!d.scan_count || d.scan_count === 0)) {
          return `
            <tr>
              <td style="font-weight:600;vertical-align:top;white-space:nowrap;">${dateLabel}</td>
              <td colspan="2" style="vertical-align:top;"><span class="pill pill-warning" style="font-size:0.74rem;">Sandwich Leave</span></td>
              <td style="font-weight:700;color:var(--danger);vertical-align:top;white-space:nowrap;">0 hr (Cancelled)</td>
            </tr>
          `;
        }

        const totalCol = multi
          ? sessions
              .map(
                (s) =>
                  `<div style="white-space:nowrap;line-height:1.6;color:var(--text-muted);font-weight:600;font-size:0.8rem;">${
                    s.check_out
                      ? formatDuration(s.duration_minutes)
                      : s.missed_out
                        ? `<span style="color:var(--danger);font-size:0.74rem;font-weight:700;">${formatDuration(s.duration_minutes)} (Missed)</span>`
                        : '<span style="color:var(--success);font-size:0.74rem;">Active</span>'
                  }</div>`
              )
              .join('') +
            `<div style="margin-top:4px;padding-top:4px;border-top:1px solid var(--border);font-weight:700;color:var(--primary);white-space:nowrap;">${
              d.holiday_status === 'HOLIDAY_WORKED'
                ? `${d.shift_hours || 8} hr Paid Leave + ${formatDuration(d.duration_minutes)}`
                : `${formatDuration(d.duration_minutes)} total`
            }</div>`
          : d.holiday_status === 'HOLIDAY_WORKED'
            ? `<span style="font-weight:700;color:var(--success);font-size:0.8rem;white-space:nowrap;">${d.shift_hours || 8} hr Paid Leave + ${formatDuration(d.duration_minutes)}</span>`
            : hasOpen && isPast
              ? `<span style="color:var(--danger);font-weight:700;font-size:0.82rem;white-space:nowrap;">${formatDuration(d.duration_minutes)} (Missed)</span>`
              : `<span style="font-weight:700;white-space:nowrap;">${formatDuration(d.duration_minutes)}</span>`;
        return `
          <tr>
            <td style="font-weight:600;vertical-align:top;white-space:nowrap;">${dateLabel}</td>
            <td style="vertical-align:top;">${inCol}</td>
            <td style="vertical-align:top;">${outCol}</td>
            <td style="vertical-align:top;">${totalCol}</td>
          </tr>
        `;
      })
      .join('');
  }
  myHistoryCard.classList.remove('hidden');
}

async function loadMyHistory(mobile) {
  if (!mobile || !myHistoryCard) return;
  try {
    const pinVal = pinInput ? pinInput.value.trim() : '';
    const headers = pinVal ? { 'x-employee-pin': pinVal } : {};
    const res = await fetch(`/api/employees/history/${encodeURIComponent(mobile)}`, { headers });
    if (!res.ok) {
      myHistoryCard.classList.add('hidden');
      return;
    }
    lastMyHistoryData = await res.json();
    renderMyHistory();
  } catch (_) {
    myHistoryCard.classList.add('hidden');
  }
}

// Mobile Lookup
async function lookupEmployee(rawMobile) {
  const digits = String(rawMobile || '').replace(/\D/g, '');
  empError.classList.add('hidden');
  empPreview.classList.add('hidden');
  if (myHistoryCard) myHistoryCard.classList.add('hidden');
  state.employee = null;

  if (digits.length < 10) {
    if (digits.length > 0) {
      empError.textContent = 'Please enter a complete 10-digit mobile number.';
      empError.classList.remove('hidden');
    }
    return;
  }

  try {
    const pinVal = pinInput ? pinInput.value.trim() : '';
    if (state.config && state.config.require_pin && !pinVal) {
      empError.textContent = 'Please enter your PIN / Password to log in and view your data.';
      empError.classList.remove('hidden');
      if (pinInput) pinInput.focus();
      return;
    }
    if (lookupBtn) {
      lookupBtn.disabled = true;
      lookupBtn.textContent = 'Logging in...';
    }
    const headers = pinVal ? { 'x-employee-pin': pinVal } : {};
    const res = await fetchGetWithRetry(`/api/employees/lookup/${encodeURIComponent(digits)}`, { headers });
    const data = await res.json();
    if (!res.ok) {
      // Clear saved credentials if PIN was changed or employee was deactivated/deleted
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        try {
          localStorage.removeItem('attendflow_emp_session');
          sessionStorage.removeItem('attendflow_emp_session');
          localStorage.removeItem('attendflow_emp_pin');
        } catch (_) {}
      }
      empError.textContent = data.error || 'Employee not found.';
      empError.classList.remove('hidden');
      return;
    }

    state.employee = data.employee;
    empAvatar.textContent = data.employee.name.charAt(0).toUpperCase();
    empName.textContent = data.employee.name;
    empMeta.textContent = `${data.employee.employee_code} • ${data.employee.department} • ${data.employee.mobile}`;

    const todayRecs = data.today_records || []; // newest first
    const lastScan = todayRecs[0] || null;
    const sessionCount = todayRecs.filter((r) => r.type === 'IN').length;

    if (!lastScan || lastScan.type === 'OUT') {
      // Ready for Check-In (new session)
      typeInBtn.disabled = false;
      typeOutBtn.disabled = true;
      setAttendanceType('IN');
      submitAttendanceBtn.disabled = false;
      submitAttendanceBtn.textContent = sessionCount > 0 ? `Submit Check-In (Session ${sessionCount + 1})` : 'Submit Check-In';
      empTodayStatus.textContent = lastScan
        ? `Today: ${sessionCount} session(s) • Last Out at ${formatTimeShort(lastScan.created_at)}`
        : 'Today: Not checked in yet';
    } else {
      // Currently checked in -> ready for Check-Out
      typeInBtn.disabled = true;
      typeOutBtn.disabled = false;
      setAttendanceType('OUT');
      submitAttendanceBtn.disabled = false;
      submitAttendanceBtn.textContent = `Submit Check-Out (Session ${sessionCount})`;
      empTodayStatus.textContent = `Today: In at ${formatTimeShort(lastScan.created_at)} (Session ${sessionCount})`;
    }

    if (data.require_pin) {
      pinWrapper.classList.remove('hidden');
    } else {
      pinWrapper.classList.add('hidden');
    }
    empPreview.classList.remove('hidden');
    // Save mobile number & password in localStorage so employee only needs to tap Login (auto-logout still applies)
    try {
      localStorage.setItem('attendflow_emp_mobile', data.employee.mobile);
      if (pinVal) {
        localStorage.setItem('attendflow_emp_pin', pinVal);
      }
      localStorage.removeItem('attendflow_emp_session');
      sessionStorage.removeItem('attendflow_emp_session');
    } catch (_) {}
    loadMyHistory(data.employee.mobile);
    loadMyAdvances(data.employee.mobile);
    if (typeof resetEmpIdleTimer === 'function') resetEmpIdleTimer(true);
  } catch (err) {
    empError.textContent = 'Network error while checking mobile number.';
    empError.classList.remove('hidden');
  } finally {
    if (lookupBtn) {
      lookupBtn.disabled = false;
      lookupBtn.textContent = 'Login';
    }
  }
}

mobileInput.addEventListener('input', () => {
  mobileInput.value = mobileInput.value.replace(/\D/g, '').slice(0, 10);
  if (mobileInput.value.length < 10) {
    state.employee = null;
    empPreview.classList.add('hidden');
    empError.classList.add('hidden');
    if (myHistoryCard) myHistoryCard.classList.add('hidden');
  }
});

if (pinInput) {
  pinInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      lookupEmployee(mobileInput.value);
    }
  });
}

if (empLogoutBtn) {
  empLogoutBtn.addEventListener('click', () => {
    state.employee = null;
    try {
      localStorage.removeItem('attendflow_emp_mobile');
      localStorage.removeItem('attendflow_emp_pin');
      localStorage.removeItem('attendflow_emp_session');
      sessionStorage.removeItem('attendflow_emp_session');
    } catch (_) {}
    mobileInput.value = '';
    if (pinInput) pinInput.value = '';
    empPreview.classList.add('hidden');
    empError.classList.add('hidden');
    if (myHistoryCard) myHistoryCard.classList.add('hidden');
    if (myAdvancePanel) myAdvancePanel.classList.add('hidden');
    if (empDueBadge) empDueBadge.textContent = '₹0';
    typeInBtn.disabled = false;
    typeOutBtn.disabled = false;
    submitAttendanceBtn.disabled = false;
    submitAttendanceBtn.textContent = 'Submit Attendance';
    submitMessage.innerHTML = '';
    mobileInput.focus();
  });
}

lookupBtn.addEventListener('click', () => lookupEmployee(mobileInput.value));

// Location / Geofencing
function evaluateLocation(lat, lng, accuracy) {
  if (!state.config) return;
  const dist = window.calcDistanceMeters(lat, lng, state.config.office_lat, state.config.office_lng);
  const max = state.config.allowed_radius_meters;
  state.location = { lat, lng, accuracy: Math.round(accuracy || 0), distance: dist };

  locationBox.classList.remove('ok', 'bad');
  if (dist <= max) {
    locationBox.classList.add('ok');
    locationStatus.textContent = `Within range (${dist}m away)`;
    locationStatus.style.color = 'var(--success)';
    locationDetail.textContent = `Inside ${state.config.office_name} radius (max ${max}m) • GPS ±${Math.round(accuracy || 0)}m`;
  } else {
    locationBox.classList.add('bad');
    locationStatus.textContent = `Too far (${dist}m away — blocked)`;
    locationStatus.style.color = 'var(--danger)';
    locationDetail.textContent = `Must be within ${max}m of ${state.config.office_name} to mark attendance.`;
  }
}

function requestLocation() {
  if (!navigator.geolocation) {
    locationStatus.textContent = 'Geolocation not supported by this browser';
    locationBox.classList.add('bad');
    return;
  }
  getLocationBtn.disabled = true;
  getLocationBtn.textContent = 'Locating...';
  locationStatus.textContent = 'Fetching GPS location...';
  locationStatus.style.color = 'var(--text)';
  locationBox.classList.remove('ok', 'bad');

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      getLocationBtn.disabled = false;
      getLocationBtn.textContent = 'Refresh';
      evaluateLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
    },
    (err) => {
      getLocationBtn.disabled = false;
      getLocationBtn.textContent = 'Retry';
      locationBox.classList.add('bad');
      locationStatus.style.color = 'var(--danger)';
      locationStatus.textContent = 'Could not get GPS location';
      locationDetail.textContent =
        err.code === 1
          ? 'Location permission denied. Please allow GPS access in your browser.'
          : 'Unable to determine your location. Check GPS/location settings.';
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
  );
}

getLocationBtn.addEventListener('click', requestLocation);

// Camera capture + Eye-blink auto-capture (MediaPipe FaceLandmarker)
function stopBlinkDetection() {
  if (blinkLoopId) {
    cancelAnimationFrame(blinkLoopId);
    blinkLoopId = null;
  }
  eyesWereClosed = false;
  if (blinkBadge) blinkBadge.classList.add('hidden');
}

async function initBlinkDetector() {
  if (faceLandmarker) return faceLandmarker;
  if (blinkInitPromise) return blinkInitPromise;
  blinkInitPromise = (async () => {
    const vision = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs');
    const filesetResolver = await vision.FilesetResolver.forVisionTasks(
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
    );
    faceLandmarker = await vision.FaceLandmarker.createFromOptions(filesetResolver, {
      baseOptions: {
        modelAssetPath:
          'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
        delegate: 'GPU',
      },
      outputFaceBlendshapes: true,
      runningMode: 'VIDEO',
      numFaces: 1,
    });
    return faceLandmarker;
  })().catch(async (err) => {
    console.warn('GPU FaceLandmarker failed, trying CPU fallback:', err);
    try {
      const vision = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs');
      const filesetResolver = await vision.FilesetResolver.forVisionTasks(
        'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
      );
      faceLandmarker = await vision.FaceLandmarker.createFromOptions(filesetResolver, {
        baseOptions: {
          modelAssetPath:
            'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
          delegate: 'CPU',
        },
        outputFaceBlendshapes: true,
        runningMode: 'VIDEO',
        numFaces: 1,
      });
      return faceLandmarker;
    } catch (cpuErr) {
      blinkInitPromise = null;
      throw cpuErr;
    }
  });
  return blinkInitPromise;
}

async function startBlinkLoop() {
  if (!blinkToggle || !blinkToggle.checked) return;
  blinkBadge.textContent = 'Loading eye-blink detector...';
  blinkBadge.style.background = 'rgba(15,23,42,0.82)';
  blinkBadge.classList.remove('hidden');

  try {
    await initBlinkDetector();
  } catch (_) {
    if (state.stream) {
      blinkBadge.textContent = 'Blink AI unavailable — click manually';
    }
    return;
  }

  if (!state.stream) return;
  blinkBadge.textContent = 'Look at camera & blink to capture';

  const detect = () => {
    if (!state.stream || !blinkToggle.checked) {
      stopBlinkDetection();
      return;
    }
    if (cameraVideo.readyState >= 2 && cameraVideo.currentTime !== lastVideoTime) {
      lastVideoTime = cameraVideo.currentTime;
      const result = faceLandmarker.detectForVideo(cameraVideo, performance.now());
      if (result && result.faceBlendshapes && result.faceBlendshapes.length > 0) {
        const categories = result.faceBlendshapes[0].categories;
        const left = categories.find((c) => c.categoryName === 'eyeBlinkLeft')?.score || 0;
        const right = categories.find((c) => c.categoryName === 'eyeBlinkRight')?.score || 0;
        const avgBlink = (left + right) / 2;

        if (avgBlink > 0.38) {
          eyesWereClosed = true;
          blinkBadge.textContent = 'Blink detected! Hold...';
          blinkBadge.style.background = 'rgba(5,150,105,0.9)';
        } else if (eyesWereClosed && avgBlink < 0.22) {
          eyesWereClosed = false;
          blinkBadge.textContent = 'Photo captured!';
          window.showToast('Eye blink detected — selfie captured!', 'success');
          capturePhoto();
          return;
        } else {
          blinkBadge.textContent = 'Blink your eyes to auto-capture';
          blinkBadge.style.background = 'rgba(15,23,42,0.82)';
        }
      } else {
        eyesWereClosed = false;
        blinkBadge.textContent = 'Show your face in the frame';
        blinkBadge.style.background = 'rgba(217,119,6,0.9)';
      }
    }
    blinkLoopId = requestAnimationFrame(detect);
  };
  blinkLoopId = requestAnimationFrame(detect);
}

if (blinkToggle) {
  blinkToggle.addEventListener('change', () => {
    if (state.stream) {
      if (blinkToggle.checked) {
        startBlinkLoop();
      } else {
        stopBlinkDetection();
      }
    }
  });
}

function stopCamera() {
  stopBlinkDetection();
  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
  }
  cameraVideo.srcObject = null;
}

async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    window.showToast('Camera API unavailable. Live camera is required for attendance.', 'error');
    return;
  }
  try {
    stopCamera();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    state.stream = stream;
    cameraVideo.srcObject = stream;
    cameraVideo.classList.remove('hidden');
    photoPreview.classList.add('hidden');
    cameraPlaceholder.classList.add('hidden');
    startCameraBtn.classList.add('hidden');
    captureBtn.classList.remove('hidden');
    retakeBtn.classList.add('hidden');
    startBlinkLoop();
  } catch (err) {
    window.showToast('Camera permission denied. Please allow camera access for live selfie.', 'error');
  }
}

function capturePhoto() {
  if (!cameraVideo.videoWidth) return;
  // Compact selfie compression (~10-25 KB per photo) to save Supabase storage
  const maxW = 400;
  const scale = Math.min(1, maxW / cameraVideo.videoWidth);
  cameraCanvas.width = Math.round(cameraVideo.videoWidth * scale);
  cameraCanvas.height = Math.round(cameraVideo.videoHeight * scale);
  const ctx = cameraCanvas.getContext('2d');
  // Mirror horizontally to match preview
  ctx.translate(cameraCanvas.width, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(cameraVideo, 0, 0, cameraCanvas.width, cameraCanvas.height);

  // Start at 0.6 JPEG quality; drop to 0.45 if still above ~25 KB raw
  let dataUrl = cameraCanvas.toDataURL('image/jpeg', 0.6);
  if (dataUrl.length > 36000) {
    dataUrl = cameraCanvas.toDataURL('image/jpeg', 0.45);
  }
  state.photoData = dataUrl;
  photoPreview.src = state.photoData;
  photoPreview.classList.remove('hidden');
  cameraVideo.classList.add('hidden');
  stopCamera();

  captureBtn.classList.add('hidden');
  retakeBtn.classList.remove('hidden');
  startCameraBtn.classList.add('hidden');
}

function retakePhoto() {
  state.photoData = null;
  photoPreview.classList.add('hidden');
  retakeBtn.classList.add('hidden');
  startCamera();
}

startCameraBtn.addEventListener('click', startCamera);
captureBtn.addEventListener('click', capturePhoto);
retakeBtn.addEventListener('click', retakePhoto);

// Check-In / Check-Out Toggle
function setAttendanceType(type) {
  state.type = type === 'OUT' ? 'OUT' : 'IN';
  typeInBtn.classList.toggle('active-in', state.type === 'IN');
  typeOutBtn.classList.toggle('active-out', state.type === 'OUT');
}

typeInBtn.addEventListener('click', () => setAttendanceType('IN'));
typeOutBtn.addEventListener('click', () => setAttendanceType('OUT'));

// Submit Attendance
submitAttendanceBtn.addEventListener('click', async () => {
  submitMessage.innerHTML = '';

  if (!state.employee) {
    window.showToast('Please enter a valid registered mobile number first.', 'error');
    mobileInput.focus();
    return;
  }
  if (!state.location) {
    window.showToast('Please verify your GPS location first.', 'error');
    return;
  }
  if (state.config && state.location.distance > state.config.allowed_radius_meters) {
    window.showToast(
      `Too far from ${state.config.office_name} (${state.location.distance}m away). Attendance blocked!`,
      'error'
    );
    return;
  }
  if (!state.photoData) {
    window.showToast('Please click a live selfie photo first.', 'error');
    return;
  }

  submitAttendanceBtn.disabled = true;
  submitAttendanceBtn.textContent = 'Verifying GPS...';

  // Always fetch fresh GPS right before submitting so stale office location cannot be reused from home
  if (navigator.geolocation) {
    try {
      const freshPos = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 12000,
          maximumAge: 0,
        });
      });
      evaluateLocation(freshPos.coords.latitude, freshPos.coords.longitude, freshPos.coords.accuracy);
      if (state.config && state.location.distance > state.config.allowed_radius_meters) {
        window.showToast(
          `Too far from ${state.config.office_name} (${state.location.distance}m away). Attendance blocked!`,
          'error'
        );
        submitAttendanceBtn.disabled = false;
        submitAttendanceBtn.textContent = state.type === 'OUT' ? 'Submit Check-Out' : 'Submit Check-In';
        return;
      }
    } catch (_) {
      window.showToast('Unable to verify live GPS location. Please enable GPS and try again.', 'error');
      submitAttendanceBtn.disabled = false;
      submitAttendanceBtn.textContent = state.type === 'OUT' ? 'Submit Check-Out' : 'Submit Check-In';
      return;
    }
  }

  submitAttendanceBtn.textContent = 'Submitting...';

  try {
    const res = await fetch('/api/attendance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mobile: state.employee.mobile,
        type: state.type,
        note: noteInput.value.trim(),
        pin: pinInput.value.trim(),
        photo: state.photoData,
        latitude: state.location.lat,
        longitude: state.location.lng,
        accuracy: state.location.accuracy,
      }),
    });
    const data = await res.json();

    if (!res.ok) {
      submitMessage.innerHTML = `<div class="emp-error">${escapeHtml(data.error || 'Failed to mark attendance.')}</div>`;
      window.showToast(data.error || 'Failed to mark attendance.', 'error');
      submitAttendanceBtn.disabled = false;
      submitAttendanceBtn.textContent = state.type === 'OUT' ? 'Submit Check-Out' : 'Submit Check-In';
    } else {
      const timeStr = new Date(data.record.created_at).toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });
      submitMessage.innerHTML = `
        <div class="emp-preview" style="margin-top:0;">
          <div class="emp-avatar">&#10003;</div>
          <div>
            <div class="emp-info-name">${escapeHtml(data.message)}</div>
            <div class="emp-info-sub">${data.record.type === 'IN' ? 'Check-In' : 'Check-Out'} at ${escapeHtml(timeStr)} • ${escapeHtml(data.record.distance_meters)}m from office</div>
          </div>
        </div>
      `;
      window.showToast(data.message, 'success');

      // Reset photo & note (keep user logged in so they immediately see their updated history)
      state.photoData = null;
      noteInput.value = '';
      photoPreview.classList.add('hidden');
      cameraPlaceholder.classList.remove('hidden');
      retakeBtn.classList.add('hidden');
      startCameraBtn.classList.remove('hidden');
      lookupEmployee(state.employee.mobile);
    }
  } catch (err) {
    window.showToast('Network error while submitting attendance.', 'error');
    submitAttendanceBtn.disabled = false;
    submitAttendanceBtn.textContent = 'Submit Attendance';
  }
});

// Show/Hide PIN & Password clean SVG eye toggle
document.querySelectorAll('[data-toggle-pwd]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = document.getElementById(btn.dataset.togglePwd);
    if (!input) return;
    const isHidden = input.type === 'password';
    input.type = isHidden ? 'text' : 'password';
    const eye = btn.querySelector('.icon-eye');
    const eyeOff = btn.querySelector('.icon-eye-off');
    if (eye && eyeOff) {
      eye.classList.toggle('hidden', isHidden);
      eyeOff.classList.toggle('hidden', !isHidden);
    }
  });
});

// 15-minute inactivity auto-logout for employees (wall-clock safe even on locked phones / background tabs)
const EMP_IDLE_MS = 15 * 60 * 1000;
let empIdleTimer = null;
let empLastActivityAt = 0;

function clearEmployeeSessionOnIdle() {
  if (!state.employee) return;
  state.employee = null;
  state.location = null;
  state.photoData = null;
  empLastActivityAt = 0;
  if (empIdleTimer) {
    clearTimeout(empIdleTimer);
    empIdleTimer = null;
  }
  stopCamera();
  empPreview.classList.add('hidden');
  empError.classList.add('hidden');
  if (myHistoryCard) myHistoryCard.classList.add('hidden');
  if (myAdvancePanel) myAdvancePanel.classList.add('hidden');
  if (empDueBadge) empDueBadge.textContent = '₹0';
  locationBox.classList.remove('ok', 'bad');
  locationStatus.textContent = 'Session expired';
  locationDetail.textContent = 'Please log in again and refresh GPS.';
  submitMessage.innerHTML = '';
  window.showToast('Logged out after 15 minutes of inactivity. Please log in again.', 'error');
}

function checkEmpIdleExpired() {
  if (state.employee && empLastActivityAt && Date.now() - empLastActivityAt >= EMP_IDLE_MS) {
    clearEmployeeSessionOnIdle();
    return true;
  }
  return false;
}

function resetEmpIdleTimer(isLogin) {
  if (!state.employee) return;
  if (!isLogin && checkEmpIdleExpired()) return;
  empLastActivityAt = Date.now();
  if (empIdleTimer) clearTimeout(empIdleTimer);
  empIdleTimer = setTimeout(clearEmployeeSessionOnIdle, EMP_IDLE_MS);
}

['click', 'keydown', 'touchstart', 'scroll'].forEach((evt) => {
  window.addEventListener(evt, () => resetEmpIdleTimer(false), { passive: true });
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkEmpIdleExpired();
});

setInterval(checkEmpIdleExpired, 30000);

// PWA Install Prompt button
let deferredInstallPrompt = null;
const installAppBanner = document.getElementById('installAppBanner');
const installAppBtn = document.getElementById('installAppBtn');

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  if (installAppBanner) installAppBanner.classList.remove('hidden');
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  if (installAppBanner) installAppBanner.classList.add('hidden');
});

if (installAppBtn) {
  installAppBtn.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    if (outcome === 'accepted' && installAppBanner) {
      installAppBanner.classList.add('hidden');
    }
  });
}

// Initialize on load (prefill saved mobile & password; employee still taps Login & Show My Data)
loadPublicConfig().then(() => {
  try {
    // Wipe any legacy saved session immediately
    localStorage.removeItem('attendflow_emp_session');
    sessionStorage.removeItem('attendflow_emp_session');
    const savedMobile = localStorage.getItem('attendflow_emp_mobile') || '';
    const savedPin = localStorage.getItem('attendflow_emp_pin') || '';
    if (savedMobile && /^\d{10}$/.test(savedMobile)) {
      mobileInput.value = savedMobile;
      if (pinInput) {
        pinInput.value = savedPin;
        if (!savedPin) pinInput.focus();
      }
    }
  } catch (_) {}
});
