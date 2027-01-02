'use strict';

(function () {
  const TOKEN_KEY = 'attendflow_admin_token';
  const ADMIN_USER_KEY = 'attendflow_admin_username';
  const IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes inactivity auto-logout

  // Keep admin token in memory ONLY so page refresh always requires password again
  let adminToken = '';
  let idleTimer = null;

  const adminLoginWrapper = document.getElementById('adminLoginWrapper');
  const adminDashboard = document.getElementById('adminDashboard');
  const adminLoginForm = document.getElementById('adminLoginForm');
  const adminUsername = document.getElementById('adminUsername');
  const adminPassword = document.getElementById('adminPassword');
  const loginError = document.getElementById('loginError');
  const adminWelcome = document.getElementById('adminWelcome');
  const logoutBtn = document.getElementById('logoutBtn');
  const refreshAdminBtn = document.getElementById('refreshAdminBtn');

  // KPIs
  const kpiEmployees = document.getElementById('kpiEmployees');
  const kpiPresent = document.getElementById('kpiPresent');
  const kpiScans = document.getElementById('kpiScans');
  const kpiAbsent = document.getElementById('kpiAbsent');
  const kpiTotalRecords = document.getElementById('kpiTotalRecords');
  const kpiRetention = document.getElementById('kpiRetention');

  // Logs
  const filterSearch = document.getElementById('filterSearch');
  const filterFrom = document.getElementById('filterFrom');
  const filterTo = document.getElementById('filterTo');
  const filterType = document.getElementById('filterType');
  const applyFilterBtn = document.getElementById('applyFilterBtn');
  const exportCsvBtn = document.getElementById('exportCsvBtn');
  const attendanceTableBody = document.getElementById('attendanceTableBody');

  // Daily Report (All Employees for a single date)
  const dailyReportDate = document.getElementById('dailyReportDate');
  const loadDailyReportBtn = document.getElementById('loadDailyReportBtn');
  const dailyTodayBtn = document.getElementById('dailyTodayBtn');
  const dailySummaryBar = document.getElementById('dailySummaryBar');
  const dailyTableBody = document.getElementById('dailyTableBody');

  function getTodayIST() {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  }

  function setDailyToday() {
    if (!dailyReportDate) return;
    dailyReportDate.value = getTodayIST();
  }
  setDailyToday();

  async function loadDailyReport() {
    if (!dailyTableBody) return;
    if (dailyReportDate && !dailyReportDate.value) setDailyToday();
    const dateVal = dailyReportDate ? dailyReportDate.value : '';
    try {
      const res = await apiFetch(`/api/admin/daily-report?date=${encodeURIComponent(dateVal)}`);
      const data = await res.json();
      if (!res.ok) {
        window.showToast(data.error || 'Could not load daily report.', 'error');
        return;
      }
      const s = data.summary || {};
      if (dailySummaryBar) {
        dailySummaryBar.innerHTML =
          `<span class="pill pill-success">Present: ${s.present || 0}</span>` +
          `<span class="pill pill-danger">Absent: ${s.absent || 0}</span>` +
          `<span class="pill pill-primary">Paid Leave: ${s.paid_leave || 0}</span>` +
          (s.active ? `<span class="pill" style="background:#ecfdf5;color:#059669;">Still In: ${s.active}</span>` : '') +
          (s.missed_out ? `<span class="pill pill-warning">Missed Out: ${s.missed_out}</span>` : '');
      }

      const todayIso = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
      const isPast = data.date < todayIso;
      const isFuture = data.date > todayIso;

      dailyTableBody.innerHTML = (data.rows || [])
        .map((r) => {
          const sessions = r.sessions || [];
          const hasOpen = r.has_open;
          const openTag = isPast
            ? '<span style="color:var(--danger);font-size:0.74rem;font-weight:700;">Missed Out</span>'
            : '<span style="color:var(--success);font-size:0.74rem;font-weight:600;">Active</span>';

          let badge = '<span class="pill" style="background:var(--bg);color:var(--text-muted);">Upcoming</span>';
          if (r.holiday_status === 'PAID_LEAVE') badge = '<span class="pill pill-primary">Paid Leave</span>';
          else if (r.holiday_status === 'PAID_LEAVE_UPCOMING') badge = '<span class="pill pill-primary" style="opacity:0.75;">Paid Leave</span>';
          else if (r.holiday_status === 'SANDWICH') badge = '<span class="pill pill-warning">Sandwich Leave</span>';
          else if (r.holiday_status === 'SANDWICH_WORKED') badge = '<span class="pill pill-warning">Sandwich (Work Only)</span>';
          else if (r.holiday_status === 'HOLIDAY_WORKED') badge = '<span class="pill pill-success">Holiday + Work</span>';
          else if (r.status === 'PRESENT') {
            badge = hasOpen && isPast
              ? '<span class="pill pill-warning">Missed Out</span>'
              : '<span class="pill pill-success">Present</span>';
          } else if (r.status === 'ABSENT') badge = '<span class="pill pill-danger">Absent</span>';

          if (r.holiday_status === 'PAID_LEAVE' && r.scan_count === 0) {
            return `<tr>
              <td><button type="button" data-daily-emp="${r.employee_id}" style="background:none;border:none;padding:0;color:var(--primary);font-weight:700;cursor:pointer;text-align:left;font-family:inherit;">${escapeHtml(r.name)}</button><div style="font-size:0.74rem;color:var(--text-muted);">${escapeHtml(r.employee_code)}</div></td>
              <td>${badge}</td><td>—</td><td>—</td>
              <td style="font-weight:700;color:var(--primary);white-space:nowrap;">${r.shift_hours} hr (Paid Leave)</td>
            </tr>`;
          }
          if (r.holiday_status === 'SANDWICH' && r.scan_count === 0) {
            const markBtn = !isFuture
              ? `<div class="edit-action-wrap" style="margin-top:4px;"><button type="button" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.72rem;" data-daily-mark="${data.date}" data-emp-id="${r.employee_id}" data-emp-name="${escapeHtml(r.name)}">+ Mark Present</button></div>`
              : '';
            return `<tr>
              <td><button type="button" data-daily-emp="${r.employee_id}" style="background:none;border:none;padding:0;color:var(--primary);font-weight:700;cursor:pointer;text-align:left;font-family:inherit;">${escapeHtml(r.name)}</button><div style="font-size:0.74rem;color:var(--text-muted);">${escapeHtml(r.employee_code)}</div></td>
              <td>${badge}</td><td>—</td><td>—</td>
              <td style="font-weight:700;color:var(--danger);white-space:nowrap;">0 hr (Cancelled)${markBtn}</td>
            </tr>`;
          }

          const multi = sessions.length > 1;
          const inCol = multi
            ? sessions.map((s, idx) => `<div style="white-space:nowrap;line-height:1.5;"><span style="color:var(--text-muted);font-size:0.72rem;font-weight:700;">S${idx + 1}:</span> <span style="color:var(--success);font-weight:600;">${fmtTime(s.check_in)}</span></div>`).join('')
            : `<span style="color:var(--success);font-weight:600;white-space:nowrap;">${fmtTime(r.check_in)}</span>`;
          const outCol = multi
            ? sessions.map((s, idx) => `<div style="white-space:nowrap;line-height:1.5;"><span style="color:var(--text-muted);font-size:0.72rem;font-weight:700;">S${idx + 1}:</span> ${s.check_out ? `<span style="color:var(--warning);font-weight:600;">${fmtTime(s.check_out)}</span>` : openTag}</div>`).join('')
            : hasOpen ? openTag : `<span style="color:var(--warning);font-weight:600;white-space:nowrap;">${fmtTime(r.check_out)}</span>`;

          const prefillIn = r.check_in
            ? new Date(r.check_in).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
            : '09:30';
          const prefillOut = r.check_out
            ? new Date(r.check_out).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
            : '18:00';
          const sessionsPayload = sessions.length > 0
            ? sessions.map((s) => ({
                in_time: s.check_in
                  ? new Date(s.check_in).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
                  : '09:30',
                out_time: s.check_out
                  ? new Date(s.check_out).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
                  : '18:00',
              }))
            : [{ in_time: prefillIn, out_time: prefillOut }];
          const manualBtn = r.status === 'PRESENT'
            ? hasOpen
              ? `<div class="edit-action-wrap" style="margin-top:4px;"><button type="button" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.72rem;" data-daily-out="${data.date}" data-emp-id="${r.employee_id}" data-emp-name="${escapeHtml(r.name)}" data-out-time="${prefillOut}" data-mode="add">+ Mark Out</button></div>`
              : `<div class="edit-action-wrap" style="margin-top:4px;"><button type="button" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.72rem;" data-daily-mark="${data.date}" data-emp-id="${r.employee_id}" data-emp-name="${escapeHtml(r.name)}" data-sessions="${escapeHtml(JSON.stringify(sessionsPayload))}" data-mode="edit">Edit</button></div>`
            : (r.status === 'ABSENT' && !isFuture)
              ? `<div class="edit-action-wrap" style="margin-top:4px;"><button type="button" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.72rem;" data-daily-mark="${data.date}" data-emp-id="${r.employee_id}" data-emp-name="${escapeHtml(r.name)}" data-mode="add">+ Mark Present</button></div>`
              : '';

          const totalCol = multi
            ? sessions.map((s) => `<div style="white-space:nowrap;line-height:1.5;color:var(--text-muted);font-size:0.78rem;">${s.check_out ? fmtDuration(s.duration_minutes) : s.missed_out ? `<span style="color:var(--danger);font-weight:700;">${fmtDuration(s.duration_minutes)} (Missed)</span>` : '<span style="color:var(--success);">Active</span>'}</div>`).join('') +
              `<div style="margin-top:4px;padding-top:4px;border-top:1px solid var(--border);font-weight:700;color:var(--primary);white-space:nowrap;">${r.holiday_status === 'HOLIDAY_WORKED' ? `${r.shift_hours} hr Paid Leave + ${fmtDuration(r.duration_minutes)}` : `${fmtDuration(r.duration_minutes)} total`}</div>${manualBtn}`
            : r.holiday_status === 'HOLIDAY_WORKED'
              ? `<span style="font-weight:700;color:var(--success);white-space:nowrap;">${r.shift_hours} hr Paid Leave + ${fmtDuration(r.duration_minutes)}</span>${manualBtn}`
              : hasOpen && isPast
                ? `<span style="color:var(--danger);font-weight:700;white-space:nowrap;">${fmtDuration(r.duration_minutes)} (Missed)</span>${manualBtn}`
                : `<span style="font-weight:700;white-space:nowrap;">${fmtDuration(r.duration_minutes)}</span>${manualBtn}`;

          return `<tr>
            <td style="vertical-align:top;"><button type="button" data-daily-emp="${r.employee_id}" style="background:none;border:none;padding:0;color:var(--primary);font-weight:700;cursor:pointer;text-align:left;font-family:inherit;">${escapeHtml(r.name)}</button><div style="font-size:0.74rem;color:var(--text-muted);">${escapeHtml(r.employee_code)}</div></td>
            <td style="vertical-align:top;">${badge}</td>
            <td style="vertical-align:top;">${inCol}</td>
            <td style="vertical-align:top;">${outCol}</td>
            <td style="vertical-align:top;">${totalCol}</td>
          </tr>`;
        })
        .join('');

      dailyTableBody.querySelectorAll('[data-daily-emp]').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (reportEmployeeSelect) reportEmployeeSelect.value = btn.dataset.dailyEmp;
          switchAdminTab('report');
          loadMonthlyReport(btn.dataset.dailyEmp);
        });
      });
      dailyTableBody.querySelectorAll('[data-daily-out]').forEach((btn) => {
        btn.addEventListener('click', () => {
          openManualOutModal(btn.dataset.empId, btn.dataset.empName, btn.dataset.dailyOut, btn.dataset.outTime, btn.dataset.mode);
        });
      });
      dailyTableBody.querySelectorAll('[data-daily-mark]').forEach((btn) => {
        btn.addEventListener('click', () => {
          let sess = null;
          if (btn.dataset.sessions) {
            try { sess = JSON.parse(btn.dataset.sessions); } catch (_) {}
          }
          openManualMarkModal(
            btn.dataset.empId,
            btn.dataset.empName,
            btn.dataset.dailyMark,
            btn.dataset.mode || 'add',
            sess
          );
        });
      });
    } catch (_) {
      window.showToast('Network error loading daily report.', 'error');
    }
  }

  if (loadDailyReportBtn) loadDailyReportBtn.addEventListener('click', loadDailyReport);
  if (dailyReportDate) dailyReportDate.addEventListener('change', loadDailyReport);
  if (dailyTodayBtn) {
    dailyTodayBtn.addEventListener('click', () => {
      setDailyToday();
      loadDailyReport();
    });
  }

  // Monthly Report
  const reportEmployeeSelect = document.getElementById('reportEmployeeSelect');
  const reportMonthInput = document.getElementById('reportMonthInput');
  const loadReportBtn = document.getElementById('loadReportBtn');
  const exportReportCsvBtn = document.getElementById('exportReportCsvBtn');
  const xlsxFromDate = document.getElementById('xlsxFromDate');
  const xlsxToDate = document.getElementById('xlsxToDate');
  const exportAllXlsxBtn = document.getElementById('exportAllXlsxBtn');
  const reportSummaryGrid = document.getElementById('reportSummaryGrid');

  if (xlsxFromDate && !xlsxFromDate.value) {
    const d = new Date();
    xlsxFromDate.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  }
  if (xlsxToDate && !xlsxToDate.value) {
    xlsxToDate.value = getTodayIST();
  }
  const repPresent = document.getElementById('repPresent');
  const repAbsent = document.getElementById('repAbsent');
  const repHours = document.getElementById('repHours');
  const reportTableBody = document.getElementById('reportTableBody');
  let lastReportData = null;

  // Set default month to current YYYY-MM
  if (reportMonthInput && !reportMonthInput.value) {
    const d = new Date();
    reportMonthInput.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  // Employees
  const addEmployeeBtn = document.getElementById('addEmployeeBtn');
  const employeesTableBody = document.getElementById('employeesTableBody');
  const empModal = document.getElementById('empModal');
  const empModalTitle = document.getElementById('empModalTitle');
  const closeEmpModal = document.getElementById('closeEmpModal');
  const cancelEmpModal = document.getElementById('cancelEmpModal');
  const empForm = document.getElementById('empForm');
  const empEditId = document.getElementById('empEditId');
  const empFormName = document.getElementById('empFormName');
  const empFormMobile = document.getElementById('empFormMobile');
  const empFormDept = document.getElementById('empFormDept');
  const empFormPin = document.getElementById('empFormPin');
  const empActiveField = document.getElementById('empActiveField');
  const empFormActive = document.getElementById('empFormActive');

  // Settings
  const retentionInfoText = document.getElementById('retentionInfoText');
  const runCleanupBtn = document.getElementById('runCleanupBtn');
  const useMyLocationBtn = document.getElementById('useMyLocationBtn');
  const settingsForm = document.getElementById('settingsForm');
  const settingOfficeName = document.getElementById('settingOfficeName');
  const settingRadius = document.getElementById('settingRadius');
  const settingLat = document.getElementById('settingLat');
  const settingLng = document.getElementById('settingLng');
  const settingRetention = document.getElementById('settingRetention');
  const settingRequirePin = document.getElementById('settingRequirePin');
  const passwordForm = document.getElementById('passwordForm');
  const currentPassword = document.getElementById('currentPassword');
  const newPassword = document.getElementById('newPassword');
  const officeQrImg = document.getElementById('officeQrImg');
  const qrTargetUrl = document.getElementById('qrTargetUrl');
  const updateQrBtn = document.getElementById('updateQrBtn');
  const printQrBtn = document.getElementById('printQrBtn');

  function refreshQrCode(urlOverride) {
    if (!officeQrImg || !qrTargetUrl) return;
    const saved = localStorage.getItem('attendflow_qr_url');
    const url = (urlOverride || qrTargetUrl.value.trim() || saved || window.location.origin).trim();
    qrTargetUrl.value = url;
    localStorage.setItem('attendflow_qr_url', url);
    officeQrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=8&data=${encodeURIComponent(url)}`;
  }

  if (updateQrBtn) {
    updateQrBtn.addEventListener('click', () => {
      refreshQrCode(qrTargetUrl.value.trim());
      window.showToast('QR Code updated!', 'success');
    });
  }

  if (printQrBtn) {
    printQrBtn.addEventListener('click', () => {
      const url = qrTargetUrl.value.trim() || window.location.origin;
      const qrSrc = `https://api.qrserver.com/v1/create-qr-code/?size=360x360&margin=12&data=${encodeURIComponent(url)}`;
      const win = window.open('', '_blank', 'width=520,height=640');
      if (!win) return window.showToast('Please allow popups to print.', 'error');
      win.document.write(`
        <html><head><title>Office Attendance QR Poster</title>
        <style>body{font-family:Arial,sans-serif;text-align:center;padding:40px 20px;color:#0f172a;}
        .box{border:3px solid #4f46e5;border-radius:18px;padding:28px;display:inline-block;max-width:420px;}
        h1{margin:0 0 6px;font-size:26px;}p{color:#475569;margin:0 0 20px;}
        .url{font-size:12px;color:#64748b;word-break:break-all;margin-top:14px;}</style></head>
        <body><div class="box"><h1>AttendFlow</h1><p>Scan to Mark Daily Attendance</p>
        <img src="${qrSrc}" width="300" height="300" />
        <div class="url">${escapeHtml(url)}</div></div>
        <script>window.onload=()=>window.print();<\/script></body></html>
      `);
      win.document.close();
    });
  }

  // Photo modal
  const photoModal = document.getElementById('photoModal');
  const photoModalTitle = document.getElementById('photoModalTitle');
  const photoModalImg = document.getElementById('photoModalImg');
  const photoModalMeta = document.getElementById('photoModalMeta');
  const closePhotoModal = document.getElementById('closePhotoModal');

  let employeesCache = [];

  function getToken() {
    return adminToken;
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  async function forceAdminLogout(reason) {
    clearIdleTimer();
    const oldToken = adminToken;
    adminToken = '';
    try {
      localStorage.removeItem(TOKEN_KEY);
    } catch (_) {}
    if (oldToken) {
      try {
        await fetch('/api/admin/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${oldToken}` },
        });
      } catch (_) {}
    }
    if (adminPassword) adminPassword.value = '';
    showLogin();
    if (reason) window.showToast(reason, 'info');
  }

  let adminLastActivityAt = 0;

  function checkAdminIdleExpired() {
    if (adminToken && adminLastActivityAt && Date.now() - adminLastActivityAt >= IDLE_TIMEOUT_MS) {
      adminLastActivityAt = 0;
      forceAdminLogout('Session timed out after 15 minutes of inactivity. Please sign in again.');
      return true;
    }
    return false;
  }

  function resetIdleTimer(isLogin) {
    if (!adminToken) return;
    const now = Date.now();
    // Throttle high-frequency desktop events (e.g. mousemove) so timer isn't reset hundreds of times/sec
    if (!isLogin && adminLastActivityAt && now - adminLastActivityAt < 5000) return;
    if (!isLogin && checkAdminIdleExpired()) return;
    adminLastActivityAt = now;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      adminLastActivityAt = 0;
      forceAdminLogout('Session timed out after 15 minutes of inactivity. Please sign in again.');
    }, IDLE_TIMEOUT_MS);
  }

  ['mousemove', 'mousedown', 'keydown', 'scroll', 'touchstart'].forEach((evt) => {
    document.addEventListener(evt, () => resetIdleTimer(false), { passive: true });
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkAdminIdleExpired();
  });

  setInterval(checkAdminIdleExpired, 30000);

  // Immediately clear any legacy stored admin token on page load (keep username only)
  try {
    localStorage.removeItem(TOKEN_KEY);
    const savedUser = localStorage.getItem(ADMIN_USER_KEY);
    if (savedUser && adminUsername) adminUsername.value = savedUser;
  } catch (_) {}

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function apiFetch(url, options = {}) {
    const token = getToken();
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, Object.assign({}, options, { headers }));
    if (res.status === 401 && !url.includes('/login')) {
      adminToken = '';
      clearIdleTimer();
      try {
        localStorage.removeItem(TOKEN_KEY);
      } catch (_) {}
      showLogin();
      throw new Error('Session expired');
    }
    return res;
  }

  function showLogin() {
    adminLoginWrapper.classList.remove('hidden');
    adminDashboard.classList.add('hidden');
    try {
      const savedUser = localStorage.getItem(ADMIN_USER_KEY);
      if (savedUser && adminUsername && !adminUsername.value) {
        adminUsername.value = savedUser;
      }
    } catch (_) {}
    if (adminPassword) adminPassword.value = '';
  }

  function showDashboard(username) {
    adminLoginWrapper.classList.add('hidden');
    adminDashboard.classList.remove('hidden');
    if (username) adminWelcome.textContent = `Signed in as ${username}`;
    resetIdleTimer(true);
    refreshAll();
  }

  window.initAdminView = async function () {
    const token = getToken();
    if (!token) {
      showLogin();
      return;
    }
    try {
      const res = await apiFetch('/api/admin/me');
      if (!res.ok) return showLogin();
      const data = await res.json();
      showDashboard(data.admin.username);
    } catch (_) {
      showLogin();
    }
  };

  // Login submit
  adminLoginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.classList.add('hidden');
    const submitBtn = adminLoginForm.querySelector('button[type="submit"]');
    const origLabel = submitBtn ? submitBtn.textContent : '';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Logging in...';
    }
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: adminUsername.value.trim(),
          password: adminPassword.value,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        loginError.textContent = data.error || 'Login failed.';
        loginError.classList.remove('hidden');
        return;
      }
      adminToken = data.token;
      try {
        localStorage.removeItem(TOKEN_KEY);
        localStorage.setItem(ADMIN_USER_KEY, data.admin.username);
      } catch (_) {}
      adminPassword.value = '';
      window.showToast('Welcome to Admin Dashboard!', 'success');
      showDashboard(data.admin.username);
    } catch (_) {
      loginError.textContent = 'Network error while logging in.';
      loginError.classList.remove('hidden');
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = origLabel;
      }
    }
  });

  // Logout
  logoutBtn.addEventListener('click', () => forceAdminLogout('Logged out successfully.'));

  refreshAdminBtn.addEventListener('click', refreshAll);

  function switchAdminTab(tab) {
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    ['logs', 'daily', 'report', 'employees', 'advances', 'salary', 'finance', 'dues', 'settings'].forEach((id) => {
      document.getElementById(`tab-${id}`).classList.toggle('hidden', id !== tab);
    });
    if (tab === 'logs') loadAttendance();
    if (tab === 'daily') loadDailyReport();
    if (tab === 'report') populateReportEmployees();
    if (tab === 'employees') loadEmployees();
    if (tab === 'advances') loadAdvances();
    if (tab === 'salary') loadSalaries();
    if (tab === 'finance') loadFinance();
    if (tab === 'dues') loadDues();
    if (tab === 'settings') loadSettings();
  }

  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchAdminTab(btn.dataset.tab));
  });

  async function refreshAll() {
    if (refreshAdminBtn) {
      refreshAdminBtn.disabled = true;
      refreshAdminBtn.textContent = 'Refreshing...';
    }
    try {
      const activeTab = document.querySelector('.tab-btn.active')?.dataset.tab;
      const tasks = [loadStats(), loadAttendance(), loadEmployees(), loadSettings(), loadDues()];
      if (activeTab === 'daily') tasks.push(loadDailyReport());
      else if (activeTab === 'report' && reportEmployeeSelect && reportEmployeeSelect.value) tasks.push(loadReport());
      else if (activeTab === 'advances') tasks.push(loadAdvances());
      else if (activeTab === 'salary') tasks.push(loadSalaries());
      else if (activeTab === 'finance') tasks.push(loadFinance());
      await Promise.all(tasks);
      window.showToast('Dashboard refreshed.', 'success');
    } finally {
      if (refreshAdminBtn) {
        refreshAdminBtn.disabled = false;
        refreshAdminBtn.textContent = 'Refresh';
      }
    }
  }

  async function loadStats() {
    try {
      const res = await apiFetch('/api/admin/stats');
      const d = await res.json();
      kpiEmployees.textContent = d.total_employees;
      kpiPresent.textContent = d.present_today;
      kpiScans.textContent = `${d.today_scans} total scans today`;
      kpiAbsent.textContent = d.absent_today;
      if (kpiTotalRecords) kpiTotalRecords.textContent = d.total_records;
      if (kpiRetention) kpiRetention.textContent = `Auto-clears after ${d.retention_days} days`;
      retentionInfoText.textContent = `Records & photos older than ${d.retention_days} days (before ${d.cutoff_date}) are automatically deleted.`;
    } catch (_) {}
  }

  async function loadAttendance() {
    try {
      const params = new URLSearchParams();
      if (filterSearch.value.trim()) params.set('search', filterSearch.value.trim());
      if (filterFrom.value) params.set('from', filterFrom.value);
      if (filterTo.value) params.set('to', filterTo.value);
      if (filterType.value) params.set('type', filterType.value);

      const res = await apiFetch(`/api/admin/attendance?${params.toString()}`);
      const data = await res.json();
      const rows = data.records || [];

      if (rows.length === 0) {
        attendanceTableBody.innerHTML = '<tr><td colspan="6" class="empty-state">No attendance records found.</td></tr>';
        return;
      }

      const token = encodeURIComponent(getToken());
      attendanceTableBody.innerHTML = rows
        .map((r) => {
          const dt = new Date(r.created_at);
          const dateStr = dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
          const timeStr = dt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
          const photoUrl = `/api/admin/photos/${encodeURIComponent(r.photo_filename)}?token=${token}`;
          const badge =
            r.type === 'IN'
              ? '<span class="pill pill-success">Check-In</span>'
              : '<span class="pill pill-warning">Check-Out</span>';
          const mapUrl = `https://www.google.com/maps?q=${encodeURIComponent(r.latitude)},${encodeURIComponent(r.longitude)}`;

          const photoCell =
            r.photo_filename === 'manual_admin_out'
              ? '<span class="pill pill-primary" style="font-size:0.7rem;">Manual</span>'
              : `<img class="thumb" src="${photoUrl}" alt="${escapeHtml(r.employee_name)}"
                  data-photo="${photoUrl}"
                  data-title="${escapeHtml(r.employee_name)} (${r.type})"
                  data-meta="${dateStr} at ${timeStr} • ${r.distance_meters}m from office" />`;

          return `
            <tr>
              <td>${photoCell}</td>
              <td>
                <div style="font-weight:600;">${escapeHtml(r.employee_name)}</div>
                <div style="font-size:0.78rem;color:var(--text-muted);">${escapeHtml(r.mobile)}</div>
              </td>
              <td>${badge}</td>
              <td>
                <div>${dateStr}</div>
                <div style="font-size:0.78rem;color:var(--text-muted);">${timeStr}</div>
              </td>
              <td>
                <div>${r.distance_meters}m away</div>
                <a class="map-link" href="${mapUrl}" target="_blank" rel="noopener">View Map &#8599;</a>
              </td>
              <td style="max-width:160px;font-size:0.82rem;color:var(--text-muted);">${escapeHtml(r.note || '—')}</td>
            </tr>
          `;
        })
        .join('');

      attendanceTableBody.querySelectorAll('.thumb').forEach((img) => {
        img.addEventListener('click', () => {
          photoModalTitle.textContent = img.dataset.title;
          photoModalImg.src = img.dataset.photo;
          photoModalMeta.textContent = img.dataset.meta;
          photoModal.classList.remove('hidden');
        });
      });
    } catch (_) {}
  }

  applyFilterBtn.addEventListener('click', loadAttendance);

  exportCsvBtn.addEventListener('click', async () => {
    try {
      const params = new URLSearchParams();
      if (filterFrom.value) params.set('from', filterFrom.value);
      if (filterTo.value) params.set('to', filterTo.value);
      const res = await fetch(`/api/admin/attendance/export?${params.toString()}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) return window.showToast('Export failed.', 'error');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `attendance_${getTodayIST()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (_) {
      window.showToast('Export failed.', 'error');
    }
  });

  function fmtTime(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  }

  function fmtDuration(mins) {
    if (mins === null || mins === undefined) return '—';
    const sign = mins < 0 ? '-' : '';
    const abs = Math.abs(Math.round(mins));
    const h = Math.floor(abs / 60);
    const m = abs % 60;
    return h > 0 ? `${sign}${h} hr ${m} min` : `${sign}${m} min`;
  }

  function populateReportEmployees() {
    if (!reportEmployeeSelect) return;
    const prev = reportEmployeeSelect.value;
    reportEmployeeSelect.innerHTML =
      '<option value="">-- Choose Employee --</option>' +
      employeesCache
        .map((e) => `<option value="${e.id}">${escapeHtml(e.name)} (${escapeHtml(e.employee_code)} • ${escapeHtml(e.mobile)})</option>`)
        .join('');
    if (prev) reportEmployeeSelect.value = prev;
  }

  async function loadReport(employeeIdOverride) {
    const empId = employeeIdOverride || (reportEmployeeSelect ? reportEmployeeSelect.value : '');
    const month = reportMonthInput ? reportMonthInput.value : '';
    if (!empId) {
      window.showToast('Please select an employee first.', 'error');
      return;
    }
    if (reportEmployeeSelect) reportEmployeeSelect.value = String(empId);

    try {
      const res = await apiFetch(`/api/admin/report?employee_id=${encodeURIComponent(empId)}&month=${encodeURIComponent(month)}`);
      const data = await res.json();
      if (!res.ok) {
        window.showToast(data.error || 'Could not load report.', 'error');
        return;
      }
      lastReportData = data;
      exportReportCsvBtn.disabled = false;
      reportSummaryGrid.classList.remove('hidden');
      repPresent.textContent = data.summary.present_days;
      repAbsent.textContent = data.summary.absent_days;
      repHours.textContent = fmtDuration(data.summary.total_minutes);

      const todayIso = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());

      reportTableBody.innerHTML = data.days
        .map((d) => {
          const isPast = d.date < todayIso;
          const sessions = d.sessions && d.sessions.length > 0 ? d.sessions : [];
          const hasOpen = sessions.some((s) => !s.check_out);
          const openTag = isPast
            ? '<span style="color:var(--danger);font-size:0.74rem;font-weight:700;">Missed Out</span>'
            : '<span style="color:var(--success);font-size:0.74rem;font-weight:600;">Active</span>';

          let badge = '<span class="pill" style="background:var(--bg);color:var(--text-muted);">Upcoming</span>';
          if (d.holiday_status === 'PAID_LEAVE') {
            badge = '<span class="pill pill-primary">Paid Leave</span>';
          } else if (d.holiday_status === 'PAID_LEAVE_UPCOMING') {
            badge = '<span class="pill pill-primary" style="opacity:0.7;">Paid Leave</span>';
          } else if (d.holiday_status === 'SANDWICH') {
            badge = '<span class="pill pill-warning">Sandwich Leave</span>';
          } else if (d.holiday_status === 'SANDWICH_WORKED') {
            badge = '<span class="pill pill-warning">Sandwich (Work Only)</span>';
          } else if (d.holiday_status === 'HOLIDAY_WORKED') {
            badge = '<span class="pill pill-success">Holiday + Work</span>';
          } else if (d.status === 'PRESENT') {
            badge = hasOpen && isPast
              ? '<span class="pill pill-warning">Missed Out</span>'
              : '<span class="pill pill-success">Present</span>';
          } else if (d.status === 'ABSENT') {
            badge = '<span class="pill pill-danger">Absent</span>';
          }

          if (d.holiday_status === 'PAID_LEAVE' && (!d.scan_count || d.scan_count === 0)) {
            return `
              <tr>
                <td style="font-weight:600;vertical-align:top;white-space:nowrap;">${d.date}</td>
                <td style="vertical-align:top;">${d.day_name}</td>
                <td style="vertical-align:top;">${badge}</td>
                <td style="vertical-align:top;">—</td>
                <td style="vertical-align:top;">—</td>
                <td style="vertical-align:top;font-weight:700;color:var(--primary);white-space:nowrap;">${d.shift_hours || 8} hr (Paid Leave)</td>
              </tr>
            `;
          }
          if (d.holiday_status === 'PAID_LEAVE_UPCOMING' && (!d.scan_count || d.scan_count === 0)) {
            return `
              <tr>
                <td style="font-weight:600;vertical-align:top;white-space:nowrap;">${d.date}</td>
                <td style="vertical-align:top;">${d.day_name}</td>
                <td style="vertical-align:top;">${badge}</td>
                <td style="vertical-align:top;">—</td>
                <td style="vertical-align:top;">—</td>
                <td style="vertical-align:top;color:var(--text-muted);white-space:nowrap;">${d.shift_hours || 8} hr (Upcoming)</td>
              </tr>
            `;
          }
          if (d.holiday_status === 'SANDWICH' && (!d.scan_count || d.scan_count === 0)) {
            return `
              <tr>
                <td style="font-weight:600;vertical-align:top;white-space:nowrap;">${d.date}</td>
                <td style="vertical-align:top;">${d.day_name}</td>
                <td style="vertical-align:top;">${badge}</td>
                <td style="vertical-align:top;">—</td>
                <td style="vertical-align:top;">—</td>
                <td style="vertical-align:top;font-weight:700;color:var(--danger);white-space:nowrap;">0 hr (Cancelled)<div class="edit-action-wrap" style="margin-top:6px;"><button type="button" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.72rem;" data-manual-mark="${d.date}" data-emp-id="${data.employee.id}" data-emp-name="${escapeHtml(data.employee.name)}">+ Mark Present</button></div></td>
              </tr>
            `;
          }

          const multi = sessions.length > 1;
          const inCol = multi
            ? sessions
                .map(
                  (s, idx) =>
                    `<div style="white-space:nowrap;line-height:1.6;"><span style="color:var(--text-muted);font-size:0.72rem;font-weight:700;">S${idx + 1}:</span> <span style="color:var(--success);font-weight:600;">${fmtTime(s.check_in)}</span></div>`
                )
                .join('')
            : `<span style="color:var(--success);font-weight:600;white-space:nowrap;">${fmtTime(d.check_in)}</span>`;
          const outCol = multi
            ? sessions
                .map(
                  (s, idx) =>
                    `<div style="white-space:nowrap;line-height:1.6;"><span style="color:var(--text-muted);font-size:0.72rem;font-weight:700;">S${idx + 1}:</span> ${
                      s.check_out
                        ? `<span style="color:var(--warning);font-weight:600;">${fmtTime(s.check_out)}</span>`
                        : openTag
                    }</div>`
                )
                .join('')
            : hasOpen
              ? openTag
              : `<span style="color:var(--warning);font-weight:600;white-space:nowrap;">${fmtTime(d.check_out)}</span>`;
          const prefillIn = d.check_in
            ? new Date(d.check_in).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
            : '09:30';
          const prefillOut = d.check_out
            ? new Date(d.check_out).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
            : '18:00';
          const sessionsPayload = sessions.length > 0
            ? sessions.map((s) => ({
                in_time: s.check_in
                  ? new Date(s.check_in).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
                  : '09:30',
                out_time: s.check_out
                  ? new Date(s.check_out).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
                  : '18:00',
              }))
            : [{ in_time: prefillIn, out_time: prefillOut }];
          const manualBtn =
            d.status === 'PRESENT'
              ? hasOpen
                ? `<div class="edit-action-wrap" style="margin-top:6px;"><button type="button" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.72rem;" data-manual-out="${d.date}" data-emp-id="${data.employee.id}" data-emp-name="${escapeHtml(data.employee.name)}" data-out-time="${prefillOut}" data-mode="add">+ Mark Out</button></div>`
                : `<div class="edit-action-wrap" style="margin-top:6px;"><button type="button" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.72rem;" data-manual-mark="${d.date}" data-emp-id="${data.employee.id}" data-emp-name="${escapeHtml(data.employee.name)}" data-sessions="${escapeHtml(JSON.stringify(sessionsPayload))}" data-mode="edit">Edit</button></div>`
              : d.status === 'ABSENT'
                ? `<div class="edit-action-wrap" style="margin-top:6px;"><button type="button" class="btn btn-outline btn-sm" style="padding:3px 8px;font-size:0.72rem;" data-manual-mark="${d.date}" data-emp-id="${data.employee.id}" data-emp-name="${escapeHtml(data.employee.name)}" data-mode="add">+ Mark Present</button></div>`
                : '';
          const totalCol = multi
            ? sessions
                .map(
                  (s) =>
                    `<div style="white-space:nowrap;line-height:1.6;color:var(--text-muted);font-weight:600;font-size:0.8rem;">${
                      s.check_out
                        ? fmtDuration(s.duration_minutes)
                        : s.missed_out
                          ? `<span style="color:var(--danger);font-size:0.74rem;font-weight:700;">${fmtDuration(s.duration_minutes)} (Missed)</span>`
                          : '<span style="color:var(--success);font-size:0.74rem;">Active</span>'
                    }</div>`
                )
                .join('') +
              `<div style="margin-top:4px;padding-top:4px;border-top:1px solid var(--border);font-weight:700;color:var(--primary);white-space:nowrap;">${
                d.holiday_status === 'HOLIDAY_WORKED'
                  ? `${d.shift_hours || 8} hr Paid Leave + ${fmtDuration(d.duration_minutes)}`
                  : `${fmtDuration(d.duration_minutes)} total`
              }</div>${manualBtn}`
            : d.holiday_status === 'HOLIDAY_WORKED'
              ? `<span style="font-weight:700;color:var(--success);font-size:0.82rem;white-space:nowrap;">${d.shift_hours || 8} hr Paid Leave + ${fmtDuration(d.duration_minutes)}</span>${manualBtn}`
              : hasOpen && isPast
                ? `<span style="color:var(--danger);font-weight:700;font-size:0.82rem;white-space:nowrap;">${fmtDuration(d.duration_minutes)} (Missed)</span>${manualBtn}`
                : `<span style="font-weight:700;white-space:nowrap;">${fmtDuration(d.duration_minutes)}</span>${manualBtn}`;
          return `
            <tr>
              <td style="font-weight:600;vertical-align:top;white-space:nowrap;">${d.date}</td>
              <td style="vertical-align:top;">${d.day_name}</td>
              <td style="vertical-align:top;">${badge}</td>
              <td style="vertical-align:top;">${inCol}</td>
              <td style="vertical-align:top;">${outCol}</td>
              <td style="vertical-align:top;">${totalCol}</td>
            </tr>
          `;
        })
        .join('');

      reportTableBody.querySelectorAll('[data-manual-out]').forEach((btn) => {
        btn.addEventListener('click', () => {
          openManualOutModal(btn.dataset.empId, btn.dataset.empName, btn.dataset.manualOut, btn.dataset.outTime, btn.dataset.mode);
        });
      });
      reportTableBody.querySelectorAll('[data-manual-mark]').forEach((btn) => {
        btn.addEventListener('click', () => {
          let sess = null;
          if (btn.dataset.sessions) {
            try { sess = JSON.parse(btn.dataset.sessions); } catch (_) {}
          }
          openManualMarkModal(
            btn.dataset.empId,
            btn.dataset.empName,
            btn.dataset.manualMark,
            btn.dataset.mode || 'add',
            sess
          );
        });
      });
    } catch (_) {
      window.showToast('Error loading monthly report.', 'error');
    }
  }

  if (loadReportBtn) {
    loadReportBtn.addEventListener('click', () => loadReport());
  }
  if (reportEmployeeSelect) {
    reportEmployeeSelect.addEventListener('change', () => {
      if (reportEmployeeSelect.value) loadReport();
    });
  }
  if (reportMonthInput) {
    reportMonthInput.addEventListener('change', () => {
      if (reportEmployeeSelect && reportEmployeeSelect.value) loadReport();
    });
  }

  if (exportAllXlsxBtn) {
    exportAllXlsxBtn.addEventListener('click', () => {
      const from = xlsxFromDate ? xlsxFromDate.value : '';
      const to = xlsxToDate ? xlsxToDate.value : '';
      if (!from || !to) {
        window.showToast('Please select both From Date and To Date.', 'error');
        return;
      }
      const token = encodeURIComponent(getToken());
      const url = `/api/admin/report/export-xlsx?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&token=${token}`;
      const a = document.createElement('a');
      a.href = url;
      a.click();
      window.showToast('Downloading Excel (.xlsx) report...', 'success');
    });
  }

  if (exportReportCsvBtn) {
    exportReportCsvBtn.addEventListener('click', () => {
      if (!lastReportData) return;
      const esc = (v) => {
        let s = String(v ?? '').replace(/—/g, '-');
        if (s !== '-' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
        return `"${s.replace(/"/g, '""')}"`;
      };
      const lines = ['Date,Day,Status,Check-In,Check-Out,Working Time'];
      for (const d of lastReportData.days) {
        lines.push([d.date, d.day_name, d.status, esc(fmtTime(d.check_in)), esc(fmtTime(d.check_out)), esc(fmtDuration(d.duration_minutes))].join(','));
      }
      lines.push('');
      lines.push(`Employee,${esc(lastReportData.employee.name)},Month,${lastReportData.month}`);
      lines.push(`Present Days,${lastReportData.summary.present_days},Absent Days,${lastReportData.summary.absent_days},Total Hours,${esc(fmtDuration(lastReportData.summary.total_minutes))}`);

      const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `report_${lastReportData.employee.employee_code}_${lastReportData.month}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  // Employees CRUD
  async function loadEmployees() {
    try {
      const res = await apiFetch('/api/admin/employees');
      const data = await res.json();
      employeesCache = data.employees || [];
      populateReportEmployees();
      if (employeesCache.length === 0) {
        employeesTableBody.innerHTML = '<tr><td colspan="6" class="empty-state">No employees added yet.</td></tr>';
        return;
      }

      employeesTableBody.innerHTML = employeesCache
        .map((e) => {
          const status = e.active
            ? '<span class="pill pill-success">Active</span>'
            : '<span class="pill pill-danger">Inactive</span>';
          return `
            <tr>
              <td style="font-weight:600;">${escapeHtml(e.employee_code)}</td>
              <td>
                <button type="button" data-view-emp="${e.id}" style="background:none;border:none;padding:0;color:var(--primary);font-weight:700;font-size:0.9rem;cursor:pointer;text-decoration:underline;font-family:inherit;">
                  ${escapeHtml(e.name)}
                </button>
              </td>
              <td>${escapeHtml(e.mobile)}</td>
              <td>${escapeHtml(e.department)}</td>
              <td>${status}</td>
              <td>
                <div style="display:flex;gap:6px;">
                  <button class="btn btn-primary btn-sm" type="button" data-view-emp="${e.id}">Report</button>
                  <button class="btn btn-outline btn-sm" type="button" data-edit-emp="${e.id}">Edit</button>
                  <button class="btn btn-danger btn-sm" type="button" data-del-emp="${e.id}">Delete</button>
                </div>
              </td>
            </tr>
          `;
        })
        .join('');

      employeesTableBody.querySelectorAll('[data-view-emp]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const empId = Number(btn.dataset.viewEmp);
          switchAdminTab('report');
          loadReport(empId);
        });
      });

      employeesTableBody.querySelectorAll('[data-edit-emp]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const emp = employeesCache.find((x) => x.id === Number(btn.dataset.editEmp));
          if (!emp) return;
          empModalTitle.textContent = 'Edit Employee';
          empEditId.value = emp.id;
          empFormName.value = emp.name;
          empFormMobile.value = emp.mobile;
          empFormDept.value = emp.department;
          empFormPin.value = emp.pin || '';
          empFormPin.type = 'password';
          const eyeBtn = document.querySelector('[data-toggle-pwd="empFormPin"]');
          if (eyeBtn) {
            eyeBtn.querySelector('.icon-eye')?.classList.remove('hidden');
            eyeBtn.querySelector('.icon-eye-off')?.classList.add('hidden');
          }
          empFormActive.checked = !!emp.active;
          empActiveField.classList.remove('hidden');
          empModal.classList.remove('hidden');
        });
      });

      employeesTableBody.querySelectorAll('[data-del-emp]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const emp = employeesCache.find((x) => x.id === Number(btn.dataset.delEmp));
          if (!emp) return;
          openDeleteEmpModal(emp);
        });
      });
    } catch (_) {}
  }

  addEmployeeBtn.addEventListener('click', () => {
    empModalTitle.textContent = 'Add Employee';
    empEditId.value = '';
    empFormName.value = '';
    empFormMobile.value = '';
    empFormDept.value = 'General';
    empFormPin.value = '';
    empFormPin.type = 'password';
    const eyeBtn = document.querySelector('[data-toggle-pwd="empFormPin"]');
    if (eyeBtn) {
      eyeBtn.querySelector('.icon-eye')?.classList.remove('hidden');
      eyeBtn.querySelector('.icon-eye-off')?.classList.add('hidden');
    }
    empFormActive.checked = true;
    empActiveField.classList.add('hidden');
    empModal.classList.remove('hidden');
  });

  function hideEmpModal() {
    empModal.classList.add('hidden');
  }
  closeEmpModal.addEventListener('click', hideEmpModal);
  cancelEmpModal.addEventListener('click', hideEmpModal);

  empForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = empEditId.value;
    const payload = {
      name: empFormName.value.trim(),
      mobile: empFormMobile.value.trim(),
      department: empFormDept.value.trim() || 'General',
      pin: empFormPin.value.trim(),
      active: empFormActive.checked,
    };
    try {
      const res = await apiFetch(id ? `/api/admin/employees/${id}` : '/api/admin/employees', {
        method: id ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        window.showToast(data.error || 'Could not save employee.', 'error');
        return;
      }
      window.showToast(data.message, 'success');
      hideEmpModal();
      loadEmployees();
      loadStats();
    } catch (_) {}
  });

  // Settings
  async function loadSettings() {
    try {
      const res = await apiFetch('/api/admin/settings');
      const data = await res.json();
      const s = data.settings;
      settingOfficeName.value = s.office_name;
      settingRadius.value = s.allowed_radius_meters;
      settingLat.value = s.office_lat;
      settingLng.value = s.office_lng;
      settingRetention.value = s.retention_days;
      settingRequirePin.checked = !!s.require_pin;
      refreshQrCode();
    } catch (_) {}
  }

  useMyLocationBtn.addEventListener('click', () => {
    if (!navigator.geolocation) {
      return window.showToast('Geolocation not supported.', 'error');
    }
    useMyLocationBtn.disabled = true;
    useMyLocationBtn.textContent = 'Detecting...';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        settingLat.value = pos.coords.latitude.toFixed(6);
        settingLng.value = pos.coords.longitude.toFixed(6);
        useMyLocationBtn.disabled = false;
        useMyLocationBtn.textContent = 'Use My Current Location';
        window.showToast('Current GPS coordinates filled! Click Save Settings.', 'success');
      },
      () => {
        useMyLocationBtn.disabled = false;
        useMyLocationBtn.textContent = 'Use My Current Location';
        window.showToast('Could not detect location. Allow GPS permission.', 'error');
      },
      { enableHighAccuracy: true, timeout: 12000 }
    );
  });

  settingsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiFetch('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({
          office_name: settingOfficeName.value.trim(),
          allowed_radius_meters: Number(settingRadius.value),
          office_lat: Number(settingLat.value),
          office_lng: Number(settingLng.value),
          retention_days: Number(settingRetention.value),
          require_pin: settingRequirePin.checked,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        window.showToast(data.message, 'success');
        loadStats();
        if (typeof window.loadPublicConfig === 'function') window.loadPublicConfig();
      } else {
        window.showToast(data.error || 'Failed to save settings.', 'error');
      }
    } catch (_) {}
  });

  runCleanupBtn.addEventListener('click', async () => {
    try {
      runCleanupBtn.disabled = true;
      const res = await apiFetch('/api/admin/cleanup', { method: 'POST' });
      const data = await res.json();
      runCleanupBtn.disabled = false;
      if (res.ok) {
        window.showToast(data.message, 'success');
        loadStats();
        loadAttendance();
      } else {
        window.showToast(data.error || 'Cleanup failed.', 'error');
      }
    } catch (_) {
      runCleanupBtn.disabled = false;
    }
  });

  passwordForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiFetch('/api/admin/password', {
        method: 'PUT',
        body: JSON.stringify({
          current_password: currentPassword.value,
          new_password: newPassword.value,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        window.showToast(data.message, 'success');
        currentPassword.value = '';
        newPassword.value = '';
      } else {
        window.showToast(data.error || 'Password update failed.', 'error');
      }
    } catch (_) {}
  });

  // Photo modal close
  closePhotoModal.addEventListener('click', () => photoModal.classList.add('hidden'));
  photoModal.addEventListener('click', (e) => {
    if (e.target === photoModal) photoModal.classList.add('hidden');
  });

  // Salary Calculator, Paid Weekly Off, Extra Paid Leaves & Sandwich Rule
  const salaryMonthInput = document.getElementById('salaryMonthInput');
  const loadSalaryBtn = document.getElementById('loadSalaryBtn');
  const exportSalaryXlsxBtn = document.getElementById('exportSalaryXlsxBtn');
  const salTotalGross = document.getElementById('salTotalGross');
  const salTotalAdv = document.getElementById('salTotalAdv');
  const salTotalNet = document.getElementById('salTotalNet');
  const salaryTableBody = document.getElementById('salaryTableBody');

  const salaryModal = document.getElementById('salaryModal');
  const salaryModalTitle = document.getElementById('salaryModalTitle');
  const closeSalaryModal = document.getElementById('closeSalaryModal');
  const cancelSalaryModal = document.getElementById('cancelSalaryModal');
  const salaryConfigForm = document.getElementById('salaryConfigForm');
  const salEmpId = document.getElementById('salEmpId');
  const salMonthlyInput = document.getElementById('salMonthlyInput');
  const salShiftHours = document.getElementById('salShiftHours');
  const salWeekOff = document.getElementById('salWeekOff');
  const plDateInput = document.getElementById('plDateInput');
  const plNoteInput = document.getElementById('plNoteInput');
  const addPaidLeaveBtn = document.getElementById('addPaidLeaveBtn');
  const paidLeavesList = document.getElementById('paidLeavesList');

  const WEEK_DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let lastSalaryRows = [];

  if (salaryMonthInput && !salaryMonthInput.value) {
    const d = new Date();
    salaryMonthInput.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  async function loadSalaries() {
    try {
      const month = salaryMonthInput ? salaryMonthInput.value : '';
      const res = await apiFetch(`/api/admin/salary?month=${encodeURIComponent(month)}`);
      const data = await res.json();
      if (!res.ok) {
        window.showToast(data.error || 'Could not calculate salaries.', 'error');
        return;
      }
      lastSalaryRows = data.rows || [];
      if (salTotalGross) salTotalGross.textContent = fmtINR(data.summary.total_gross);
      if (salTotalAdv) salTotalAdv.textContent = fmtINR(data.summary.total_advance_due);
      if (salTotalNet) salTotalNet.textContent = fmtINR(data.summary.total_net_payable);

      if (!salaryTableBody) return;
      if (lastSalaryRows.length === 0) {
        salaryTableBody.innerHTML = '<tr><td colspan="9" class="empty-state">No employees found.</td></tr>';
        return;
      }

      salaryTableBody.innerHTML = lastSalaryRows
        .map((r) => {
          const offLabel = r.week_off_day >= 0 ? WEEK_DAY_LABELS[r.week_off_day] : 'None';
          const extraCnt = (r.paid_leaves_list || []).length;
          const offHtml = `${offLabel}${extraCnt > 0 ? `<div style="font-size:0.72rem;color:var(--primary);">+${extraCnt} extra</div>` : ''}`;
          const workingDays = Math.max(0, r.days_in_month - r.paid_leave_days);
          const monthSub = `<div style="font-size:0.7rem;color:var(--text-muted);">${workingDays} working of ${r.days_in_month}</div>`;
          const sandwichNote = r.sandwiched_days > 0 ? `<div style="font-size:0.7rem;color:var(--danger);font-weight:600;">${r.sandwiched_days} sandwich (₹0)</div>` : '';
          const doubleNote = r.holiday_worked_days > 0 ? `<div style="font-size:0.7rem;color:var(--success);font-weight:600;">${r.holiday_worked_days} holiday + work</div>` : '';
          const netColor = r.net_payable < 0 ? 'var(--danger)' : 'var(--success)';

          const paidLeaveBadge = r.paid_leave_credit_minutes > 0
            ? `<div style="font-size:0.7rem;color:var(--primary);font-weight:600;">+ ${fmtDuration(r.paid_leave_credit_minutes)} Paid Leave</div>`
            : '';
          const otBadge = r.overtime_minutes > 0
            ? `<div style="font-size:0.7rem;color:var(--success);font-weight:600;">+${fmtDuration(r.overtime_minutes)} OT</div>`
            : '';

          return `
            <tr>
              <td>
                <button type="button" data-sal-detail="${r.employee_id}" style="background:none;border:none;padding:0;color:var(--primary);font-weight:700;font-size:0.9rem;cursor:pointer;text-decoration:underline;font-family:inherit;text-align:left;">
                  ${escapeHtml(r.name)}
                </button>
                <div style="font-size:0.75rem;color:var(--text-muted);">${escapeHtml(r.employee_code)}</div>
              </td>
              <td>
                <div style="font-weight:600;">${fmtINR(r.monthly_salary)}</div>
                <div style="font-size:0.72rem;color:var(--text-muted);">${r.shift_hours}h/day • ₹${r.per_hour_rate}/hr</div>
              </td>
              <td>${offHtml}</td>
              <td style="min-width:120px;white-space:nowrap;">
                <div>
                  <span style="color:var(--success);font-weight:700;">${r.present_days}P</span> /
                  <span style="color:var(--danger);font-weight:700;">${r.absent_days}A</span> /
                  <span style="color:var(--primary);font-weight:700;">${r.paid_leave_days}L</span>
                </div>
                ${monthSub}${doubleNote}${sandwichNote}
              </td>
              <td style="font-weight:600;">${fmtDuration(r.worked_minutes)}${paidLeaveBadge}${otBadge}</td>
              <td style="font-weight:700;color:var(--primary);">${fmtINR(r.gross_salary)}</td>
              <td style="font-weight:600;color:${r.advance_due > 0 ? 'var(--danger)' : 'var(--text-muted)'};">${fmtINR(r.advance_due)}</td>
              <td style="font-weight:700;color:${netColor};">${fmtINR(r.net_payable)}</td>
              <td>
                <button type="button" class="btn btn-outline btn-sm" data-edit-sal="${r.employee_id}">Set / Leave</button>
              </td>
            </tr>
          `;
        })
        .join('');

      salaryTableBody.querySelectorAll('[data-sal-detail]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const row = lastSalaryRows.find((x) => x.employee_id === Number(btn.dataset.salDetail));
          if (row) openSalaryDetailModal(row);
        });
      });

      salaryTableBody.querySelectorAll('[data-edit-sal]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const row = lastSalaryRows.find((x) => x.employee_id === Number(btn.dataset.editSal));
          if (row) openSalaryModal(row);
        });
      });

      // Refresh open modal paid leaves list if currently open
      if (salaryModal && !salaryModal.classList.contains('hidden') && salEmpId.value) {
        const cur = lastSalaryRows.find((x) => x.employee_id === Number(salEmpId.value));
        if (cur) renderPaidLeavesList(cur);
      }
    } catch (_) {
      window.showToast('Error loading salary sheet.', 'error');
    }
  }

  const paidLeaveCalendar = document.getElementById('paidLeaveCalendar');
  const salaryDetailModal = document.getElementById('salaryDetailModal');
  const salaryDetailTitle = document.getElementById('salaryDetailTitle');
  const salaryDetailSummary = document.getElementById('salaryDetailSummary');
  const salaryDetailBody = document.getElementById('salaryDetailBody');
  const closeSalaryDetailModal = document.getElementById('closeSalaryDetailModal');
  const closeSalaryDetailBtn = document.getElementById('closeSalaryDetailBtn');

  if (closeSalaryDetailModal) closeSalaryDetailModal.addEventListener('click', () => salaryDetailModal.classList.add('hidden'));
  if (closeSalaryDetailBtn) closeSalaryDetailBtn.addEventListener('click', () => salaryDetailModal.classList.add('hidden'));

  function openSalaryDetailModal(row) {
    salaryDetailTitle.textContent = `${row.name} — Daily Salary Breakdown (${salaryMonthInput.value})`;
    salaryDetailSummary.innerHTML =
      `Base: <strong>${fmtINR(row.monthly_salary)}</strong> ÷ ${row.days_in_month} days = <strong>₹${row.per_day_salary}/day</strong> (₹${row.per_hour_rate}/hr) &nbsp;•&nbsp; ` +
      `Worked: <strong>${fmtDuration(row.worked_minutes)}</strong>${row.overtime_minutes > 0 ? ` (<span style="color:var(--success);">+${fmtDuration(row.overtime_minutes)} OT</span>)` : ''} &nbsp;•&nbsp; ` +
      `Gross: <strong>${fmtINR(row.gross_salary)}</strong> &nbsp;•&nbsp; Advance: <strong style="color:var(--danger);">${fmtINR(row.advance_due)}</strong> &nbsp;•&nbsp; Net: <strong style="color:var(--success);">${fmtINR(row.net_payable)}</strong>`;

    const days = row.daily_breakdown || [];
    salaryDetailBody.innerHTML = days
      .map((d) => {
        let badge = '<span class="pill pill-danger">Absent</span>';
        if (d.status === 'PRESENT') badge = '<span class="pill pill-success">Present</span>';
        if (d.status === 'PAID_LEAVE') badge = '<span class="pill pill-primary">Paid Leave</span>';
        if (d.status === 'PAID_LEAVE_UPCOMING') badge = '<span class="pill pill-primary" style="opacity:0.7;">Paid Off (Plan)</span>';
        if (d.status === 'HOLIDAY_WORKED') badge = '<span class="pill pill-success">Holiday + Work</span>';
        if (d.status === 'SANDWICH') badge = '<span class="pill pill-warning">Sandwich (₹0)</span>';
        if (d.status === 'SANDWICH_WORKED') badge = '<span class="pill pill-warning">Sandwich (Work Only)</span>';
        if (d.status === 'ABSENT_UPCOMING') badge = '<span class="pill" style="background:var(--bg);color:var(--text-muted);">Upcoming</span>';

        let hrsHtml = '—';
        if (d.status === 'HOLIDAY_WORKED') {
          hrsHtml = `<strong>${row.shift_hours} hr</strong> leave + <strong>${fmtDuration(d.worked_minutes)}</strong> work`;
        } else if (d.worked_minutes > 0 || d.has_missed_out) {
          hrsHtml = `<strong>${fmtDuration(d.worked_minutes)}</strong>`;
          if (d.has_missed_out) hrsHtml += ' <span style="color:var(--danger);font-size:0.72rem;">(Missed)</span>';
          else if (d.ot_minutes > 0) hrsHtml += ` <span style="color:var(--success);font-size:0.72rem;font-weight:700;">(+${fmtDuration(d.ot_minutes)} OT)</span>`;
        } else if (d.status === 'PAID_LEAVE') {
          hrsHtml = `<span style="color:var(--primary);font-size:0.76rem;font-weight:600;">${row.shift_hours} hr Paid Leave</span>`;
        }
        return `
          <tr>
            <td style="font-weight:600;white-space:nowrap;">${d.date}</td>
            <td>${d.day_name}</td>
            <td>${badge}</td>
            <td>${hrsHtml}</td>
            <td style="font-weight:700;color:${d.day_pay > 0 ? 'var(--success)' : 'var(--text-muted)'};">${fmtINR(d.day_pay)}</td>
          </tr>
        `;
      })
      .join('');
    salaryDetailModal.classList.remove('hidden');
  }

  function renderPaidLeavesList(row) {
    // Render interactive month calendar for one-tap paid leave toggle
    if (paidLeaveCalendar && salaryMonthInput && salaryMonthInput.value) {
      const [y, m] = salaryMonthInput.value.split('-').map(Number);
      const firstDow = new Date(y, m - 1, 1).getDay();
      const dim = new Date(y, m, 0).getDate();
      const extraMap = new Map((row.paid_leaves_list || []).map((l) => [l.date, l]));

      let html = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
        .map((dn) => `<div style="text-align:center;font-size:0.7rem;font-weight:700;color:var(--text-muted);padding:2px;">${dn}</div>`)
        .join('');
      for (let i = 0; i < firstDow; i++) html += '<div></div>';
      for (let day = 1; day <= dim; day++) {
        const ds = `${salaryMonthInput.value}-${String(day).padStart(2, '0')}`;
        const dow = new Date(y, m - 1, day).getDay();
        const isWeekOff = dow === row.week_off_day;
        const extra = extraMap.get(ds);
        let style = 'padding:6px 0;text-align:center;border-radius:8px;border:1px solid var(--border);font-size:0.78rem;font-weight:600;cursor:pointer;background:#fff;color:var(--text);';
        if (isWeekOff) style = 'padding:6px 0;text-align:center;border-radius:8px;border:1px solid #c7d2fe;font-size:0.78rem;font-weight:700;background:#eef2ff;color:#4f46e5;cursor:default;';
        if (extra) style = 'padding:6px 0;text-align:center;border-radius:8px;border:1px solid #059669;font-size:0.78rem;font-weight:700;cursor:pointer;background:#059669;color:#fff;';
        html += `<button type="button" data-cal-date="${ds}" data-cal-plid="${extra ? extra.id : ''}" ${isWeekOff ? 'disabled title="Weekly Off"' : ''} style="${style}">${day}</button>`;
      }
      paidLeaveCalendar.innerHTML = html;
      paidLeaveCalendar.querySelectorAll('[data-cal-date]:not([disabled])').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const plId = btn.dataset.calPlid;
          try {
            if (plId) {
              const res = await apiFetch(`/api/admin/paid-leaves/${plId}`, { method: 'DELETE' });
              if (res.ok) {
                window.showToast('Paid leave removed.', 'success');
                loadSalaries();
              }
            } else {
              const res = await apiFetch('/api/admin/paid-leaves', {
                method: 'POST',
                body: JSON.stringify({ employee_id: row.employee_id, date: btn.dataset.calDate, note: 'Paid Leave' }),
              });
              if (res.ok) {
                window.showToast(`Paid leave added for ${btn.dataset.calDate}.`, 'success');
                loadSalaries();
              }
            }
          } catch (_) {}
        });
      });
    }

    if (!paidLeavesList) return;
    const list = row.paid_leaves_list || [];
    if (list.length === 0) {
      paidLeavesList.innerHTML = 'No extra paid leave dates for this month.';
      return;
    }
    paidLeavesList.innerHTML = list
      .map(
        (l) => `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;background:var(--surface-subtle);">
          <span><strong>${escapeHtml(l.date)}</strong> — ${escapeHtml(l.note || 'Paid Leave')}</span>
          <button type="button" class="btn btn-danger btn-sm" style="padding:2px 8px;font-size:0.72rem;" data-del-pl="${l.id}">Remove</button>
        </div>`
      )
      .join('');
    paidLeavesList.querySelectorAll('[data-del-pl]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await apiFetch(`/api/admin/paid-leaves/${btn.dataset.delPl}`, { method: 'DELETE' });
          const d = await res.json();
          if (res.ok) {
            window.showToast(d.message, 'success');
            loadSalaries();
          } else {
            window.showToast(d.error || 'Failed to remove.', 'error');
          }
        } catch (_) {}
      });
    });
  }

  function openSalaryModal(row) {
    salaryModalTitle.textContent = `Salary & Paid Leave — ${row.name}`;
    salEmpId.value = row.employee_id;
    salMonthlyInput.value = row.monthly_salary || 0;
    salShiftHours.value = row.shift_hours || 8;
    salWeekOff.value = String(row.week_off_day ?? -1);
    if (plDateInput) plDateInput.value = '';
    if (plNoteInput) plNoteInput.value = '';
    renderPaidLeavesList(row);
    salaryModal.classList.remove('hidden');
  }
  function hideSalaryModal() {
    if (salaryModal) salaryModal.classList.add('hidden');
  }
  if (closeSalaryModal) closeSalaryModal.addEventListener('click', hideSalaryModal);
  if (cancelSalaryModal) cancelSalaryModal.addEventListener('click', hideSalaryModal);
  if (loadSalaryBtn) loadSalaryBtn.addEventListener('click', loadSalaries);
  if (exportSalaryXlsxBtn) {
    exportSalaryXlsxBtn.addEventListener('click', () => {
      const month = salaryMonthInput ? salaryMonthInput.value : '';
      const token = encodeURIComponent(getToken());
      const a = document.createElement('a');
      a.href = `/api/admin/salary/export-xlsx?month=${encodeURIComponent(month)}&token=${token}`;
      a.click();
      window.showToast('Downloading Salary Excel (.xlsx)...', 'success');
    });
  }
  if (salaryConfigForm) {
    salaryConfigForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await apiFetch(`/api/admin/salary/config/${salEmpId.value}`, {
          method: 'PUT',
          body: JSON.stringify({
            monthly_salary: Number(salMonthlyInput.value) || 0,
            shift_hours: Number(salShiftHours.value) || 8,
            week_off_day: parseInt(salWeekOff.value, 10),
          }),
        });
        const d = await res.json();
        if (res.ok) {
          window.showToast(d.message, 'success');
          loadSalaries();
        } else {
          window.showToast(d.error || 'Save failed.', 'error');
        }
      } catch (_) {}
    });
  }
  if (addPaidLeaveBtn) {
    addPaidLeaveBtn.addEventListener('click', async () => {
      if (!plDateInput.value) {
        return window.showToast('Please pick a paid leave date first.', 'error');
      }
      try {
        const res = await apiFetch('/api/admin/paid-leaves', {
          method: 'POST',
          body: JSON.stringify({
            employee_id: Number(salEmpId.value),
            date: plDateInput.value,
            note: plNoteInput.value.trim(),
          }),
        });
        const d = await res.json();
        if (res.ok) {
          window.showToast(d.message, 'success');
          plDateInput.value = '';
          plNoteInput.value = '';
          loadSalaries();
        } else {
          window.showToast(d.error || 'Could not add paid leave.', 'error');
        }
      } catch (_) {}
    });
  }

  // Customer Dues & Reminders
  const kpiCustomerDuesCard = document.getElementById('kpiCustomerDuesCard');
  const kpiDuesAmount = document.getElementById('kpiDuesAmount');
  const kpiDuesSub = document.getElementById('kpiDuesSub');
  const duesAlertBanner = document.getElementById('duesAlertBanner');
  const duesAlertText = document.getElementById('duesAlertText');
  const duesAlertViewBtn = document.getElementById('duesAlertViewBtn');
  const duesFilterSelect = document.getElementById('duesFilterSelect');
  const exportDuesXlsxBtn = document.getElementById('exportDuesXlsxBtn');
  const addDueBtn = document.getElementById('addDueBtn');
  const duesTotalPending = document.getElementById('duesTotalPending');
  const duesOverdueCount = document.getElementById('duesOverdueCount');
  const duesPendingCount = document.getElementById('duesPendingCount');
  const duesTableBody = document.getElementById('duesTableBody');
  const dueModal = document.getElementById('dueModal');
  const dueModalTitle = document.getElementById('dueModalTitle');
  const closeDueModal = document.getElementById('closeDueModal');
  const cancelDueModal = document.getElementById('cancelDueModal');
  const dueForm = document.getElementById('dueForm');
  const dueId = document.getElementById('dueId');
  const dueCustomerName = document.getElementById('dueCustomerName');
  const dueMobile = document.getElementById('dueMobile');
  const dueAmount = document.getElementById('dueAmount');
  const duePaidAmount = document.getElementById('duePaidAmount');
  const dueDateInput = document.getElementById('dueDateInput');
  const dueNoteInput = document.getElementById('dueNoteInput');

  if (kpiCustomerDuesCard) kpiCustomerDuesCard.addEventListener('click', () => switchAdminTab('dues'));
  if (duesAlertViewBtn) duesAlertViewBtn.addEventListener('click', () => switchAdminTab('dues'));

  let lastDuesRows = [];

  function renderDuesTable() {
    if (!duesTableBody) return;
    const filter = duesFilterSelect ? duesFilterSelect.value : 'PENDING';
    const filtered = lastDuesRows.filter((r) => {
      if (filter === 'PENDING') return r.status === 'PENDING';
      if (filter === 'ALERT') return r.status === 'PENDING' && (r.is_overdue || r.is_due_today);
      if (filter === 'PAID') return r.status === 'PAID';
      return true;
    });
    if (filtered.length === 0) {
      duesTableBody.innerHTML = '<tr><td colspan="5" class="empty-state">No matching customer dues.</td></tr>';
      return;
    }
    duesTableBody.innerHTML = filtered
      .map((r) => {
        let dateBadge = `<span class="pill" style="background:var(--bg);color:var(--text-muted);">${escapeHtml(r.due_date)}</span>`;
        if (r.status === 'PAID') {
          dateBadge = `<span class="pill pill-success">Paid ✓ (${escapeHtml(r.due_date)})</span>`;
        } else if (r.is_overdue) {
          dateBadge = `<span class="pill pill-danger">Overdue • ${escapeHtml(r.due_date)}</span>`;
        } else if (r.is_due_today) {
          dateBadge = `<span class="pill pill-warning">Due Today • ${escapeHtml(r.due_date)}</span>`;
        }
        const paidNote = r.paid_amount > 0 && r.status === 'PENDING'
          ? `<div style="font-size:0.74rem;color:var(--text-muted);">Paid: ${fmtINR(r.paid_amount)} of ${fmtINR(r.amount)}</div>`
          : '';
        return `
          <tr>
            <td>
              <div style="font-weight:700;">${escapeHtml(r.customer_name)}</div>
              <a href="tel:${escapeHtml(r.mobile)}" style="font-size:0.78rem;color:var(--primary);text-decoration:none;font-weight:600;">&#128222; ${escapeHtml(r.mobile)}</a>
            </td>
            <td>
              <div style="font-weight:700;color:${r.status === 'PAID' ? 'var(--success)' : 'var(--danger)'};">${fmtINR(r.status === 'PAID' ? r.amount : r.remaining)}</div>
              ${paidNote}
            </td>
            <td>${dateBadge}</td>
            <td style="color:var(--text-muted);font-size:0.84rem;">${escapeHtml(r.note || '—')}</td>
            <td style="white-space:nowrap;">
              ${r.status === 'PENDING'
                ? `<button type="button" class="btn btn-success btn-sm" data-due-paid="${r.id}" style="margin-right:4px;">Paid ✓</button>`
                : `<button type="button" class="btn btn-outline btn-sm" data-due-reopen="${r.id}" style="margin-right:4px;">Reopen</button>`}
              <button type="button" class="btn btn-outline btn-sm" data-due-edit="${r.id}" style="margin-right:4px;">Edit</button>
              <button type="button" class="btn btn-danger btn-sm" data-due-del="${r.id}">Delete</button>
            </td>
          </tr>
        `;
      })
      .join('');

    duesTableBody.querySelectorAll('[data-due-paid]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = lastDuesRows.find((x) => String(x.id) === btn.dataset.duePaid);
        const label = item ? `${item.customer_name} (${fmtINR(item.remaining)})` : 'this due';
        if (!confirm(`Are you sure you want to mark ${label} as Paid?`)) return;
        try {
          const r = await apiFetch(`/api/admin/dues/${btn.dataset.duePaid}`, {
            method: 'PUT',
            body: JSON.stringify({ action: 'mark_paid' }),
          });
          const d = await r.json();
          if (r.ok) {
            window.showToast(d.message, 'success');
            loadDues();
          } else window.showToast(d.error || 'Failed.', 'error');
        } catch (_) {
          window.showToast('Network error.', 'error');
        }
      });
    });
    duesTableBody.querySelectorAll('[data-due-reopen]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = lastDuesRows.find((x) => String(x.id) === btn.dataset.dueReopen);
        const label = item ? item.customer_name : 'this due';
        if (!confirm(`Reopen due for ${label} as Pending?`)) return;
        try {
          const r = await apiFetch(`/api/admin/dues/${btn.dataset.dueReopen}`, {
            method: 'PUT',
            body: JSON.stringify({ action: 'reopen' }),
          });
          const d = await r.json();
          if (r.ok) {
            window.showToast(d.message, 'success');
            loadDues();
          } else window.showToast(d.error || 'Failed.', 'error');
        } catch (_) {
          window.showToast('Network error.', 'error');
        }
      });
    });
    duesTableBody.querySelectorAll('[data-due-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = lastDuesRows.find((x) => String(x.id) === btn.dataset.dueEdit);
        if (item) openDueModal(item);
      });
    });
    duesTableBody.querySelectorAll('[data-due-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pwd = prompt('Enter Admin Password to delete this customer due:');
        if (!pwd) return;
        try {
          const r = await apiFetch(`/api/admin/dues/${btn.dataset.dueDel}`, {
            method: 'DELETE',
            headers: { 'x-admin-password': pwd },
          });
          const d = await r.json();
          if (r.ok) {
            window.showToast(d.message, 'success');
            loadDues();
          } else window.showToast(d.error || 'Could not delete.', 'error');
        } catch (_) {
          window.showToast('Network error.', 'error');
        }
      });
    });
  }

  async function loadDues() {
    try {
      const res = await apiFetch('/api/admin/dues');
      const data = await res.json();
      if (!res.ok) return;
      const s = data.summary || {};
      lastDuesRows = data.rows || [];
      if (kpiDuesAmount) kpiDuesAmount.textContent = fmtINR(s.total_pending_amount);
      if (kpiDuesSub) {
        kpiDuesSub.textContent = s.alert_count > 0
          ? `${s.alert_count} overdue / due today!`
          : `${s.pending_count || 0} pending`;
        kpiDuesSub.style.color = s.alert_count > 0 ? 'var(--danger)' : '';
        kpiDuesSub.style.fontWeight = s.alert_count > 0 ? '700' : '';
      }
      if (duesTotalPending) duesTotalPending.textContent = fmtINR(s.total_pending_amount);
      if (duesOverdueCount) duesOverdueCount.textContent = s.alert_count || 0;
      if (duesPendingCount) duesPendingCount.textContent = s.pending_count || 0;

      const alerts = data.alerts || [];
      if (duesAlertBanner && duesAlertText) {
        if (alerts.length > 0) {
          const preview = alerts
            .slice(0, 3)
            .map((a) => `${escapeHtml(a.customer_name)} (${fmtINR(a.remaining)} • <a href="tel:${escapeHtml(a.mobile)}" style="color:#991b1b;text-decoration:underline;">${escapeHtml(a.mobile)}</a>)`)
            .join(', ');
          const extra = alerts.length > 3 ? ` +${alerts.length - 3} more` : '';
          duesAlertText.innerHTML = `<strong>&#9888; Payment Reminder (${alerts.length}):</strong> ${preview}${extra}`;
          duesAlertBanner.classList.remove('hidden');
        } else {
          duesAlertBanner.classList.add('hidden');
        }
      }
      renderDuesTable();
    } catch (_) {}
  }

  function openDueModal(item = null) {
    if (!dueModal) return;
    if (dueId) dueId.value = item ? String(item.id) : '';
    if (dueModalTitle) dueModalTitle.textContent = item ? 'Edit Customer Due' : 'Add Customer Due';
    if (dueCustomerName) dueCustomerName.value = item ? item.customer_name : '';
    if (dueMobile) dueMobile.value = item ? item.mobile : '';
    if (dueAmount) dueAmount.value = item ? item.amount : '';
    if (duePaidAmount) duePaidAmount.value = item ? item.paid_amount : '0';
    if (dueDateInput) dueDateInput.value = item ? item.due_date : getTodayIST();
    if (dueNoteInput) dueNoteInput.value = item ? item.note || '' : '';
    dueModal.classList.remove('hidden');
    if (dueCustomerName) setTimeout(() => dueCustomerName.focus(), 50);
  }
  function hideDueModal() {
    if (dueModal) dueModal.classList.add('hidden');
  }
  if (duesFilterSelect) duesFilterSelect.addEventListener('change', renderDuesTable);
  if (exportDuesXlsxBtn) {
    exportDuesXlsxBtn.addEventListener('click', () => {
      const filter = duesFilterSelect ? duesFilterSelect.value : 'PENDING';
      const token = encodeURIComponent(getToken());
      const a = document.createElement('a');
      a.href = `/api/admin/dues/export-xlsx?filter=${encodeURIComponent(filter)}&token=${token}`;
      a.click();
      window.showToast('Downloading Customer Dues Excel (.xlsx)...', 'success');
    });
  }
  if (addDueBtn) addDueBtn.addEventListener('click', () => openDueModal(null));
  if (closeDueModal) closeDueModal.addEventListener('click', hideDueModal);
  if (cancelDueModal) cancelDueModal.addEventListener('click', hideDueModal);
  if (dueForm) {
    dueForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = dueId ? dueId.value : '';
      try {
        const res = await apiFetch(id ? `/api/admin/dues/${id}` : '/api/admin/dues', {
          method: id ? 'PUT' : 'POST',
          body: JSON.stringify({
            customer_name: dueCustomerName.value.trim(),
            mobile: dueMobile.value.trim(),
            amount: Number(dueAmount.value),
            paid_amount: Number(duePaidAmount.value) || 0,
            due_date: dueDateInput.value,
            note: dueNoteInput.value.trim(),
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          window.showToast(data.error || 'Failed to save customer due.', 'error');
          return;
        }
        window.showToast(data.message, 'success');
        hideDueModal();
        loadDues();
      } catch (_) {
        window.showToast('Network error saving customer due.', 'error');
      }
    });
  }

  // Expenses, EMI & Profit Management
  const finMonthInput = document.getElementById('finMonthInput');
  const finLoadBtn = document.getElementById('finLoadBtn');
  const finCopyEmiBtn = document.getElementById('finCopyEmiBtn');
  const exportFinanceXlsxBtn = document.getElementById('exportFinanceXlsxBtn');
  const finAddBtn = document.getElementById('finAddBtn');
  const finTotalEarn = document.getElementById('finTotalEarn');
  const finStaffSalary = document.getElementById('finStaffSalary');
  const finTotalExp = document.getElementById('finTotalExp');
  const finExpBreakdown = document.getElementById('finExpBreakdown');
  const finNetProfit = document.getElementById('finNetProfit');
  const finTableBody = document.getElementById('finTableBody');
  const financeModal = document.getElementById('financeModal');
  const finModalTitle = document.getElementById('finModalTitle');
  const closeFinanceModal = document.getElementById('closeFinanceModal');
  const cancelFinanceModal = document.getElementById('cancelFinanceModal');
  const financeForm = document.getElementById('financeForm');
  const finEntryId = document.getElementById('finEntryId');
  const finEntryType = document.getElementById('finEntryType');
  const finEntryAmount = document.getElementById('finEntryAmount');
  const finEntryTitle = document.getElementById('finEntryTitle');
  const finEntryDate = document.getElementById('finEntryDate');
  const finEntryNote = document.getElementById('finEntryNote');

  if (finMonthInput && !finMonthInput.value) {
    finMonthInput.value = getTodayIST().slice(0, 7);
  }

  async function loadFinance() {
    if (!finTableBody) return;
    const month = finMonthInput ? finMonthInput.value : getTodayIST().slice(0, 7);
    try {
      const res = await apiFetch(`/api/admin/finance?month=${encodeURIComponent(month)}`);
      const data = await res.json();
      if (!res.ok) {
        window.showToast(data.error || 'Could not load expenses.', 'error');
        return;
      }
      const s = data.summary || {};
      if (finTotalEarn) finTotalEarn.textContent = fmtINR(s.total_earnings);
      if (finStaffSalary) finStaffSalary.textContent = fmtINR(s.staff_salary);
      const emiPlusOther = (Number(s.total_emi) || 0) + (Number(s.total_other_expenses) || 0);
      if (finTotalExp) finTotalExp.textContent = fmtINR(emiPlusOther);
      if (finExpBreakdown) finExpBreakdown.textContent = `EMI: ${fmtINR(s.total_emi)} • Other: ${fmtINR(s.total_other_expenses)}`;
      if (finNetProfit) {
        finNetProfit.textContent = fmtINR(s.net_profit);
        finNetProfit.style.color = (s.net_profit || 0) >= 0 ? 'var(--success)' : 'var(--danger)';
      }

      const entries = data.entries || [];
      const staffSalaryRow = `
        <tr style="background:rgba(59,130,246,0.05);">
          <td style="white-space:nowrap;">${escapeHtml(month)}</td>
          <td><span class="pill pill-primary">Salary (Auto)</span></td>
          <td style="font-weight:700;">Total Staff Salary</td>
          <td style="font-weight:700;color:var(--primary);">${fmtINR(s.staff_salary)}</td>
          <td style="color:var(--text-muted);font-size:0.84rem;">Auto-synced from Salary tab</td>
          <td style="color:var(--text-muted);font-size:0.8rem;">Auto</td>
        </tr>
      `;
      finTableBody.innerHTML =
        staffSalaryRow +
        entries
          .map((e) => {
          const badge =
            e.entry_type === 'EARNING'
              ? '<span class="pill pill-success">Earning</span>'
              : e.entry_type === 'EMI'
                ? '<span class="pill pill-warning">EMI</span>'
                : '<span class="pill pill-danger">Expense</span>';
          return `
            <tr>
              <td style="white-space:nowrap;">${escapeHtml(e.date)}</td>
              <td>${badge}</td>
              <td style="font-weight:600;">${escapeHtml(e.title)}</td>
              <td style="font-weight:700;">${fmtINR(e.amount)}</td>
              <td style="color:var(--text-muted);font-size:0.84rem;">${escapeHtml(e.note || '—')}</td>
              <td style="white-space:nowrap;">
                <button type="button" class="btn btn-outline btn-sm" data-edit-fin="${e.id}" style="margin-right:4px;">Edit</button>
                <button type="button" class="btn btn-danger btn-sm" data-del-fin="${e.id}">Delete</button>
              </td>
            </tr>
          `;
        })
        .join('');

      finTableBody.querySelectorAll('[data-edit-fin]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const entry = entries.find((x) => String(x.id) === btn.dataset.editFin);
          if (entry) openFinanceModal(entry);
        });
      });
      finTableBody.querySelectorAll('[data-del-fin]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const pwd = prompt('Enter Admin Password to delete this entry:');
          if (!pwd) return;
          try {
            const r = await apiFetch(`/api/admin/finance/${btn.dataset.delFin}`, {
              method: 'DELETE',
              headers: { 'x-admin-password': pwd },
            });
            const d = await r.json();
            if (r.ok) {
              window.showToast(d.message, 'success');
              loadFinance();
            } else {
              window.showToast(d.error || 'Could not delete entry.', 'error');
            }
          } catch (_) {
            window.showToast('Network error.', 'error');
          }
        });
      });
    } catch (_) {
      window.showToast('Network error loading expenses.', 'error');
    }
  }

  function openFinanceModal(entry = null) {
    if (!financeModal) return;
    if (finEntryId) finEntryId.value = entry ? String(entry.id) : '';
    if (finModalTitle) finModalTitle.textContent = entry ? 'Edit Entry' : 'Add Expense / EMI / Earning';
    if (finEntryType) finEntryType.value = entry ? entry.entry_type : 'EMI';
    if (finEntryTitle) finEntryTitle.value = entry ? entry.title : '';
    if (finEntryAmount) finEntryAmount.value = entry ? entry.amount : '';
    if (finEntryDate) finEntryDate.value = entry ? entry.date : getTodayIST();
    if (finEntryNote) finEntryNote.value = entry ? entry.note || '' : '';
    financeModal.classList.remove('hidden');
    if (finEntryTitle) setTimeout(() => finEntryTitle.focus(), 50);
  }
  function hideFinanceModal() {
    if (financeModal) financeModal.classList.add('hidden');
  }

  if (finLoadBtn) finLoadBtn.addEventListener('click', loadFinance);
  if (finMonthInput) finMonthInput.addEventListener('change', loadFinance);
  if (exportFinanceXlsxBtn) {
    exportFinanceXlsxBtn.addEventListener('click', () => {
      const month = finMonthInput ? finMonthInput.value : getTodayIST().slice(0, 7);
      const token = encodeURIComponent(getToken());
      const a = document.createElement('a');
      a.href = `/api/admin/finance/export-xlsx?month=${encodeURIComponent(month)}&token=${token}`;
      a.click();
      window.showToast('Downloading Expenses & Profit Excel (.xlsx)...', 'success');
    });
  }
  if (finAddBtn) finAddBtn.addEventListener('click', () => openFinanceModal(null));
  if (closeFinanceModal) closeFinanceModal.addEventListener('click', hideFinanceModal);
  if (cancelFinanceModal) cancelFinanceModal.addEventListener('click', hideFinanceModal);

  if (finCopyEmiBtn) {
    finCopyEmiBtn.addEventListener('click', async () => {
      const month = finMonthInput ? finMonthInput.value : getTodayIST().slice(0, 7);
      try {
        const res = await apiFetch('/api/admin/finance/copy-emi', {
          method: 'POST',
          body: JSON.stringify({ month }),
        });
        const data = await res.json();
        if (res.ok) {
          window.showToast(data.message, 'success');
          loadFinance();
        } else {
          window.showToast(data.error || 'Could not copy EMIs.', 'error');
        }
      } catch (_) {
        window.showToast('Network error.', 'error');
      }
    });
  }

  if (financeForm) {
    financeForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = finEntryId ? finEntryId.value : '';
      const month = finMonthInput ? finMonthInput.value : (finEntryDate.value || getTodayIST()).slice(0, 7);
      try {
        const res = await apiFetch(id ? `/api/admin/finance/${id}` : '/api/admin/finance', {
          method: id ? 'PUT' : 'POST',
          body: JSON.stringify({
            month,
            entry_type: finEntryType.value,
            title: finEntryTitle.value.trim(),
            amount: Number(finEntryAmount.value),
            date: finEntryDate.value,
            note: finEntryNote.value.trim(),
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          window.showToast(data.error || 'Failed to save entry.', 'error');
          return;
        }
        window.showToast(data.message, 'success');
        hideFinanceModal();
        loadFinance();
      } catch (_) {
        window.showToast('Network error saving entry.', 'error');
      }
    });
  }

  // Advances / Dues Management
  const advGrandTotal = document.getElementById('advGrandTotal');
  const advSummaryTableBody = document.getElementById('advSummaryTableBody');
  const advEntriesTableBody = document.getElementById('advEntriesTableBody');
  const openAddAdvanceBtn = document.getElementById('openAddAdvanceBtn');
  const clearAllAdvancesBtn = document.getElementById('clearAllAdvancesBtn');
  const advanceModal = document.getElementById('advanceModal');
  const closeAdvanceModal = document.getElementById('closeAdvanceModal');
  const cancelAdvanceModal = document.getElementById('cancelAdvanceModal');
  const advanceForm = document.getElementById('advanceForm');
  const advEmpSelect = document.getElementById('advEmpSelect');
  const advType = document.getElementById('advType');
  const advAmount = document.getElementById('advAmount');
  const advDate = document.getElementById('advDate');
  const advNote = document.getElementById('advNote');

  function fmtINR(v) {
    return '₹' + (Number(v) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function populateAdvanceEmployees() {
    if (!advEmpSelect) return;
    const prev = advEmpSelect.value;
    advEmpSelect.innerHTML =
      '<option value="">-- Select Employee --</option>' +
      employeesCache
        .map((e) => `<option value="${e.id}">${escapeHtml(e.name)} (${escapeHtml(e.mobile)})</option>`)
        .join('');
    if (prev) advEmpSelect.value = prev;
  }

  async function loadAdvances() {
    try {
      const res = await apiFetch('/api/admin/advances');
      const data = await res.json();
      if (advGrandTotal) advGrandTotal.textContent = fmtINR(data.total_due);

      const summary = data.summary || [];
      if (advSummaryTableBody) {
        if (summary.length === 0) {
          advSummaryTableBody.innerHTML = '<tr><td colspan="6" class="empty-state">No employees found.</td></tr>';
        } else {
          advSummaryTableBody.innerHTML = summary
            .map((s) => {
              const dueColor = s.balance_due > 0 ? 'var(--danger)' : 'var(--success)';
              return `
                <tr>
                  <td style="font-weight:600;">${escapeHtml(s.name)}</td>
                  <td>${escapeHtml(s.mobile)}</td>
                  <td>${fmtINR(s.total_given)}</td>
                  <td>${fmtINR(s.total_paid)}</td>
                  <td style="font-weight:700;color:${dueColor};">${fmtINR(s.balance_due)}</td>
                  <td>
                    <button type="button" class="btn btn-primary btn-sm" data-add-adv="${s.employee_id}">+ Add / Pay</button>
                  </td>
                </tr>
              `;
            })
            .join('');
          advSummaryTableBody.querySelectorAll('[data-add-adv]').forEach((btn) => {
            btn.addEventListener('click', () => openAdvanceModal(btn.dataset.addAdv));
          });
        }
      }

      const entries = data.entries || [];
      if (advEntriesTableBody) {
        if (entries.length === 0) {
          advEntriesTableBody.innerHTML = '<tr><td colspan="6" class="empty-state">No advance entries yet.</td></tr>';
        } else {
          advEntriesTableBody.innerHTML = entries
            .map((e) => {
              const badge =
                e.type === 'GIVEN'
                  ? '<span class="pill pill-danger">Advance Given</span>'
                  : '<span class="pill pill-success">Paid / Deducted</span>';
              return `
                <tr>
                  <td style="white-space:nowrap;">${escapeHtml(e.date)}</td>
                  <td><div style="font-weight:600;">${escapeHtml(e.employee_name)}</div><div style="font-size:0.75rem;color:var(--text-muted);">${escapeHtml(e.mobile)}</div></td>
                  <td>${badge}</td>
                  <td style="font-weight:700;">${fmtINR(e.amount)}</td>
                  <td style="color:var(--text-muted);font-size:0.84rem;">${escapeHtml(e.note || '—')}</td>
                  <td>
                    <button type="button" class="btn btn-danger btn-sm" data-del-adv="${e.id}">Delete</button>
                  </td>
                </tr>
              `;
            })
            .join('');
          advEntriesTableBody.querySelectorAll('[data-del-adv]').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const pwd = prompt('Enter Admin Password to delete this advance entry:');
              if (!pwd) return;
              try {
                const r = await apiFetch(`/api/admin/advances/${btn.dataset.delAdv}`, {
                  method: 'DELETE',
                  headers: { 'x-admin-password': pwd },
                });
                const d = await r.json();
                if (r.ok) {
                  window.showToast(d.message, 'success');
                  loadAdvances();
                } else {
                  window.showToast(d.error || 'Could not delete entry.', 'error');
                }
              } catch (_) {
                window.showToast('Network error.', 'error');
              }
            });
          });
        }
      }
    } catch (_) {}
  }

  function openAdvanceModal(empId) {
    populateAdvanceEmployees();
    if (empId && advEmpSelect) advEmpSelect.value = String(empId);
    if (advType) advType.value = 'GIVEN';
    if (advAmount) advAmount.value = '';
    if (advDate) advDate.value = getTodayIST();
    if (advNote) advNote.value = '';
    if (advanceModal) advanceModal.classList.remove('hidden');
  }
  function hideAdvanceModal() {
    if (advanceModal) advanceModal.classList.add('hidden');
  }
  if (openAddAdvanceBtn) openAddAdvanceBtn.addEventListener('click', () => openAdvanceModal());
  if (clearAllAdvancesBtn) {
    clearAllAdvancesBtn.addEventListener('click', async () => {
      const pwd = prompt('Enter Admin Password to clear ALL advance & payment history:');
      if (!pwd) return;
      try {
        const r = await apiFetch('/api/admin/advances', {
          method: 'DELETE',
          headers: { 'x-admin-password': pwd },
        });
        const d = await r.json();
        if (r.ok) {
          window.showToast(d.message, 'success');
          loadAdvances();
        } else {
          window.showToast(d.error || 'Could not clear advances.', 'error');
        }
      } catch (_) {
        window.showToast('Network error.', 'error');
      }
    });
  }
  if (closeAdvanceModal) closeAdvanceModal.addEventListener('click', hideAdvanceModal);
  if (cancelAdvanceModal) cancelAdvanceModal.addEventListener('click', hideAdvanceModal);
  if (advanceForm) {
    advanceForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await apiFetch('/api/admin/advances', {
          method: 'POST',
          body: JSON.stringify({
            employee_id: Number(advEmpSelect.value),
            type: advType.value,
            amount: Number(advAmount.value),
            date: advDate.value,
            note: advNote.value.trim(),
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          window.showToast(data.error || 'Could not save entry.', 'error');
          return;
        }
        window.showToast(data.message, 'success');
        hideAdvanceModal();
        loadAdvances();
      } catch (_) {
        window.showToast('Network error.', 'error');
      }
    });
  }

  // Toggle Edit Attendance buttons in Daily & Monthly reports (clean icon toggle)
  const EDIT_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>';
  const DONE_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  function wireEditModeToggle(btnId, tabId) {
    const btn = document.getElementById(btnId);
    const tab = document.getElementById(tabId);
    if (!btn || !tab) return;
    btn.addEventListener('click', () => {
      const hidden = tab.classList.toggle('hide-edit-actions');
      btn.innerHTML = hidden ? EDIT_ICON_SVG : `${DONE_ICON_SVG}<span>Done</span>`;
      btn.title = hidden ? 'Edit / Mark Attendance' : 'Hide Edit Buttons';
      btn.classList.toggle('btn-outline', hidden);
      btn.classList.toggle('btn-primary', !hidden);
    });
  }
  wireEditModeToggle('toggleDailyEditBtn', 'tab-daily');
  wireEditModeToggle('toggleReportEditBtn', 'tab-report');

  // 12-hour AM/PM time picker helpers
  function populate12hSelects(hourSel, minSel) {
    if (hourSel && hourSel.options.length === 0) {
      for (let h = 1; h <= 12; h++) {
        const opt = document.createElement('option');
        opt.value = String(h);
        opt.textContent = String(h).padStart(2, '0');
        hourSel.appendChild(opt);
      }
    }
    if (minSel && minSel.options.length === 0) {
      for (let m = 0; m < 60; m++) {
        const opt = document.createElement('option');
        opt.value = String(m).padStart(2, '0');
        opt.textContent = String(m).padStart(2, '0');
        minSel.appendChild(opt);
      }
    }
  }
  function set12hPicker(hourSel, minSel, ampmSel, hhmm24) {
    const [hStr, mStr] = String(hhmm24 || '09:30').split(':');
    const h24 = parseInt(hStr, 10) || 0;
    const m = String(parseInt(mStr, 10) || 0).padStart(2, '0');
    const ampm = h24 >= 12 ? 'PM' : 'AM';
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    if (hourSel) hourSel.value = String(h12);
    if (minSel) minSel.value = m;
    if (ampmSel) ampmSel.value = ampm;
  }
  function get12hPicker24(hourSel, minSel, ampmSel) {
    let h12 = parseInt(hourSel?.value || '12', 10);
    const m = String(minSel?.value || '00').padStart(2, '0');
    const ampm = ampmSel?.value || 'AM';
    let h24 = h12 % 12;
    if (ampm === 'PM') h24 += 12;
    return `${String(h24).padStart(2, '0')}:${m}`;
  }

  // Manual Check-Out Modal (Admin password protected)
  const manualOutModal = document.getElementById('manualOutModal');
  const closeManualOutModal = document.getElementById('closeManualOutModal');
  const cancelManualOutBtn = document.getElementById('cancelManualOutBtn');
  const manualOutForm = document.getElementById('manualOutForm');
  const manualOutEmpId = document.getElementById('manualOutEmpId');
  const manualOutDate = document.getElementById('manualOutDate');
  const manualOutText = document.getElementById('manualOutText');
  const manualOutHour = document.getElementById('manualOutHour');
  const manualOutMin = document.getElementById('manualOutMin');
  const manualOutAmPm = document.getElementById('manualOutAmPm');
  const manualOutNote = document.getElementById('manualOutNote');
  const manualOutPassword = document.getElementById('manualOutPassword');
  const manualOutError = document.getElementById('manualOutError');
  populate12hSelects(manualOutHour, manualOutMin);

  function openManualOutModal(empId, empName, date, outTime = '18:00', mode = 'add') {
    manualOutEmpId.value = empId;
    manualOutDate.value = date;
    manualOutText.innerHTML =
      mode === 'edit'
        ? `Edit Check-Out time for <strong>${escapeHtml(empName)}</strong> on <strong>${escapeHtml(date)}</strong>.`
        : `Set Check-Out time for <strong>${escapeHtml(empName)}</strong> on <strong>${escapeHtml(date)}</strong> (replaces 4h Missed auto-credit).`;
    set12hPicker(manualOutHour, manualOutMin, manualOutAmPm, outTime || '18:00');
    manualOutNote.value = '';
    manualOutPassword.value = '';
    manualOutError.classList.add('hidden');
    manualOutModal.classList.remove('hidden');
    setTimeout(() => manualOutHour && manualOutHour.focus(), 50);
  }
  function hideManualOutModal() {
    manualOutModal.classList.add('hidden');
    manualOutPassword.value = '';
    manualOutError.classList.add('hidden');
  }
  if (closeManualOutModal) closeManualOutModal.addEventListener('click', hideManualOutModal);
  if (cancelManualOutBtn) cancelManualOutBtn.addEventListener('click', hideManualOutModal);
  if (manualOutForm) {
    manualOutForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      manualOutError.classList.add('hidden');
      try {
        const res = await apiFetch('/api/admin/attendance/manual-checkout', {
          method: 'POST',
          body: JSON.stringify({
            employee_id: Number(manualOutEmpId.value),
            date: manualOutDate.value,
            time: get12hPicker24(manualOutHour, manualOutMin, manualOutAmPm),
            note: manualOutNote.value.trim(),
            admin_password: manualOutPassword.value,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          manualOutError.textContent = data.error || 'Could not save Check-Out.';
          manualOutError.classList.remove('hidden');
          return;
        }
        window.showToast(data.message, 'success');
        const empId = Number(manualOutEmpId.value);
        hideManualOutModal();
        loadDailyReport();
        loadReport(empId);
        loadAttendance();
        loadStats();
      } catch (_) {
        manualOutError.textContent = 'Network error. Please try again.';
        manualOutError.classList.remove('hidden');
      }
    });
  }

  // Admin Manual / Edit Full Attendance Modal
  const manualMarkModal = document.getElementById('manualMarkModal');
  const manualMarkTitle = document.getElementById('manualMarkTitle');
  const closeManualMarkModal = document.getElementById('closeManualMarkModal');
  const cancelManualMarkBtn = document.getElementById('cancelManualMarkBtn');
  const manualMarkForm = document.getElementById('manualMarkForm');
  const manualMarkEmpId = document.getElementById('manualMarkEmpId');
  const manualMarkDate = document.getElementById('manualMarkDate');
  const manualMarkMode = document.getElementById('manualMarkMode');
  const manualMarkText = document.getElementById('manualMarkText');
  const manualMarkSessionsWrap = document.getElementById('manualMarkSessionsWrap');
  const manualMarkTotalPreview = document.getElementById('manualMarkTotalPreview');
  const manualMarkNote = document.getElementById('manualMarkNote');
  const manualMarkPassword = document.getElementById('manualMarkPassword');
  const manualMarkError = document.getElementById('manualMarkError');

  let activeMarkSessionPickers = [];

  function updateManualMarkTotal() {
    if (!manualMarkTotalPreview) return;
    let totalMins = 0;
    for (let i = 0; i < activeMarkSessionPickers.length; i++) {
      const p = activeMarkSessionPickers[i];
      const [ih, im] = get12hPicker24(p.inHour, p.inMin, p.inAmPm).split(':').map(Number);
      const [oh, om] = get12hPicker24(p.outHour, p.outMin, p.outAmPm).split(':').map(Number);
      const diff = oh * 60 + om - (ih * 60 + im);
      if (diff <= 0) {
        manualMarkTotalPreview.style.color = 'var(--danger)';
        manualMarkTotalPreview.textContent =
          activeMarkSessionPickers.length > 1
            ? `Session ${i + 1}: Check-Out must be after Check-In`
            : 'Check-Out time must be after Check-In time';
        return;
      }
      totalMins += diff;
    }
    manualMarkTotalPreview.style.color = 'var(--primary)';
    manualMarkTotalPreview.textContent = `Total Working Time: ${fmtDuration(totalMins)}`;
  }

  function renderManualMarkSessions(sessionsList) {
    if (!manualMarkSessionsWrap) return;
    manualMarkSessionsWrap.innerHTML = '';
    activeMarkSessionPickers = [];
    const list = Array.isArray(sessionsList) && sessionsList.length > 0 ? sessionsList : [{ in_time: '09:30', out_time: '18:00' }];
    const multi = list.length > 1;

    list.forEach((sess, idx) => {
      const box = document.createElement('div');
      box.style.cssText = multi
        ? 'padding:10px 12px;border:1px solid var(--border);border-radius:10px;margin-bottom:10px;background:var(--surface-subtle);'
        : 'margin-bottom:4px;';
      if (multi) {
        const hdr = document.createElement('div');
        hdr.style.cssText = 'font-size:0.78rem;font-weight:700;color:var(--primary);margin-bottom:8px;';
        hdr.textContent = `Session ${idx + 1}`;
        box.appendChild(hdr);
      }

      const makeRow = (labelText) => {
        const field = document.createElement('div');
        field.className = 'field';
        field.style.marginBottom = '8px';
        const lbl = document.createElement('label');
        lbl.className = 'field-label';
        lbl.textContent = labelText;
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;align-items:center;';
        const hSel = document.createElement('select');
        hSel.style.flex = '1';
        const colon = document.createElement('span');
        colon.style.fontWeight = '700';
        colon.textContent = ':';
        const mSel = document.createElement('select');
        mSel.style.flex = '1';
        const apSel = document.createElement('select');
        apSel.style.flex = '1';
        apSel.innerHTML = '<option value="AM">AM</option><option value="PM">PM</option>';
        populate12hSelects(hSel, mSel);
        [hSel, mSel, apSel].forEach((el) => el.addEventListener('change', updateManualMarkTotal));
        row.append(hSel, colon, mSel, apSel);
        field.append(lbl, row);
        box.appendChild(field);
        return { hSel, mSel, apSel };
      };

      const inCtrl = makeRow('Check-In Time (IST)');
      const outCtrl = makeRow('Check-Out Time (IST)');
      set12hPicker(inCtrl.hSel, inCtrl.mSel, inCtrl.apSel, sess.in_time || '09:30');
      set12hPicker(outCtrl.hSel, outCtrl.mSel, outCtrl.apSel, sess.out_time || '18:00');
      activeMarkSessionPickers.push({
        inHour: inCtrl.hSel,
        inMin: inCtrl.mSel,
        inAmPm: inCtrl.apSel,
        outHour: outCtrl.hSel,
        outMin: outCtrl.mSel,
        outAmPm: outCtrl.apSel,
      });
      manualMarkSessionsWrap.appendChild(box);
    });
    updateManualMarkTotal();
  }

  function openManualMarkModal(empId, empName, date, mode = 'add', sessionsList = null) {
    if (!manualMarkModal) return;
    manualMarkEmpId.value = empId;
    manualMarkDate.value = date;
    if (manualMarkMode) manualMarkMode.value = mode === 'edit' ? 'edit' : 'add';
    if (manualMarkTitle) manualMarkTitle.textContent = mode === 'edit' ? 'Edit Check-In & Check-Out' : 'Mark Past / Manual Attendance';
    manualMarkText.innerHTML =
      mode === 'edit'
        ? `Edit Check-In &amp; Check-Out time for <strong>${escapeHtml(empName)}</strong> on <strong>${escapeHtml(date)}</strong>.`
        : `Mark Present for <strong>${escapeHtml(empName)}</strong> on <strong>${escapeHtml(date)}</strong>.`;
    renderManualMarkSessions(sessionsList);
    manualMarkNote.value = '';
    manualMarkPassword.value = '';
    manualMarkError.classList.add('hidden');
    manualMarkModal.classList.remove('hidden');
    if (activeMarkSessionPickers[0]?.inHour) setTimeout(() => activeMarkSessionPickers[0].inHour.focus(), 50);
  }
  function hideManualMarkModal() {
    if (!manualMarkModal) return;
    manualMarkModal.classList.add('hidden');
    manualMarkPassword.value = '';
    manualMarkError.classList.add('hidden');
  }
  if (closeManualMarkModal) closeManualMarkModal.addEventListener('click', hideManualMarkModal);
  if (cancelManualMarkBtn) cancelManualMarkBtn.addEventListener('click', hideManualMarkModal);
  if (manualMarkForm) {
    manualMarkForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      manualMarkError.classList.add('hidden');
      try {
        const sessionsPayload = activeMarkSessionPickers.map((p) => ({
          in_time: get12hPicker24(p.inHour, p.inMin, p.inAmPm),
          out_time: get12hPicker24(p.outHour, p.outMin, p.outAmPm),
        }));
        const res = await apiFetch('/api/admin/attendance/manual-mark', {
          method: 'POST',
          body: JSON.stringify({
            employee_id: Number(manualMarkEmpId.value),
            date: manualMarkDate.value,
            mode: manualMarkMode ? manualMarkMode.value : 'add',
            sessions: sessionsPayload,
            in_time: sessionsPayload[0]?.in_time,
            out_time: sessionsPayload[0]?.out_time,
            note: manualMarkNote.value.trim(),
            admin_password: manualMarkPassword.value,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          manualMarkError.textContent = data.error || 'Could not save manual attendance.';
          manualMarkError.classList.remove('hidden');
          return;
        }
        window.showToast(data.message, 'success');
        const empId = Number(manualMarkEmpId.value);
        hideManualMarkModal();
        loadDailyReport();
        loadReport(empId);
        loadAttendance();
        loadStats();
      } catch (_) {
        manualMarkError.textContent = 'Network error. Please try again.';
        manualMarkError.classList.remove('hidden');
      }
    });
  }

  // Delete Employee Password Confirmation Modal
  const delEmpModal = document.getElementById('delEmpModal');
  const closeDelEmpModal = document.getElementById('closeDelEmpModal');
  const cancelDelEmpBtn = document.getElementById('cancelDelEmpBtn');
  const delEmpForm = document.getElementById('delEmpForm');
  const delEmpId = document.getElementById('delEmpId');
  const delEmpText = document.getElementById('delEmpText');
  const delEmpPassword = document.getElementById('delEmpPassword');
  const delEmpError = document.getElementById('delEmpError');

  function openDeleteEmpModal(emp) {
    delEmpId.value = emp.id;
    delEmpText.innerHTML = `Enter your <strong>Admin Password</strong> to permanently delete <strong>${escapeHtml(emp.name)}</strong> (${escapeHtml(emp.mobile)}) and all their attendance records.`;
    delEmpPassword.value = '';
    delEmpError.classList.add('hidden');
    delEmpModal.classList.remove('hidden');
    setTimeout(() => delEmpPassword.focus(), 50);
  }
  function hideDeleteEmpModal() {
    delEmpModal.classList.add('hidden');
    delEmpPassword.value = '';
    delEmpError.classList.add('hidden');
  }
  if (closeDelEmpModal) closeDelEmpModal.addEventListener('click', hideDeleteEmpModal);
  if (cancelDelEmpBtn) cancelDelEmpBtn.addEventListener('click', hideDeleteEmpModal);
  if (delEmpForm) {
    delEmpForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      delEmpError.classList.add('hidden');
      const pwd = delEmpPassword.value;
      if (!pwd) {
        delEmpError.textContent = 'Please enter your admin password.';
        delEmpError.classList.remove('hidden');
        return;
      }
      try {
        const res = await fetch(`/api/admin/employees/${delEmpId.value}`, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${getToken()}`,
            'x-admin-password': pwd,
          },
        });
        const data = await res.json();
        if (!res.ok) {
          delEmpError.textContent = data.error || 'Wrong admin password.';
          delEmpError.classList.remove('hidden');
          return;
        }
        window.showToast(data.message, 'success');
        hideDeleteEmpModal();
        loadEmployees();
        loadStats();
        loadAttendance();
      } catch (_) {
        delEmpError.textContent = 'Network error. Please try again.';
        delEmpError.classList.remove('hidden');
      }
    });
  }

  // Forgot Password modal
  const openForgotPwdBtn = document.getElementById('openForgotPwdBtn');
  const forgotPwdModal = document.getElementById('forgotPwdModal');
  const closeForgotPwdModal = document.getElementById('closeForgotPwdModal');
  const cancelForgotPwdBtn = document.getElementById('cancelForgotPwdBtn');
  const forgotPwdForm = document.getElementById('forgotPwdForm');
  const fpUsername = document.getElementById('fpUsername');
  const fpRecoveryKey = document.getElementById('fpRecoveryKey');
  const fpNewPassword = document.getElementById('fpNewPassword');
  const fpError = document.getElementById('fpError');

  function hideForgotModal() {
    if (forgotPwdModal) forgotPwdModal.classList.add('hidden');
    if (fpError) fpError.classList.add('hidden');
  }
  if (openForgotPwdBtn) {
    openForgotPwdBtn.addEventListener('click', () => {
      fpUsername.value = adminUsername.value.trim() || 'admin';
      fpRecoveryKey.value = '';
      fpNewPassword.value = '';
      fpError.classList.add('hidden');
      forgotPwdModal.classList.remove('hidden');
    });
  }
  if (closeForgotPwdModal) closeForgotPwdModal.addEventListener('click', hideForgotModal);
  if (cancelForgotPwdBtn) cancelForgotPwdBtn.addEventListener('click', hideForgotModal);
  if (forgotPwdForm) {
    forgotPwdForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      fpError.classList.add('hidden');
      try {
        const res = await fetch('/api/admin/forgot-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: fpUsername.value.trim(),
            recovery_key: fpRecoveryKey.value.trim(),
            new_password: fpNewPassword.value,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          fpError.textContent = data.error || 'Could not reset password.';
          fpError.classList.remove('hidden');
          return;
        }
        window.showToast(data.message, 'success');
        hideForgotModal();
      } catch (_) {
        fpError.textContent = 'Network error.';
        fpError.classList.remove('hidden');
      }
    });
  }
})();
