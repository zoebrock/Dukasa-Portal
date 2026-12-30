// ============================================================
//  Dukasa Staff Portal — Vercel App
//  Live data via /api/gas proxy → Google Apps Script
// ============================================================

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js/+esm';

const supabase = createClient(
  'https://jfowikvmnqlebranlggf.supabase.co',
  'sb_publishable_-x_b0RnXfUjoKML_cRYvjA_r2udt8PQ'
);

const CONFIG = {
  GAS_URL: '/api/gas',
  SESSION_VERSION: 4
};

// Who staff must confirm they've personally notified before a "Running late"
// report is treated as lodged — the in-app/email notification is a backup,
// not a substitute for actually telling the manager directly.
const MANAGER_CONTACT_NAME = 'Kosta';

const state = {
  currentView: 'home',
  emp: null,
  allData: {},
  weekOffset: 0,
  leaveCalendarMonth: null,
  empIds: [],
  annFilter: 'active',
};

function normaliseId_(value) {
  return String(value ?? '').trim();
}

function setEmployeeContext_(emp, legacyId = '') {
  state.emp = emp || null;
  const email = String(emp?.email || '').trim().toLowerCase();
  const ids = new Set([normaliseId_(emp?.id), normaliseId_(legacyId)].filter(Boolean));

  // Retain every staff ID attached to the same email. This prevents historical
  // shifts disappearing when a staff record has been recreated with a new ID.
  if (email) {
    getList('staff').forEach(row => {
      if (String(row?.email || '').trim().toLowerCase() === email) {
        const id = normaliseId_(row.id);
        if (id) ids.add(id);
      }
    });
  }

  state.empIds = [...ids];
}

function isMyEmpId_(value) {
  const id = normaliseId_(value);
  return !!id && (state.empIds || []).some(x => normaliseId_(x) === id);
}

// Clock events get written through several different Supabase insert
// shapes depending on which variant the Manager Portal's retry logic
// happened to land on for a given row (the schema there is uncertain, so
// it tries both `type` and `event_type` columns) — a row's type can end up
// sitting in event_type instead of type. Reading only e.type (as this used
// to) silently dropped those rows from a shift's break/clock state —
// breaks never showing as active, clock in/out not registering — for
// whichever staff happened to hit that insert variant.
const CLOCK_TYPE_ALIASES_ = {
  clockin:'clock-in', 'clock-in':'clock-in', in:'clock-in',
  clockout:'clock-out', 'clock-out':'clock-out', out:'clock-out',
  breakstart:'break-start', 'break-start':'break-start', breakin:'break-start', 'break-in':'break-start',
  breakout:'break-end', 'break-out':'break-end', breakend:'break-end', 'break-end':'break-end'
};
function normaliseClockType_(value){
  const raw = String(value || '').trim();
  if(!raw) return '';
  const dashed = raw.toLowerCase().replace(/[\s_]+/g, '-');
  const compact = raw.toLowerCase().replace(/[\s_-]+/g, '');
  return CLOCK_TYPE_ALIASES_[dashed] || CLOCK_TYPE_ALIASES_[compact] || dashed;
}

// Contiguous run of sick days (by calendar date) that `date` belongs to, for one
// employee — mirrors the manager portal's grouping so one certificate can cover
// a whole run of consecutive sick days instead of needing one per day.
function sickSpellForEmp_(sickDays, empId, date) {
  const dates = sickDays.filter(s => s.empId === empId).map(s => s.date).sort();
  const set = new Set(dates);
  if (!set.has(date)) return { from: date, to: date };
  const ymd = dt => `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`;
  let from = date, to = date, d;
  d = new Date(date + 'T00:00:00');
  while (true) { d.setDate(d.getDate() - 1); const ds = ymd(d); if (set.has(ds)) from = ds; else break; }
  d = new Date(date + 'T00:00:00');
  while (true) { d.setDate(d.getDate() + 1); const ds = ymd(d); if (set.has(ds)) to = ds; else break; }
  return { from, to };
}

// Whether any medical certificate record (an uploaded file, or a manager
// mark of "not required"/"received elsewhere") already covers this sick day's
// consecutive spell.
function mcCoversSickDay_(medCerts, sickDays, sick) {
  const spell = sickSpellForEmp_(sickDays, sick.empId, sick.date);
  return medCerts.some(mc =>
    mc.empId === sick.empId &&
    mc.date >= spell.from && mc.date <= spell.to
  );
}

// A meeting note is visible to this staff member only if they're in its
// selected staff list, or their role matches (or it's targeted at "All Staff") —
// same audience logic as general announcements, so targeted uploads (including
// a test sent to just the manager) don't leak to everyone.
function myMeetingNotes_() {
  const emp = state.emp;
  if (!emp) return [];
  return getList('meetingNotes').filter(m => {
    // Drafts are never visible to staff — nobody's been notified yet, so there's
    // nothing to show. Missing status (older rows) defaults to published.
    if (m.status === 'draft') return false;
    const staffIds = m.staffIds || m.staff_ids || [];
    if (staffIds.length > 0) return staffIds.some(id => isMyEmpId_(id));
    const roles = m.roles || ['All Staff'];
    return roles.includes('All Staff') || roles.includes(emp.role);
  });
}

// An announcement's `date` is the event day, not a visibility control — it
// should never make the announcement disappear once that date passes.
function myAnnouncements_() {
  const emp = state.emp;
  if (!emp) return [];
  const td = today();
  return getList('announcements').filter(a => {
    if (a.status === 'draft') return false;
    if (a.publishDate && a.publishDate > td) return false;
    const staffIds = a.staffIds || a.staff_ids || a.staffids || [];
    if (staffIds.length > 0) return staffIds.map(String).includes(String(emp.id));
    if (!a.roles || !a.roles.length) return true;
    if (a.roles.includes('All Staff')) return true;
    return a.roles.includes(emp.role);
  });
}

function myCalendarEvents_() {
  const emp = state.emp;
  if (!emp) return [];
  return getList('calendarEvents').filter(e => {
    const staffIds = e.staffIds || e.staff_ids || [];
    if (staffIds.length > 0) return staffIds.some(id => isMyEmpId_(id));
    const roles = e.roles || ['All Staff'];
    return roles.includes('All Staff') || roles.includes(emp.role);
  });
}
function isPublishedShift_(shift) {
  const v = shift?.published;
  return v === true || v === 1 || String(v).trim().toLowerCase() === 'true' || String(shift?.status || '').trim().toLowerCase() === 'published';
}

async function fetchAllRows_(table, configureQuery = null) {
  const pageSize = 1000;
  const allRows = [];
  let from = 0;

  while (true) {
    let query = supabase
      .from(table)
      .select('*')
      .range(from, from + pageSize - 1);

    if (typeof configureQuery === 'function') {
      query = configureQuery(query);
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(`${table}: ${error.message}`);
    }

    const rows = data || [];
    allRows.push(...rows);

    if (rows.length < pageSize) {
      break;
    }

    from += pageSize;
  }

  return {
    data: allRows,
    error: null
  };
}

async function getAllData() {
  const [
    staff,
    shifts,
    clockEvents,
    leaveRequests,
    otRequests,
    sickDays,
    medCerts,
    announcements,
    announcementAcks,
    meetingNotes,
    meetingNoteAcks,
    meetingNoteComments,
    calendarEvents,
    publicHolidays,
    weekendShiftRequests,
    shiftAdjustmentRequests
  ] = await Promise.all([
    fetchAllRows_('staff', query =>
      query.order('id', { ascending: true })
    ),

    fetchAllRows_('shifts', query =>
      query
        .order('date', { ascending: true })
        .order('start', { ascending: true })
        .order('id', { ascending: true })
    ),

    supabase
      .from('clock_events')
      .select('*')
      .gte('date', addDays(today(), -14))
      .lte('date', addDays(today(), 1))
      .order('date', { ascending: false })
      .order('time', { ascending: false })
      .limit(2000),

    fetchAllRows_('leave_requests', query =>
      query.order('id', { ascending: true })
    ),

    fetchAllRows_('ot_requests', query =>
      query.order('id', { ascending: true })
    ),

    fetchAllRows_('sick_days', query =>
      query.order('id', { ascending: true })
    ),

    fetchAllRows_('med_certs', query =>
      query.order('id', { ascending: true })
    ),

    fetchAllRows_('announcements', query =>
      query.order('id', { ascending: true })
    ),

    // Caught locally — this table is new and a missing/not-yet-created table
    // must not break the rest of sync.
    fetchAllRows_('announcement_acks', query => query).catch(err => ({ data: [], error: err })),

    fetchAllRows_('meeting_notes', query =>
      query.order('meeting_date', { ascending: false })
    ),

    // Caught locally, not left to reject the whole Promise.all — these tables are
    // new and a missing/not-yet-created table must not break the rest of sync.
    fetchAllRows_('meeting_note_acks', query => query).catch(err => ({ data: [], error: err })),

    fetchAllRows_('meeting_note_comments', query => query.order('created_at', { ascending: true }))
      .catch(err => ({ data: [], error: err })),

    fetchAllRows_('calendar_events', query => query.order('date', { ascending: true }))
      .catch(err => ({ data: [], error: err })),

    fetchAllRows_('public_holidays', query => query.order('date', { ascending: true }))
      .catch(err => ({ data: [], error: err })),

    // New table — a missing/not-yet-created table must not break the rest of sync.
    fetchAllRows_('weekend_shift_requests', query => query.order('id', { ascending: true }))
      .catch(err => ({ data: [], error: err })),

    // New table — a missing/not-yet-created table must not break the rest of sync.
    fetchAllRows_('shift_adjustment_requests', query => query.order('id', { ascending: true }))
      .catch(err => ({ data: [], error: err }))
  ]);

  if (staff.error) {
    throw new Error('staff: ' + staff.error.message);
  }

  if (shifts.error) {
    throw new Error('shifts: ' + shifts.error.message);
  }

  const optionalResults = {
    clockEvents,
    leaveRequests,
    otRequests,
    sickDays,
    medCerts,
    announcements,
    announcementAcks,
    meetingNotes,
    meetingNoteAcks,
    meetingNoteComments,
    calendarEvents,
    publicHolidays,
    weekendShiftRequests
  };

  Object.entries(optionalResults).forEach(([name, result]) => {
    if (result?.error) {
      console.warn(name + ' load skipped:', result.error.message);
    }
  });

  const mappedShifts = (shifts.data || []).map(s => ({
    ...s,
    id: normaliseId_(s.id),
    empId: normaliseId_(s.emp_id ?? s.empId),
    date: cleanDate_(s.date),
    start: cleanTime_(s.start),
    end: cleanTime_(s.end),
    published: isPublishedShift_(s),
    breakMin: s.break_min,
    paidBreakMin: s.paid_break_min,
    isOT: s.is_ot,
    otId: s.ot_id,
    otOriginalStart: s.ot_original_start,
    otOriginalEnd: s.ot_original_end,
    otAnnotations: s.ot_annotations || [],
    entryType: s.entry_type,
    leaveType: s.leave_type,
    leaveReason: s.leave_reason
  }));

  const mappedClockEvents = (clockEvents.data || []).map(e => {
    const ts = e.ts || e.timestamp || e.created_at || null;
    // A row written without its own date column (one of the Manager Portal's
    // several insert-payload fallback shapes) must have its date derived from
    // `ts` in LOCAL time, not by slicing the UTC ISO string — Australia is
    // UTC+10/11, so a naive slice reads the wrong calendar date for any event
    // between local midnight and ~10-11am (a morning clock-in would silently
    // land on yesterday instead of today). localISO(new Date(ts)) converts
    // back to local time first.
    const tsDateObj = ts ? new Date(ts) : null;
    const tsLocalDate = (tsDateObj && !isNaN(tsDateObj.getTime())) ? localISO(tsDateObj) : '';
    return {
      ...e,
      empId: normaliseId_(e.emp_id ?? e.empId),
      shiftId: normaliseId_(e.shift_id ?? e.shiftId),
      photoUrl: e.photo_url || e.photoUrl,
      ts,
      date: cleanDate_(e.date) || tsLocalDate,
      time: cleanTime_(e.time),
      type: normaliseClockType_(e.type || e.eventType || e.event_type || e.action || e.clockType || e.clock_type)
    };
  });

  const mappedLeaveRequests = (leaveRequests.data || []).map(l => ({
    ...l,
    empId: normaliseId_(l.emp_id ?? l.empId),
    changeRequested: l.change_requested,
    previousFrom: l.previous_from,
    previousTo: l.previous_to,
    previousType: l.previous_type,
    previousStatus: l.previous_status,
    editedAt: l.edited_at,
    lastEditedBy: l.last_edited_by,
    requestKind: l.request_kind,
    partialStart: l.partial_start,
    partialEnd: l.partial_end,
    medicalCertificateRequired: l.medical_certificate_required
  }));

  const mappedOTRequests = (otRequests.data || []).map(o => ({
    ...o,
    empId: normaliseId_(o.emp_id ?? o.empId),
    requestedBy: o.requested_by,
    staffRead: o.staff_read,
    availConfirmed: o.avail_confirmed,
    staffConfirmed: o.staff_confirmed,
    denialReason: o.denial_reason || '',
    staffDenialReason: o.staff_denial_reason,
    task: o.task || ''
  }));

  const mappedSickDays = (sickDays.data || []).map(s => ({
    ...s,
    empId: normaliseId_(s.emp_id ?? s.empId)
  }));

  const mappedMedCerts = (medCerts.data || []).map(m => ({
    ...m,
    empId: normaliseId_(m.emp_id ?? m.empId),
    sickId: m.sick_id,
    fileName: m.file_name,
    fileType: m.file_type,
    uploadedAt: m.uploaded_at,
    managerNotified: m.manager_notified
  }));

  const mappedAnnouncements = (announcements.data || []).map(a => ({
    ...a,
    // The real Supabase column is `description` — `desc` was never populated,
    // so every announcement's detail text has been silently blank in the Portal.
    desc: a.desc || a.description || '',
    staffIds: a.staffIds || a.staff_ids || a.staffids || [],
    notifyStaff: a.notifyStaff || a.notify_staff || false,
    status: a.status || 'published',
    publishDate: a.publishDate || a.publish_date || null
  }));

  const mappedAnnouncementAcks = (announcementAcks.data || []).map(a => ({
    ...a,
    announcementId: a.announcement_id,
    staffId: normaliseId_(a.staff_id),
    staffName: a.staff_name,
    ackedAt: a.acked_at,
    reactedAt: a.reacted_at
  }));

  const mappedMeetingNotes = (meetingNotes.data || []).map(m => ({
    ...m,
    meetingDate: m.meeting_date,
    fileName: m.file_name,
    fileUrl: m.file_url,
    filePath: m.file_path,
    uploadedBy: m.uploaded_by,
    roles: m.roles || ['All Staff'],
    staffIds: m.staff_ids || []
  }));

  const mappedMeetingNoteAcks = (meetingNoteAcks.data || []).map(a => ({
    ...a,
    noteId: a.note_id,
    staffId: normaliseId_(a.staff_id),
    staffName: a.staff_name,
    ackedAt: a.acked_at
  }));

  const mappedMeetingNoteComments = (meetingNoteComments.data || []).map(c => ({
    ...c,
    noteId: c.note_id,
    staffId: normaliseId_(c.staff_id),
    staffName: c.staff_name,
    comment: c.comment,
    createdAt: c.created_at
  }));

  const mappedCalendarEvents = (calendarEvents.data || []).map(e => ({
    ...e,
    endDate: e.end_date,
    roles: e.roles || ['All Staff'],
    staffIds: e.staff_ids || []
  }));

  const mappedPublicHolidays = (publicHolidays.data || []).map(h => ({
    ...h,
    staffIds: h.staff_ids || []
  }));

  const mappedWeekendShiftRequests = (weekendShiftRequests.data || []).map(r => ({
    ...r,
    empId: normaliseId_(r.emp_id ?? r.empId),
    declineReason: r.decline_reason || '',
    decidedAt: r.decided_at || null,
    pharmacistStart: r.pharmacist_start || '',
    pharmacistEnd: r.pharmacist_end || '',
    createdByName: r.created_by_name || '',
    createdAt: r.created_at
  }));

  const mappedShiftAdjustmentRequests = (shiftAdjustmentRequests.data || []).map(r => ({
    ...r,
    empId: normaliseId_(r.emp_id ?? r.empId),
    shiftId: r.shift_id,
    originalStart: r.original_start,
    originalEnd: r.original_end,
    requestedStart: r.requested_start,
    requestedEnd: r.requested_end,
    coverArranged: r.cover_arranged ?? false,
    coverNotes: r.cover_notes || '',
    denialReason: r.denial_reason || '',
    decidedAt: r.decided_at || null,
    decidedByName: r.decided_by_name || '',
    createdAt: r.created_at
  }));

  console.log('Staff Portal data loaded:', {
    staff: staff.data?.length || 0,
    shifts: mappedShifts.length,
    futureShifts: mappedShifts.filter(
      shift => shift.date >= today()
    ).length,
    publishedFutureShifts: mappedShifts.filter(
      shift => shift.date >= today() && shift.published
    ).length
  });

  return {
    ok: true,
    data: {
      rx3_staff: JSON.stringify(
        (staff.data || []).map(row => ({
          ...row,
          id: normaliseId_(row.id)
        }))
      ),
      rx3_shifts: JSON.stringify(mappedShifts),
      rx3_clockEvents: JSON.stringify(mappedClockEvents),
      rx3_leaveRequests: JSON.stringify(mappedLeaveRequests),
      rx3_otRequests: JSON.stringify(mappedOTRequests),
      rx3_sickDays: JSON.stringify(mappedSickDays),
      rx3_medCerts: JSON.stringify(mappedMedCerts),
      rx3_announcements: JSON.stringify(mappedAnnouncements),
      rx3_announcementAcks: JSON.stringify(mappedAnnouncementAcks),
      rx3_meetingNotes: JSON.stringify(mappedMeetingNotes),
      rx3_meetingNoteAcks: JSON.stringify(mappedMeetingNoteAcks),
      rx3_meetingNoteComments: JSON.stringify(mappedMeetingNoteComments),
      rx3_calendarEvents: JSON.stringify(mappedCalendarEvents),
      rx3_publicHolidays: JSON.stringify(mappedPublicHolidays),
      rx3_weekendShiftRequests: JSON.stringify(mappedWeekendShiftRequests),
      rx3_shiftAdjustmentRequests: JSON.stringify(mappedShiftAdjustmentRequests)
    }
  };
}

// ── UTILS ─────────────────────────────────────────────────────
const qs  = (s, r = document) => r.querySelector(s);
const qsa = (s, r = document) => [...r.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

// Make helpers available to inline onclick handlers
window.qs = qs;
window.qsa = qsa;

// IMPORTANT: never use toISOString() for local dates — it returns UTC
// which is yesterday in AU timezones before ~10-11am
function localISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
const today = () => localISO(new Date());

function FD(iso)   { return iso ? new Date(iso+'T00:00:00').toLocaleDateString('en-AU',{weekday:'long',day:'numeric',month:'long',year:'numeric'}) : ''; }
function FDS(iso)  {
  if (!iso) return '';
  // Ensure ISO format — reject obviously wrong formats
  const d = new Date(String(iso).length === 10 ? iso+'T00:00:00' : iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-AU',{day:'numeric',month:'short'});
}
function FDOW(iso) {
  if (!iso) return '';
  const d = new Date(String(iso).length === 10 ? iso+'T00:00:00' : iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-AU',{weekday:'long'});
}

function parseTime(t) { if (!t) return 0; const [h,m] = t.split(':').map(Number); return h*60+m; }
function roundHalf(n) {
  return Math.round(n * 2) / 2;
}

// Paid rostered hours = gross shift length minus unpaid 30 min only
function shiftHrs(s) {
  if (!s || !s.start || !s.end) return 0;
  const grossMins = parseTime(s.end) - parseTime(s.start);
  return roundHalf(Math.max(0, (grossMins - 30) / 60));
}

function weekStart(offset=0) {
  const d = new Date(); d.setHours(0,0,0,0);
  const diff = (d.getDay()===0 ? -6 : 1-d.getDay()) + offset*7;
  d.setDate(d.getDate()+diff);
  return localISO(d);
}
function addDays(iso,n) {
  const d = new Date(iso+'T00:00:00'); d.setDate(d.getDate()+n);
  return localISO(d);
}
function datesBetween(from, to) {
  const out = [];
  let d = from;

  while (d <= to) {
    out.push(d);
    d = addDays(d, 1);
  }

  return out;
}
function getList(key) {
  try {
    const arr = JSON.parse(state.allData['rx3_'+key]||'[]');
    if (key === 'staff') {
      return arr.filter(s=>s&&s.id&&(s.email||s.first||s.last)).map(s=>({
        ...s,
        id: normaliseId_(s.id),
        first: s.first||'', last: s.last||'', email: s.email||'',
        role: s.role||'', pin: s.pin||'', color: s.color||'#534AB7'
      }));
    }
    if (key === 'shifts') {
      arr.forEach(s => {
        if (s.start && s.start.length > 5) s.start = cleanTime_(s.start);
        if (s.end   && s.end.length   > 5) s.end   = cleanTime_(s.end);
        if (s.date  && s.date.length  > 10) s.date = cleanDate_(s.date);
        s.id = normaliseId_(s.id);
        s.empId = normaliseId_(s.empId ?? s.emp_id);
        s.published = isPublishedShift_(s);
      });
    }
    if (key === 'sickDays') {
      arr.forEach(s => { if (s.date && s.date.length > 10) s.date = cleanDate_(s.date); });
    }
    if (key === 'leaveRequests') {
      arr.forEach(l => {
        if (l.from && l.from.length > 10) l.from = cleanDate_(l.from);
        if (l.to   && l.to.length   > 10) l.to   = cleanDate_(l.to);
      });
    }
    if (key === 'clockEvents') {
      arr.forEach(e => {
        if (e.date && e.date.length > 10) e.date = cleanDate_(e.date);
        if (e.time && e.time.length > 5)  e.time = cleanTime_(e.time);
      });
    }
    return arr;
  } catch(e){ return []; }
}

function cleanTime_(str) {
  // Extract HH:MM from any date string e.g. "Sat Dec 30 1899 09:00:00 GMT+1000..."
  if (!str) return str;
  const m = String(str).match(/(\d{1,2}):(\d{2})/);
  if (m) return String(m[1]).padStart(2,'0')+':'+m[2];
  return str;
}

function cleanDate_(str) {
  // Extract YYYY-MM-DD from any date string
  if (!str) return str;
  const m = String(str).match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1]+'-'+m[2]+'-'+m[3];
  // Try to parse as date and convert
  const d = new Date(str);
  if (!isNaN(d.getTime())) return localISO(d);
  return str;
}
function initials(e) { return ((e.first||'')[0]||'')+((e.last||'')[0]||''); }

// ── TOAST ──────────────────────────────────────────────────────
function toast(msg, type='info', dur=3500) {
  let el = qs('#sp-toast');
  if (!el) {
    el = document.createElement('div'); el.id='sp-toast';
    el.style.cssText='position:fixed;bottom:90px;left:50%;transform:translateX(-50%);padding:11px 20px;border-radius:12px;font-size:14px;font-weight:600;color:#fff;z-index:9999;max-width:88vw;text-align:center;pointer-events:none;transition:opacity .3s;box-shadow:0 4px 16px rgba(0,0,0,.15)';
    document.body.appendChild(el);
  }
  el.style.background = {success:'#0F6E56',error:'#A32D2D',warning:'#BA7517',info:'#534AB7'}[type]||'#534AB7';
  el.style.opacity='1'; el.textContent=msg;
  clearTimeout(el._t); el._t=setTimeout(()=>el.style.opacity='0', dur);
}

// ── API ────────────────────────────────────────────────────────
function gasUrl(action, params = {}) {
  const url = new URL(CONFIG.GAS_URL, window.location.origin);

  if (action) url.searchParams.set('action', action);

  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null) {
      url.searchParams.set(k, String(v));
    }
  });

  url.searchParams.set('_', String(Date.now()));
  return url.toString();
}

async function parseGasResponse(res) {
  const text = await res.text();

  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Bad response from backend: ' + text.slice(0, 200));
  }
}

async function gasGet(action, params = {}) {
  const res = await fetch(gasUrl(action, params), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store'
  });

  const json = await parseGasResponse(res);
  if (!res.ok) throw new Error(json.error || 'Backend request failed');
  return json;
}

async function gasPost(body = {}) {
  const res = await fetch(gasUrl(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify(body || {}),
    cache: 'no-store'
  });

  const json = await parseGasResponse(res);
  if (!res.ok) throw new Error(json.error || 'Backend request failed');
  return json;
}

async function saveList(key, arr) {
  state.allData['rx3_' + key] = JSON.stringify(arr);

const tableMap = {
  staff: 'staff',
  shifts: 'shifts',
  clockEvents: 'clock_events',
  leaveRequests: 'leave_requests',
  otRequests: 'ot_requests',
  sickDays: 'sick_days',
  medCerts: 'med_certs',
  weekendShiftRequests: 'weekend_shift_requests',
  shiftAdjustmentRequests: 'shift_adjustment_requests'
};

  const table = tableMap[key];
  if (!table) return;

  if (key === 'clockEvents') {
    throw new Error('Staff portal must not write clock events.');
  }

  const mapped = arr.map(item => {
    const copy = { ...item };

    if (key === 'shifts') {
      copy.emp_id = copy.empId;
      copy.break_min = copy.breakMin;
      copy.is_ot = copy.isOT;
      copy.ot_id = copy.otId;
      delete copy.empId;
      delete copy.breakMin;
      delete copy.isOT;
      delete copy.otId;
    }

if (key === 'leaveRequests') {
  copy.emp_id = copy.empId ?? copy.emp_id;

  copy.change_requested = Boolean(copy.changeRequested ?? copy.change_requested ?? false);
  copy.previous_from = copy.previousFrom ?? copy.previous_from ?? null;
  copy.previous_to = copy.previousTo ?? copy.previous_to ?? null;
  copy.previous_type = copy.previousType ?? copy.previous_type ?? null;
  copy.previous_status = copy.previousStatus ?? copy.previous_status ?? null;

  copy.edited_at = copy.editedAt ?? copy.edited_at ?? null;
  copy.last_edited_by = copy.lastEditedBy ?? copy.last_edited_by ?? null;

  // Partial leave fields shared with the manager portal.
  copy.request_kind = copy.requestKind ?? copy.request_kind ?? 'full_day';
  copy.partial_start = copy.request_kind === 'partial_day'
    ? (copy.partialStart ?? copy.partial_start ?? null)
    : null;
  copy.partial_end = copy.request_kind === 'partial_day'
    ? (copy.partialEnd ?? copy.partial_end ?? null)
    : null;
  copy.medical_certificate_required = Boolean(
    copy.medicalCertificateRequired ?? copy.medical_certificate_required ?? false
  );

  // These Supabase columns are NOT NULL. A pending staff request must always
  // start unsynchronised so the manager portal can process it after approval.
  copy.synced_to_roster = Boolean(copy.syncedToRoster ?? copy.synced_to_roster ?? false);
  copy.synced_to_leave_tracker = Boolean(
    copy.syncedToLeaveTracker ?? copy.synced_to_leave_tracker ?? false
  );

  copy.denial_reason = copy.denialReason ?? copy.denial_reason ?? null;
  copy.processed_at = copy.processedAt ?? copy.processed_at ?? null;

  delete copy.empId;
  delete copy.changeRequested;
  delete copy.previousFrom;
  delete copy.previousTo;
  delete copy.previousType;
  delete copy.previousStatus;
  delete copy.editedAt;
  delete copy.lastEditedBy;
  delete copy.requestKind;
  delete copy.partialStart;
  delete copy.partialEnd;
  delete copy.medicalCertificateRequired;
  delete copy.syncedToRoster;
  delete copy.syncedToLeaveTracker;
  delete copy.denialReason;
  delete copy.processedAt;
}

    if (key === 'otRequests') {
      copy.emp_id = copy.empId;
      copy.requested_by = copy.requestedBy;
      copy.staff_read = copy.staffRead;
      copy.avail_confirmed = copy.availConfirmed;
      delete copy.empId;
      delete copy.requestedBy;
      delete copy.staffRead;
      delete copy.availConfirmed;
    }

    if (key === 'sickDays') {
      copy.emp_id = copy.empId;
      copy.shift_id = copy.shiftId || null;
      copy.med_cert_id = copy.medCertId || null;
      copy.mc_uploaded = copy.mcUploaded || false;

      delete copy.empId;
      delete copy.shiftId;
      delete copy.medCertId;
      delete copy.mcUploaded;
    }

if (key === 'medCerts') {
  copy.emp_id = copy.empId;
  copy.sick_id = copy.sickId;
  copy.file_name = copy.fileName;
  copy.file_type = copy.fileType;
  copy.file_id = copy.fileId;
  copy.file_url = copy.fileUrl;
  copy.download_url = copy.downloadUrl;
  copy.drive_folder_id = copy.driveFolderId;
  copy.uploaded_at = copy.uploadedAt;
  copy.manager_notified = copy.managerNotified;
  copy.sick_day_ids = copy.sickDayIds || [];

  delete copy.empId;
  delete copy.sickId;
  delete copy.fileName;
  delete copy.fileType;
  delete copy.fileId;
  delete copy.fileUrl;
  delete copy.downloadUrl;
  delete copy.driveFolderId;
  delete copy.uploadedAt;
  delete copy.managerNotified;
  delete copy.sickDayIds;

  delete copy.file_id;
  delete copy.file_url;
  delete copy.drive_folder_id;
  delete copy.download_url;

  // Only used to name the file in the uploadMC GAS payload — not a DB column.
  delete copy.driveFileName;
}

if (key === 'weekendShiftRequests') {
  copy.emp_id = copy.empId;
  copy.decline_reason = copy.declineReason || null;
  copy.decided_at = copy.decidedAt || null;
  copy.pharmacist_start = copy.pharmacistStart || null;
  copy.pharmacist_end = copy.pharmacistEnd || null;
  copy.created_by_name = copy.createdByName || null;

  delete copy.empId;
  delete copy.declineReason;
  delete copy.decidedAt;
  delete copy.pharmacistStart;
  delete copy.pharmacistEnd;
  delete copy.createdByName;
  delete copy.createdBy;
  delete copy.createdByRole;
  delete copy.createdAt;
}

if (key === 'shiftAdjustmentRequests') {
  copy.emp_id = copy.empId;
  copy.shift_id = copy.shiftId ?? null;
  copy.original_start = copy.originalStart ?? null;
  copy.original_end = copy.originalEnd ?? null;
  copy.requested_start = copy.requestedStart ?? null;
  copy.requested_end = copy.requestedEnd ?? null;
  copy.cover_arranged = copy.coverArranged ?? false;
  copy.cover_notes = copy.coverNotes || null;
  copy.denial_reason = copy.denialReason || null;
  copy.decided_at = copy.decidedAt || null;
  copy.decided_by_name = copy.decidedByName || null;
  copy.created_at = copy.createdAt || null;

  delete copy.empId;
  delete copy.shiftId;
  delete copy.originalStart;
  delete copy.originalEnd;
  delete copy.requestedStart;
  delete copy.requestedEnd;
  delete copy.coverArranged;
  delete copy.coverNotes;
  delete copy.denialReason;
  delete copy.decidedAt;
  delete copy.decidedByName;
  delete copy.createdAt;
}

    return copy;
  });

  if (!mapped.length) return;

  const { error } = await supabase
    .from(table)
    .upsert(mapped, { onConflict: 'id' });

  if (error) throw new Error(error.message);
}

// ── AUTH ───────────────────────────────────────────────────────
function showLogin(err='') {
  document.body.innerHTML = `
    <div style="min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;background:#f0efe9">
      <div style="width:100%;max-width:360px">
        <div style="text-align:center;margin-bottom:32px">
          <div style="font-size:36px;margin-bottom:8px">💊</div>
          <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.6rem;color:#534AB7">RosterRx</div>
          <div style="font-size:.78rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#98988f;margin-top:3px">Staff Portal</div>
        </div>
        ${err?`<div style="background:rgba(163,45,45,.08);border:1px solid rgba(163,45,45,.2);border-radius:12px;padding:11px 16px;font-size:13px;color:#A32D2D;margin-bottom:14px;text-align:center">${esc(err)}</div>`:''}
        <div style="background:#fff;border:1px solid rgba(24,24,22,.09);border-radius:22px;padding:24px;box-shadow:0 4px 24px rgba(0,0,0,.06)">
          <div style="margin-bottom:14px">
            <label style="font-size:.7rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#58584e;display:block;margin-bottom:6px">Email</label>
            <input id="l-email" type="email" autocomplete="email" placeholder="your@email.com" class="input" style="background:#f5f5f0">
          </div>
          <div style="margin-bottom:20px">
            <label style="font-size:.7rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#58584e;display:block;margin-bottom:6px">PIN</label>
            <input id="l-pin" type="password" inputmode="numeric" maxlength="6" placeholder="••••" class="input" style="letter-spacing:6px;font-size:1.4rem;background:#f5f5f0">
          </div>
          <button id="l-btn" class="btn btn-primary" style="width:100%" onclick="doLogin()">Sign in</button>
        </div>
        <p style="text-align:center;margin-top:14px;font-size:12px;color:#98988f">First time? Leave PIN blank and sign in with your email to set a new PIN.</p>
      </div>
    </div>`;
  qs('#l-pin')?.addEventListener('keydown', e=>{ if(e.key==='Enter') doLogin(); });
  qs('#l-email')?.addEventListener('keydown', e=>{ if(e.key==='Enter') qs('#l-pin')?.focus(); });
}

function showSetPin(emp, allData) {
  document.body.innerHTML = `
    <div style="min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;background:#f0efe9">
      <div style="width:100%;max-width:360px">
        <div style="text-align:center;margin-bottom:32px">
          <div style="font-size:36px;margin-bottom:8px">💊</div>
          <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.6rem;color:#534AB7">RosterRx</div>
          <div style="font-size:.78rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#98988f;margin-top:3px">Staff Portal</div>
        </div>
        <div style="background:#fff;border:1px solid rgba(24,24,22,.09);border-radius:22px;padding:24px;box-shadow:0 4px 24px rgba(0,0,0,.06)">
          <div style="font-size:1.05rem;font-weight:700;color:#181816;margin-bottom:6px">Hi ${esc(emp.first)}, welcome!</div>
          <div style="font-size:13px;color:#58584e;margin-bottom:20px;line-height:1.5">Please set a 4-digit PIN. You'll use this to clock in and out on the Dukasa Time Clock.</div>
          <div id="pin-err" style="display:none;background:rgba(163,45,45,.08);border:1px solid rgba(163,45,45,.2);border-radius:10px;padding:10px 14px;font-size:13px;color:#A32D2D;margin-bottom:14px"></div>
          <div style="margin-bottom:14px">
            <label style="font-size:.7rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#58584e;display:block;margin-bottom:6px">Choose a PIN</label>
            <input id="sp-pin1" type="password" inputmode="numeric" maxlength="4" placeholder="••••" class="input" style="letter-spacing:6px;font-size:1.4rem;background:#f5f5f0">
          </div>
          <div style="margin-bottom:20px">
            <label style="font-size:.7rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#58584e;display:block;margin-bottom:6px">Confirm PIN</label>
            <input id="sp-pin2" type="password" inputmode="numeric" maxlength="4" placeholder="••••" class="input" style="letter-spacing:6px;font-size:1.4rem;background:#f5f5f0">
          </div>
          <button id="sp-btn" class="btn btn-primary" style="width:100%" onclick="doSetPin('${emp.id}')">Set PIN &amp; sign in</button>
        </div>
      </div>
    </div>`;
  // pre-load the allData so doSetPin can use it
  state.allData = allData;
  setEmployeeContext_(emp);
  qs('#sp-pin2')?.addEventListener('keydown', e=>{ if(e.key==='Enter') doSetPin(emp.id); });
}

async function doSetPin(empId) {
  const pin1 = (qs('#sp-pin1')?.value||'').trim();
  const pin2 = (qs('#sp-pin2')?.value||'').trim();
  const errEl = qs('#pin-err');
  const btn = qs('#sp-btn');

  function pinErr(msg) { if(errEl){errEl.style.display='block';errEl.textContent=msg;} }

  if(!pin1 || pin1.length < 4) return pinErr('PIN must be 4 digits.');
  if(!/^\d+$/.test(pin1))      return pinErr('PIN must be digits only.');
  if(pin1 !== pin2)             return pinErr('PINs do not match — please try again.');

  if(btn){btn.textContent='Saving…';btn.disabled=true;}
  try {
    // Update staff array with new PIN and save back to GAS
    const staffArr = getList('staff');
    const idx = staffArr.findIndex(s => normaliseId_(s.id) === normaliseId_(empId));
    if(idx < 0) throw new Error('Staff record not found.');
    staffArr[idx].pin = pin1;
    await saveList('staff', staffArr);
    // Update local state and proceed into the app
    state.emp = staffArr[idx];
    localStorage.setItem('dukasa_sx', JSON.stringify({id:state.emp.id, email:state.emp.email, ts:Date.now()}));
    toast('PIN set successfully!', 'success');
    buildApp();
  } catch(e) {
    if(btn){btn.textContent='Set PIN & sign in';btn.disabled=false;}
    pinErr('Could not save PIN: ' + e.message);
  }
}

async function doLogin() {
  const email = (qs('#l-email')?.value||'').trim().toLowerCase();
  const pin   = (qs('#l-pin')?.value||'').trim();
  const btn   = qs('#l-btn');
  if (!email) { showLogin('Please enter your email address.'); return; }
  if (btn) { btn.textContent='Signing in…'; btn.disabled=true; }
  try {
    const res = await getAllData();
    if (!res.ok) throw new Error(res.error||'Could not load data');
    state.allData = res.data||{};
    const staffArr = getList('staff');
    const empByEmail = staffArr.find(s=>(s.email||'').toLowerCase()===email);

    // No account found for this email
    if (!empByEmail) { showLogin('No account found for that email address.'); return; }

    // No PIN set yet — show set-PIN screen (first login flow)
    if (!empByEmail.pin || String(empByEmail.pin).trim()==='') {
      showSetPin(empByEmail, res.data||{});
      return;
    }

    // PIN provided but wrong
    if (!pin) { showLogin('Please enter your PIN, or leave it blank if you haven\'t set one yet.'); return; }
    if (String(empByEmail.pin) !== pin) { showLogin('Incorrect PIN — please try again.'); return; }

    setEmployeeContext_(empByEmail);
    localStorage.setItem('dukasa_sx', JSON.stringify({id:empByEmail.id, email:empByEmail.email, ts:Date.now(), v:CONFIG.SESSION_VERSION}));
    buildApp();
  } catch(e) { showLogin('Could not connect: '+e.message); }
}

function trySession() {
  try {
    const s = JSON.parse(localStorage.getItem('dukasa_sx')||'null');
    // Clear session if it's old version or expired
    if (!s || Date.now()-s.ts > 12*3600*1000 || s.v !== CONFIG.SESSION_VERSION) {
      localStorage.removeItem('dukasa_sx');
      return false;
    }
    return s;
  } catch(e) { localStorage.removeItem('dukasa_sx'); return false; }
}

function signOut() { localStorage.removeItem('dukasa_sx'); location.reload(); }

// ── APP SHELL ──────────────────────────────────────────────────
function buildApp() {
  const emp = state.emp;
  document.body.innerHTML = `
    <div id="app" class="app-shell">
      <header class="topbar">
        <div class="brand-wrap">
          <div class="brand">💊 RosterRx</div>
          <div class="brand-sub">${esc(emp.role||'')}</div>
        </div>
        <div class="topbar-actions">
          <div class="avatar">${esc(initials(emp))}</div>
          <button class="btn btn-secondary btn-sm" onclick="signOut()">Sign out</button>
        </div>
      </header>
      <main class="content">
        <section id="view-home"    class="view active"></section>
        <section id="view-roster"  class="view"></section>
        <section id="view-leave"   class="view"></section>
        <section id="view-ot"      class="view"></section>
        <section id="view-chat"    class="view"></section>
        <section id="view-hours"   class="view"></section>
        <section id="view-teammeetings" class="view"></section>
        <section id="view-announcements" class="view"></section>
        <section id="view-calendar" class="view"></section>
        <section id="view-uniform" class="view"></section>
        <section id="view-profile" class="view"></section>
      </main>
      <nav class="tabbar">
        <button class="tab active" data-view="home">    <span class="tab-icon">🏠</span><span class="tab-label">Home</span></button>
        <button class="tab"        data-view="roster">  <span class="tab-icon">📅</span><span class="tab-label">Roster</span></button>
        <button class="tab"        data-view="leave">   <span class="tab-icon">🌈</span><span class="tab-label">Leave</span></button>
        <button class="tab"        data-view="ot">      <span class="tab-icon">⏰</span><span class="tab-label">OT</span></button>
        <button class="tab"        data-view="chat">    <span class="tab-icon">💬</span><span class="tab-label">Chat</span><span id="chat-nav-badge" style="display:none;position:absolute;top:2px;right:14px;min-width:15px;height:15px;border-radius:8px;background:#A32D2D;color:#fff;font-size:.6rem;font-weight:700;align-items:center;justify-content:center;padding:0 3px">0</span></button>
        <button class="tab"        data-view="teammeetings"> <span class="tab-icon">📋</span><span class="tab-label">Meetings</span></button>
        <button class="tab"        data-view="profile"> <span class="tab-icon">👤</span><span class="tab-label">Profile</span></button>
      </nav>
    </div>`;
  qsa('.tab').forEach(t=>t.addEventListener('click',()=>nav(t.dataset.view)));
  window.addEventListener('scroll', syncTopbar, {passive:true});
  initPullToRefresh();
  renderAll();
  startSync();
  startClockEventsRealtime();
  startShiftsRealtime();
  startChatListRealtime_();
  renderChat();
  startTicker();
}

function nav(name) {
  state.currentView = name;
  qsa('.view').forEach(v=>v.classList.toggle('active', v.id==='view-'+name));
  qsa('.tab').forEach(t=>t.classList.toggle('active', t.dataset.view===name));
  anim(qs('#view-'+name));
  window.scrollTo({top:0,behavior:'smooth'});
  syncTopbar();
  if (name === 'chat') renderChat();
}

window.nav = nav;

function syncTopbar() {
  const tb=qs('.topbar'); if(!tb) return;
  const s=window.scrollY>8;
  tb.style.boxShadow = s ? '0 4px 20px rgba(0,0,0,.08)' : 'none';
}

function anim(root=document) {
  if (!root) return;
  qsa('.page-header,.card,.kpi,.week-strip,.btn-row',root).forEach((el,i)=>{
    el.classList.remove('fade-in-up','delay-1','delay-2','delay-3','delay-4');
    void el.offsetWidth;
    el.classList.add('fade-in-up');
    if (!el.classList.contains('page-header')) el.classList.add('delay-'+(Math.min((i%4)+1,4)));
  });
}

function renderAll() {
  renderHome(); renderRoster(); renderLeave(); renderOT(); renderHours(); renderTeamMeetingsPage(); renderAnnouncementsPage(); renderCalendarView(); renderUniformPage(); renderProfile();
  anim(qs('#view-'+state.currentView));
}

// ── HOME ───────────────────────────────────────────────────────
function renderHome() {
  const emp      = state.emp;
  // DEBUG — remove after fix
  console.log('renderHome: emp.id='+emp.id+' emp.first='+emp.first+' emp.email='+emp.email);
  const allShiftRaw = getList('shifts');
  console.log('Total shifts from server: '+allShiftRaw.length);
  const myRaw = allShiftRaw.filter(s=>isMyEmpId_(s.empId));
  console.log('My shifts (by empId): '+myRaw.length);
  const myPub = myRaw.filter(s=>s.published);
  console.log('My published shifts: '+myPub.length);
  if(myPub.length>0) console.log('Sample: '+JSON.stringify(myPub[0]));
  const shifts   = getList('shifts').filter(s=>isMyEmpId_(s.empId)&&s.published);
  const partialLeaves = shifts.filter(s =>
  s.entryType === 'leave' || s.entry_type === 'leave'
);

const normalShifts = shifts.filter(s =>
  !(s.entryType === 'leave' || s.entry_type === 'leave')
);
  const sick     = getList('sickDays').filter(s=>isMyEmpId_(s.empId));
  const leaves   = getList('leaveRequests').filter(l=>isMyEmpId_(l.empId));
  const medCerts = getList('medCerts').filter(m=>isMyEmpId_(m.empId));

  // ── OT REQUESTS AWAITING MY RESPONSE ────────────────────────
  const pendingOT = getList('otRequests')
    .filter(o=>isMyEmpId_(o.empId))
    .filter(o=>
      o.requestedBy==='manager' &&
      o.availConfirmed!==true &&
      o.approved!==true &&
      o.approved!==false
    )
    .sort((a,b)=>(a.date||"").localeCompare(b.date||""));

  // ── WEEKEND SHIFT REQUESTS AWAITING MY RESPONSE ─────────────
  const pendingWeekendShifts = getList('weekendShiftRequests')
    .filter(r=>isMyEmpId_(r.empId)&&r.status==='pending')
    .sort((a,b)=>(a.date||"").localeCompare(b.date||""));

const outstandingMC = sick.find(s =>
  !medCerts.some(mc => mc.sickId === s.id) &&
  !mcCoversSickDay_(medCerts, sick, s)
);
  const td       = today();
  const ws       = weekStart(0);

  const todayPartialLeaves = partialLeaves.filter(s=>s.date===td);
  const todaySick  = sick.find(s=>s.date===td);
  const todayLeave = leaves.find(l=>l.status==='approved'&&l.from<=td&&l.to>=td);
  const todayHoliday = getList('publicHolidays').find(h=>h.date===td);
  const isGrantedHoliday = !!(todayHoliday && (todayHoliday.staffIds||[]).map(String).includes(String(emp.id)));

  // ── BREAK TRACKING ─────────────────────────────────────────────
  // Sort all clock events by ts (falling back to time string) so ordering is reliable
  const ce = getList('clockEvents')
    .filter(e=>isMyEmpId_(e.empId)&&e.date===td)
    .sort((a,b)=>(a.ts||a.time||'').localeCompare(b.ts||b.time||''));

  // A mid-day partial leave produces TWO separate working shift rows for
  // today (e.g. 9-12 and 2-5 either side of the leave window), not one —
  // picking "today's shift" with a plain .find() grabs whichever happens to
  // come first in the array, which can be the wrong segment (wrong hours,
  // wrong break allowance) once the person has clocked out for their leave
  // and come back to clock in again. Resolve the segment actually "in play"
  // right now the same way the Dukasa Clock itself does: prefer the one
  // tagged on a still-open clock-in, else the earliest one with no clock-out
  // tagged to it yet, else fall back to whichever segment the clock covers.
  const todayShiftsAll = normalShifts.filter(s=>s.date===td).sort((a,b)=>(a.start||'').localeCompare(b.start||''));
  let todayShift = todayShiftsAll[0] || null;
  if (todayShiftsAll.length > 1) {
    const lastClockIn = [...ce].reverse().find(e=>e.type==='clock-in');
    const lastClockOut = [...ce].reverse().find(e=>e.type==='clock-out');
    const stillClockedIn = lastClockIn && (!lastClockOut || (lastClockIn.ts||'') > (lastClockOut.ts||''));
    if (stillClockedIn && lastClockIn.shiftId) {
      todayShift = todayShiftsAll.find(s=>String(s.id)===String(lastClockIn.shiftId)) || todayShift;
    } else {
      const doneIds = new Set(ce.filter(e=>e.type==='clock-out'&&e.shiftId).map(e=>String(e.shiftId)));
      const pending = todayShiftsAll.find(s=>!doneIds.has(String(s.id)));
      if (pending) todayShift = pending;
      else {
        const nowT = new Date().toTimeString().slice(0,5);
        todayShift = todayShiftsAll.find(s=>nowT>=s.start&&nowT<s.end)
          || todayShiftsAll.find(s=>nowT<s.start)
          || todayShiftsAll[todayShiftsAll.length-1];
      }
    }
  }

  // Pair up break-start / break-end events chronologically
  // This correctly handles multiple breaks in one shift
  function calcBreakSessions(events) {
    const sessions = [];
    let pending = null;
    for (const e of events) {
      if (e.type==='break-start') { pending = e; }
      else if (e.type==='break-end' && pending) { sessions.push({start:pending, end:e}); pending=null; }
    }
    if (pending) sessions.push({start:pending, end:null}); // currently on break
    return sessions;
  }

  const breakSessions = calcBreakSessions(ce);
  const activeBreak   = breakSessions.find(s=>!s.end);  // currently on break
  const onBreak       = !!activeBreak;

  // Total break minutes used (completed sessions)
  const usedBreakMins = breakSessions
    .filter(s=>s.end)
    .reduce((sum, s)=>{
      const startMs = s.start.ts ? new Date(s.start.ts).getTime() : 0;
      const endMs   = s.end.ts   ? new Date(s.end.ts).getTime()   : 0;
      return sum + (endMs > startMs ? Math.floor((endMs-startMs)/60000) : 0);
    }, 0);

  // Break rules from shift length — must match the Manager Portal's own
  // calcBreakMin() exactly (>8h: 50, 6-8h: 40, 3-6h: 10, under 3h: none),
  // so the same shift always gets the same break allowance everywhere.
  // This used to treat ANY shift under 8 gross hours as a flat 30 min,
  // which overstated the break for a short shift (e.g. 3-6h) and — more
  // to the point of what was reported — understated it for the very
  // common 6-8h bracket: a 7.5h rostered day was shown 30 min instead of
  // the correct 40.
  function shiftBreakInfo(shift) {
    if(!shift) return {total:30};
    const grossHrs = (parseTime(shift.end)-parseTime(shift.start))/60;
    if(grossHrs > 8)  return {total:50};
    if(grossHrs >= 6) return {total:40};
    if(grossHrs >= 3) return {total:10};
    return {total:0};
  }
  const breakInfo      = shiftBreakInfo(todayShift);
  const remainingMins  = Math.max(0, breakInfo.total - usedBreakMins);
  const hasBreakLeft   = remainingMins > 0;

  // Build break history lines for display
  const breakHistory = breakSessions.filter(s=>s.end).map(s=>`${s.start.time}–${s.end.time}`).join(', ');

// Break status is rendered INSIDE the "Today's shift" card (as a divided
// sub-section), not as its own separate floating card — it's a state of
// today's shift, not an independent feature. Built here, consumed below
// by todayCard. The #break-timer-banner / #break-elapsed /
// #break-remaining-label ids are kept as-is since the live countdown timer
// elsewhere on the page targets them directly.
let breakInline = '';

if (onBreak && activeBreak) {
  const bs = activeBreak.start;

  const startIso =
    bs.ts ||
    (bs.date && bs.time
      ? bs.date + 'T' + bs.time + ':00'
      : null);

  const startTimeLabel = bs.time || '';

  breakInline = `
    <div id="break-timer-banner" class="break-inline" data-start="${startIso || ''}" data-total="${remainingMins}">
      <div class="break-inline-row">
        <span class="status-icon status-icon-amber">☕</span>
        <div class="status-body">
          <div class="status-title">On break${startTimeLabel ? ' · started ' + startTimeLabel : ''}</div>
          <div class="status-sub"><span id="break-elapsed">00:00</span> elapsed</div>
        </div>
        <span id="break-remaining-label" class="badge badge-amber">${remainingMins > 0 ? remainingMins + ' min left' : 'Time used'}</span>
      </div>
      ${breakHistory ? `<div class="break-sub" style="margin-top:6px">Previous: ${breakHistory}</div>` : ''}
    </div>
  `;

} else if (!onBreak && breakSessions.length > 0 && todayShift) {

  breakInline = `
    <div class="break-inline">
      <div class="break-inline-row">
        <span class="status-icon ${hasBreakLeft ? 'status-icon-purple' : 'status-icon-amber'}">☕</span>
        <div class="status-body">
          <div class="status-title">Break</div>
          <div class="status-sub">Used ${usedBreakMins} of ${breakInfo.total} min${breakHistory ? ' · ' + breakHistory : ''}</div>
        </div>
        <span class="badge ${hasBreakLeft ? 'badge-purple' : 'badge-amber'}">${remainingMins} min left</span>
      </div>
    </div>
  `;
}

  // Show break info in Today's shift card. If the manager has set this staff
  // member's scheduled lunch break time for today's weekday, show the exact
  // time it's rostered for; otherwise fall back to just the duration.
  function fmtBreakTime_(hhmm) {
    const [h, m] = (hhmm || '').split(':').map(Number);
    if (Number.isNaN(h)) return '';
    const d = new Date(); d.setHours(h, m || 0, 0, 0);
    return d.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
  }
  const todayDow = FDOW(td).slice(0, 3);
  const scheduledBreak = state.emp?.break_schedule?.[todayDow];
  const breakMinTotal = todayShift ? (todayShift.breakMin || breakInfo.total) : 0;
  const breakLine = todayShift
    ? (scheduledBreak?.time
        ? `Break at ${fmtBreakTime_(scheduledBreak.time)} · ${scheduledBreak.min || breakMinTotal} min`
        : `${breakMinTotal} min break`)
    : '';

  let todayCard;
  // A working shift (even a shortened one, after a partial leave/sick segment
  // has carved out part of the day) is the authoritative source for today —
  // check it before the full-day sick/leave banners, which used to win even
  // when the person actually still worked part of the day.
  if (todayShift) {
const h = shiftHrs(todayShift);
    todayCard=`<div class="card card-purple">
      <div style="font-size:.72rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--purple);margin-bottom:4px">Today's shift</div>
      <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.9rem;letter-spacing:-.03em;color:var(--text)">${esc(todayShift.start)} – ${esc(todayShift.end)}</div>
      <div class="list-copy" style="margin-top:3px">${breakLine} · ${h.toFixed(1)} hrs</div>
      ${todayPartialLeaves.length ? `
  <div style="margin-top:10px;display:flex;flex-direction:column;gap:5px;align-items:flex-start">
    ${todayPartialLeaves.map(pl=>`
      <span class="badge badge-amber">Partial leave – ${esc(pl.leaveType || pl.leave_type || pl.status || 'Leave')}: ${esc(pl.start)}–${esc(pl.end)}</span>
    `).join('')}
  </div>
` : ''}
      ${breakInline ? `<div class="card-divider"></div>${breakInline}` : ''}
    </div>`;
  } else if (todaySick) {
    todayCard=`<div class="card card-compact card-red status-row"><span class="status-icon status-icon-red">🤒</span><span class="status-title">Sick day recorded today</span></div>`;
  } else if (todayLeave) {
    todayCard=`<div class="card card-compact card-green status-row"><span class="status-icon status-icon-green">🏖</span><span class="status-title">On approved leave today</span></div>`;
  } else if (isGrantedHoliday) {
    todayCard=`<div class="card card-compact card-blue status-row"><span class="status-icon status-icon-blue">🎉</span><div class="status-body"><span class="status-title">Public holiday – paid leave</span><div class="status-sub">${esc(todayHoliday.name)}</div></div></div>`;
  } else {
    todayCard=`<div class="card card-compact"><span class="helper-note">No shift scheduled today.</span></div>`;
  }

  // A public holiday is worth flagging to every staff member, whether or not
  // they've been granted leave for it (e.g. so a casual rostered on knows to
  // expect it) — shown separately from the main status card above.
  const holidayBanner = (todayHoliday && !isGrantedHoliday)
    ? `<div class="card card-compact card-blue status-row"><span class="status-icon status-icon-blue">🎉</span><div class="status-body"><span class="status-title">Today is a public holiday</span><div class="status-sub">${esc(todayHoliday.name)}</div></div></div>`
    : '';

  // ── ANNOUNCEMENTS ──────────────────────────────────────────
  // Home only ever teases an ACTIVE announcement (today or upcoming) — a
  // past one has nothing left to act on, so it's clutter here. The full
  // history (including past) still lives on the dedicated Announcements
  // page via "View all". With nothing active, a plain placeholder shows
  // instead of silently surfacing the most recent past one.
  const activeAnns = myAnnouncements_()
    .filter(a=>{
      const d = a.date && String(a.date).match(/^\d{4}-\d{2}-\d{2}$/) ? a.date : null;
      return !d || d >= td; // no date at all = always active; dated ones must be today/future
    })
    .sort((a,b)=>(a.date||"").localeCompare(b.date||""));

  const annSection = `
    <div class="section-label" style="display:flex;align-items:center;gap:6px">
      <span>📣 Announcements</span>
      ${activeAnns.length ? `<span class="count-pill">${activeAnns.length}</span>` : ''}
      <span class="section-link" onclick="window.nav('announcements')">View all ›</span>
    </div>
    <div class="info-grid" style="margin-bottom:4px">
      ${activeAnns.length ? activeAnns.slice(0,1).map(a=>{
        const annDate = a.date && String(a.date).match(/^\d{4}-\d{2}-\d{2}$/) ? a.date : null;
        const dateObj = annDate ? new Date(annDate+'T00:00:00') : null;
        const dateLabel = dateObj ? dateObj.toLocaleDateString('en-AU',{weekday:'short',day:'numeric',month:'short'}) : (a.date||'');
        const isToday = annDate===td;
        const isTomorrow = annDate===addDays(td,1);
        const relLabel = isToday?' · Today':isTomorrow?' · Tomorrow':'';
        return `<div class="card list-card list-card-accent" onclick="openAnnPopup('${a.id}')">
          <div style="flex:1;min-width:0">
            <div class="list-title" style="font-size:.95rem">${esc(a.title)}</div>
            <div class="list-copy" style="margin-top:3px;font-size:.8rem">${dateLabel?`📅 ${esc(dateLabel)}${esc(relLabel)}`:''}${a.time?` · 🕐 ${esc(a.time)}`:''}</div>
          </div>
          <div class="list-chevron">›</div>
        </div>`;
      }).join('') : `<div class="helper-note" style="cursor:pointer" onclick="window.nav('announcements')">Nothing active right now — view past announcements ›</div>`}
    </div>`;

  // ── TEAM MEETINGS ─────────────────────────────────────────────
  // Home only teases a RECENT or unread meeting note (last 14 days, or
  // never acknowledged) — an old, already-read note is nothing new to
  // surface here. Everything (including older notes) is still on the
  // dedicated Team Meetings page via "View all".
  const MEETING_RECENCY_DAYS = 14;
  const allMeetingNotes = myMeetingNotes_()
    .slice().sort((a,b)=>(b.meetingDate||b.meeting_date||'').localeCompare(a.meetingDate||a.meeting_date||''));
  const myAckedNoteIds = new Set(getList('meetingNoteAcks').filter(a=>isMyEmpId_(a.staffId)).map(a=>String(a.noteId)));
  const unackedCount = allMeetingNotes.filter(m=>!myAckedNoteIds.has(String(m.id))).length;
  const recentMeetingNotes = allMeetingNotes.filter(m=>{
    if(!myAckedNoteIds.has(String(m.id))) return true; // unread, however old
    const mDate = m.meetingDate || m.meeting_date;
    return mDate && mDate >= addDays(td, -MEETING_RECENCY_DAYS);
  });

  const meetingSection = `
    <div class="section-label" style="display:flex;align-items:center;gap:6px">
      <span>📋 Team Meetings</span>
      ${unackedCount ? `<span class="count-pill count-pill-red">${unackedCount} to read</span>` : ''}
      <span class="section-link" onclick="window.nav('teammeetings')">View all ›</span>
    </div>
    <div class="info-grid" style="margin-bottom:4px">
      ${recentMeetingNotes.length ? recentMeetingNotes.slice(0,1).map(m=>{
        const mDate = m.meetingDate || m.meeting_date;
        const dateLabel = mDate ? FDS(mDate) : '';
        const isUnacked = !myAckedNoteIds.has(String(m.id));
        return `<div class="card list-card list-card-accent${isUnacked?' list-card-accent-red':''}" onclick="openMeetingNotePopup('${m.id}')">
          <div style="flex:1;min-width:0">
            <div class="list-title" style="font-size:.95rem">${esc(m.title)}${isUnacked?' <span style="font-size:.7rem;font-weight:700;color:var(--red);vertical-align:middle">● unread</span>':''}</div>
            <div class="list-copy" style="margin-top:3px;font-size:.8rem">${dateLabel?`📅 ${esc(dateLabel)}`:''}${m.uploadedBy?` · ${esc(m.uploadedBy)}`:''}</div>
          </div>
          <div class="list-chevron">›</div>
        </div>`;
      }).join('') : `<div class="helper-note" style="cursor:pointer" onclick="window.nav('teammeetings')">Nothing new — view past meeting notes ›</div>`}
    </div>`;

  // ── TEAM CALENDAR ─────────────────────────────────────────────
  const upcomingEvents = myCalendarEvents_()
    .filter(e => (e.endDate || e.date) >= td)
    .sort((a,b)=>(a.date||"").localeCompare(b.date||""));

  const calSection = `
    <div class="section-label" style="display:flex;align-items:center;gap:6px">
      <span>📅 Team Calendar</span>
      <span class="section-link" onclick="window.nav('calendar')">View all ›</span>
    </div>
    <div class="info-grid" style="margin-bottom:4px">
      ${upcomingEvents.length ? upcomingEvents.slice(0,1).map(e=>{
        const dateLabel = e.date ? FDS(e.date) : '';
        const isToday = e.date===td;
        const isTomorrow = e.date===addDays(td,1);
        const relLabel = isToday?' · Today':isTomorrow?' · Tomorrow':'';
        return `<div class="card list-card list-card-accent" onclick="window.nav('calendar')">
          <div style="flex:1;min-width:0">
            <div class="list-title" style="font-size:.95rem">${esc(e.title)}</div>
            <div class="list-copy" style="margin-top:3px;font-size:.8rem">📅 ${esc(dateLabel)}${esc(relLabel)}${e.endDate&&e.endDate!==e.date?` – ${esc(FDS(e.endDate))}`:''}${e.time?` · 🕐 ${esc(e.time)}`:''}</div>
          </div>
          <div class="list-chevron">›</div>
        </div>`;
      }).join('') : `<div class="helper-note" style="cursor:pointer" onclick="window.nav('calendar')">No upcoming events — view full calendar ›</div>`}
    </div>`;

  const week = Array.from({length:7},(_,i)=>{
    const ds=addDays(ws,i); const d=new Date(ds+'T00:00:00');
    return {dow:d.toLocaleDateString('en-AU',{weekday:'short'}),num:d.getDate(),ds,
      hasShift:shifts.some(s=>s.date===ds), isSick:sick.some(s=>s.date===ds), isToday:ds===td};
  });

  const pendingOTSection = pendingOT.length ? `
    <div class="section-label" style="display:flex;align-items:center;gap:6px">
      <span>⏰ Overtime awaiting your response</span>
      <span class="count-pill">${pendingOT.length}</span>
    </div>
    <div class="info-grid" style="margin-bottom:4px">
      ${pendingOT.map(o=>`
        <div class="card list-card" style="align-items:flex-start">
          <div style="flex:1;min-width:0">
            <div class="list-title">${esc(FDS(o.date))} · ${esc(o.start||'')} – ${esc(o.end||'')}</div>
            ${o.reason?`<div class="list-copy">${esc(o.reason)}</div>`:''}
          </div>
          <div style="display:flex;flex-direction:column;gap:7px;align-items:flex-end">
            <span class="badge badge-amber">Awaiting your response</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">
              <button class="btn btn-primary btn-sm" type="button" onclick="respondManagerOT('${o.id}', true)">Approve</button>
              <button class="btn btn-secondary btn-sm" type="button" onclick="respondManagerOT('${o.id}', false)">Decline</button>
            </div>
          </div>
        </div>
      `).join('')}
    </div>` : '';

  const pendingWeekendSection = pendingWeekendShifts.length ? `
    <div class="section-label" style="display:flex;align-items:center;gap:6px">
      <span>🗓️ Weekend shift requests awaiting your response</span>
      <span class="count-pill">${pendingWeekendShifts.length}</span>
    </div>
    <div class="info-grid" style="margin-bottom:4px">
      ${pendingWeekendShifts.map(r=>`
        <div class="card list-card" style="align-items:flex-start">
          <div style="flex:1;min-width:0">
            <div class="list-title">${esc(FDS(r.date))} · ${esc(r.start||'')} – ${esc(r.end||'')}</div>
            ${r.reason?`<div class="list-copy">${esc(r.reason)}</div>`:''}
          </div>
          <div style="display:flex;flex-direction:column;gap:7px;align-items:flex-end">
            <span class="badge badge-amber">Awaiting your response</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">
              <button class="btn btn-primary btn-sm" type="button" onclick="respondWeekendShift('${r.id}', true)">Approve</button>
              <button class="btn btn-secondary btn-sm" type="button" onclick="respondWeekendShift('${r.id}', false)">Decline</button>
            </div>
          </div>
        </div>
      `).join('')}
    </div>` : '';

  const upcoming = shifts.filter(s=>s.date>td).sort((a,b)=>(a.date||"").localeCompare(b.date||"")).slice(0,5);
  const now      = new Date();

  qs('#view-home').innerHTML=`
    <div class="page-header">
      <div>
        <h1 class="page-title">Hello, ${esc(emp.first || emp.last || 'there')}! 👋</h1>
        <div class="page-subtitle" id="home-date">${now.toLocaleDateString('en-AU',{weekday:'long',day:'numeric',month:'long'})}</div>
      </div>
      <div class="hero-time">
        <div class="hero-time-big" id="home-clock">${now.toLocaleTimeString('en-AU',{hour:'2-digit',minute:'2-digit'})}</div>
        <div class="hero-time-small">local time</div>
      </div>
    </div>
${todayCard}
${holidayBanner}
${pendingOTSection}
${pendingWeekendSection}
${(typeof chatBadgeCount_ === 'function' && chatBadgeCount_() > 0) ? `
  <div class="card card-purple card-action status-row" onclick="window.nav('chat')">
    <span class="status-icon status-icon-purple">💬</span>
    <div class="status-body">
      <div class="status-title">You have unread messages</div>
      <div class="status-sub">${chatBadgeCount_()} chat${chatBadgeCount_()>1?'s':''} with something new.</div>
    </div>
    <span class="status-chevron">›</span>
  </div>
` : ''}
${outstandingMC ? `
  <div class="card card-red">
    <div class="status-row" style="margin-bottom:12px">
      <span class="status-icon status-icon-red">📋</span>
      <div class="status-body">
        <div class="status-title">Medical certificate required</div>
        <div class="status-sub">You were marked as sick on ${esc(FDS(outstandingMC.date))}. Please upload your medical certificate when available.</div>
      </div>
    </div>
    <button class="btn btn-primary" onclick="openMC('${esc(outstandingMC.id)}','${esc(outstandingMC.date)}')">Upload medical certificate</button>
  </div>
` : ''}
${annSection}
    ${meetingSection}
    ${calSection}
    <div class="quiet-link-row" onclick="window.nav('uniform')">
      <span>🧺 Order uniform</span>
      <span class="status-chevron">›</span>
    </div>
    <div class="section-label">This week at a glance</div>
    <div class="week-strip">
      ${week.map(d=>`
        <div class="week-pill ${d.isToday?'active':''}">
          <span class="week-pill-name">${esc(d.dow)}</span>
          <span class="week-pill-num">${d.num}</span>
          ${d.hasShift&&!d.isSick?'<span style="display:block;width:5px;height:5px;border-radius:50%;background:var(--purple);margin:3px auto 0;opacity:.5"></span>':''}
          ${d.isSick?'<span style="font-size:9px;display:block;margin-top:2px">🤒</span>':''}
        </div>`).join('')}
    </div>
    <div class="section-label">Upcoming shifts</div>
    <div class="info-grid">
      ${upcoming.length?upcoming.map(s=>{
        const dayLabel = FDOW(s.date);
        const dateLabel = FDS(s.date);
        const hrs = shiftHrs(s);
        const grossMins2 = parseTime(s.end)-parseTime(s.start);
        const totalBreak2 = grossMins2/60>8?50:grossMins2/60>=8?40:30;
        return `<div class="card list-card card-action" onclick="openDayRoster('${s.date}')">
          <div>
            <div class="list-title">${dayLabel?esc(dayLabel)+', ':''} ${esc(dateLabel)}</div>
            <div class="list-copy">${esc(s.start||'?')} – ${esc(s.end||'?')} · ${totalBreak2}min break</div>
          </div>
          <div class="list-meta">${isNaN(hrs)?'':hrs.toFixed(1)+'h'}</div>
        </div>`;
      }).join(''):'<div class="helper-note">No upcoming shifts scheduled.</div>'}
    </div>`;

}

window.openAnnPopup = function(annId) {
  const allAnns = getList('announcements');
  const a = allAnns.find(x => x.id === annId);
  if (!a) return;
  const existing = qs('#ann-popup');
  if (existing) existing.remove();

  const dateObj   = new Date(a.date+'T00:00:00');
  const dateFull  = dateObj.toLocaleDateString('en-AU',{weekday:'long',day:'numeric',month:'long',year:'numeric'});
  const rolesLabel = (a.roles||[]).join(', ') || 'All Staff';
  const audienceLabel = (a.staffIds&&a.staffIds.length>0) ? 'Selected staff members' : rolesLabel;
  const isToday   = a.date === today();
  const isTomorrow = a.date === addDays(today(),1);
  const relBadge  = isToday
    ? `<span style="background:#EEEDFE;color:#534AB7;font-size:.75rem;font-weight:700;padding:2px 10px;border-radius:20px;margin-left:8px">Today</span>`
    : isTomorrow
    ? `<span style="background:#FAEEDA;color:#BA7517;font-size:.75rem;font-weight:700;padding:2px 10px;border-radius:20px;margin-left:8px">Tomorrow</span>`
    : '';

  const popup = document.createElement('div');
  popup.id = 'ann-popup';
  popup.style.cssText = 'position:fixed;inset:0;z-index:500;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,.45);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);animation:fadeIn .2s ease';
  popup.innerHTML = `
    <div style="width:100%;max-width:520px;background:#fff;border-radius:22px 22px 0 0;max-height:88vh;display:flex;flex-direction:column;animation:slideUp .28s cubic-bezier(.22,1,.36,1)">
      <!-- Purple header bar -->
      <div style="background:#534AB7;padding:20px 22px 18px;flex-shrink:0;border-radius:22px 22px 0 0">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px">
          <div style="flex:1">
            <div style="font-size:.7rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#AFA9EC;margin-bottom:5px">📣 Announcement</div>
            <div style="font-size:1.25rem;font-weight:700;color:#fff;line-height:1.25">${esc(a.title)}</div>
          </div>
          <button onclick="document.getElementById('ann-popup').remove()" style="background:rgba(255,255,255,.15);border:none;color:#fff;border-radius:50%;width:32px;height:32px;font-size:18px;cursor:pointer;flex-shrink:0;display:flex;align-items:center;justify-content:center;line-height:1">×</button>
        </div>
      </div>
      <!-- Details -->
      <div style="padding:18px 22px;overflow-y:auto;flex:1;-webkit-overflow-scrolling:touch">
        <div style="display:flex;flex-direction:column;gap:10px">
          <div style="display:flex;align-items:center;gap:10px">
            <span style="font-size:1.2rem">📅</span>
            <div>
              <div style="font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#98988f">Date</div>
              <div style="font-size:.95rem;font-weight:600;color:#181816;margin-top:1px">${esc(dateFull)}${relBadge}</div>
            </div>
          </div>
          ${a.time?`<div style="display:flex;align-items:center;gap:10px">
            <span style="font-size:1.2rem">🕐</span>
            <div>
              <div style="font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#98988f">Time</div>
              <div style="font-size:.95rem;font-weight:600;color:#181816;margin-top:1px">${esc(a.time)}</div>
            </div>
          </div>`:''}
          ${a.location?`<div style="display:flex;align-items:center;gap:10px">
            <span style="font-size:1.2rem">📍</span>
            <div>
              <div style="font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#98988f">Location</div>
              <div style="font-size:.95rem;font-weight:600;color:#181816;margin-top:1px">${esc(a.location)}</div>
            </div>
          </div>`:''}
          <div style="display:flex;align-items:center;gap:10px">
            <span style="font-size:1.2rem">👥</span>
            <div>
              <div style="font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#98988f">Applies to</div>
              <div style="font-size:.9rem;color:#181816;margin-top:1px">${esc(audienceLabel)}</div>
            </div>
          </div>
          ${a.desc?`<div style="border-top:1px solid #e8e7e1;padding-top:12px;margin-top:2px">
            <div style="font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#98988f;margin-bottom:6px">Details</div>
            <div style="font-size:.9rem;color:#3a3a35;line-height:1.55;white-space:pre-wrap">${esc(a.desc)}</div>
          </div>`:''}
        </div>
        <div style="border-top:1px solid #e8e7e1;padding-top:14px;margin-top:18px">
          <div data-ack-react>${annPopupAckReactHTML_(a.id)}</div>
        </div>
      </div>
      <div style="padding:14px 22px calc(14px + env(safe-area-inset-bottom,0px));flex-shrink:0;border-top:1px solid rgba(24,24,22,.06)">
        <button onclick="document.getElementById('ann-popup').remove()" class="btn btn-secondary" style="width:100%">Close</button>
      </div>
    </div>`;

  // Tap backdrop to dismiss
  popup.addEventListener('click', e=>{ if(e.target===popup) popup.remove(); });
  document.body.appendChild(popup);
};

function annPopupAckReactHTML_(annId) {
  const myAck = myAnnouncementAck_(annId);
  return `
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      ${myAck?.ackedAt
        ? `<span style="font-size:.78rem;font-weight:600;color:#0F6E56;background:#EAF7F1;border-radius:20px;padding:4px 10px">✓ Acknowledged</span>`
        : `<button class="btn btn-sm" style="background:#534AB7;color:#fff;border-color:#534AB7" onclick="acknowledgeAnnouncement('${annId}')">✓ Acknowledge</button>`}
      <div style="display:flex;gap:2px">
        ${ANNOUNCEMENT_REACTION_EMOJIS.map(e=>`<button onclick="reactToAnnouncement('${annId}','${e}')" style="border:none;background:${myAck?.emoji===e?'#efeee9':'transparent'};border-radius:8px;font-size:1.1rem;padding:3px 5px;cursor:pointer;line-height:1">${e}</button>`).join('')}
      </div>
    </div>`;
}

function myMeetingNoteAck_(noteId) {
  const emp = state.emp;
  return getList('meetingNoteAcks').find(a =>
    String(a.noteId) === String(noteId) && isMyEmpId_(a.staffId)
  );
}

// Fire-and-forget — logged when staff open the PDF, so the manager can see who's
// actually opened it (not just who ticked "I've read this"). Doesn't block or
// delay the PDF opening in its new tab either way.
window.logMeetingNotePdfView = function(noteId) {
  const emp = state.emp;
  if (!emp) return;
  supabase.from('meeting_note_pdf_views').insert({
    note_id: noteId,
    staff_id: emp.id,
    staff_name: `${emp.first || ''} ${emp.last || ''}`.trim(),
    viewed_at: new Date().toISOString()
  }).then(({ error }) => { if (error) console.warn('PDF view log failed:', error.message); });
};

window.acknowledgeMeetingNote = async function(noteId) {
  const emp = state.emp;
  const btn = qs('#mn-ack-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const { error } = await supabase.from('meeting_note_acks').upsert({
      note_id: noteId,
      staff_id: emp.id,
      staff_name: `${emp.first || ''} ${emp.last || ''}`.trim(),
      acked_at: new Date().toISOString()
    }, { onConflict: 'note_id,staff_id' });
    if (error) throw error;

    // Reflect immediately in the local cache so the badge updates without a full resync.
    const acks = getList('meetingNoteAcks').filter(a =>
      !(String(a.noteId) === String(noteId) && isMyEmpId_(a.staffId))
    );
    acks.push({ noteId, staffId: emp.id, staffName: `${emp.first || ''} ${emp.last || ''}`.trim(), ackedAt: new Date().toISOString() });
    state.allData['rx3_meetingNoteAcks'] = JSON.stringify(acks);

    openMeetingNotePopup(noteId);
    renderHome();
    renderTeamMeetingsPage();
  } catch(e) {
    alert('Could not save your acknowledgement: ' + (e.message || e));
    if (btn) { btn.disabled = false; btn.textContent = "✓ I've read this"; }
  }
};

function meetingNoteCommentsHTML_(noteId) {
  const comments = getList('meetingNoteComments')
    .filter(c => String(c.noteId) === String(noteId))
    .sort((a,b) => (a.createdAt||'').localeCompare(b.createdAt||''));
  if (!comments.length) return `<div style="font-size:.82rem;color:#98988f">No comments yet — be the first to react.</div>`;
  return comments.map(c => `
    <div style="background:#f5f4f0;border-radius:12px;padding:8px 12px">
      <div style="font-size:.78rem;font-weight:700;color:#181816">${esc(c.staffName || 'Staff')} <span style="font-weight:400;color:#98988f;font-size:.72rem">${esc(new Date(c.createdAt).toLocaleDateString('en-AU',{day:'numeric',month:'short'}))}</span></div>
      <div style="font-size:.85rem;color:#3a3a35;margin-top:2px;white-space:pre-wrap">${esc(c.comment)}</div>
    </div>`).join('');
}

window.postMeetingNoteComment = async function(noteId) {
  const emp = state.emp;
  const input = qs('#mn-comment-input');
  const text = (input?.value || '').trim();
  if (!text) return;
  const sendBtn = qs('#mn-comment-send');
  if (sendBtn) sendBtn.disabled = true;
  try {
    const id = 'mnc' + Date.now() + Math.random().toString(36).slice(2,6);
    const row = {
      id,
      note_id: noteId,
      staff_id: emp.id,
      staff_name: `${emp.first || ''} ${emp.last || ''}`.trim(),
      comment: text,
      created_at: new Date().toISOString()
    };
    const { error } = await supabase.from('meeting_note_comments').insert(row);
    if (error) throw error;

    const comments = getList('meetingNoteComments');
    comments.push({ id, noteId, staffId: emp.id, staffName: row.staff_name, comment: text, createdAt: row.created_at });
    state.allData['rx3_meetingNoteComments'] = JSON.stringify(comments);

    if (input) input.value = '';
    const list = qs('#mn-comments-list');
    if (list) list.innerHTML = meetingNoteCommentsHTML_(noteId);
  } catch(e) {
    alert('Could not post your comment: ' + (e.message || e));
  } finally {
    if (sendBtn) sendBtn.disabled = false;
  }
};

window.openMeetingNotePopup = function(noteId) {
  const m = myMeetingNotes_().find(x => String(x.id) === String(noteId));
  if (!m) return;
  const existing = qs('#meeting-note-popup');
  if (existing) existing.remove();

  const mDate = m.meetingDate || m.meeting_date;
  const dateFull = mDate ? new Date(mDate+'T00:00:00').toLocaleDateString('en-AU',{weekday:'long',day:'numeric',month:'long',year:'numeric'}) : '';
  const fileUrl = m.fileUrl || m.file_url;
  const myAck = myMeetingNoteAck_(noteId);

  const popup = document.createElement('div');
  popup.id = 'meeting-note-popup';
  popup.style.cssText = 'position:fixed;inset:0;z-index:500;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,.45);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);animation:fadeIn .2s ease';
  popup.innerHTML = `
    <div style="width:100%;max-width:520px;background:#fff;border-radius:22px 22px 0 0;max-height:88vh;display:flex;flex-direction:column;animation:slideUp .28s cubic-bezier(.22,1,.36,1)">
      <div style="background:#534AB7;padding:20px 22px 18px;flex-shrink:0;border-radius:22px 22px 0 0">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px">
          <div style="flex:1">
            <div style="font-size:.7rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#AFA9EC;margin-bottom:5px">📋 Team Meeting</div>
            <div style="font-size:1.25rem;font-weight:700;color:#fff;line-height:1.25">${esc(m.title)}</div>
          </div>
          <button onclick="document.getElementById('meeting-note-popup').remove()" style="background:rgba(255,255,255,.15);border:none;color:#fff;border-radius:50%;width:32px;height:32px;font-size:18px;cursor:pointer;flex-shrink:0;display:flex;align-items:center;justify-content:center;line-height:1">×</button>
        </div>
      </div>
      <div style="padding:18px 22px;overflow-y:auto;flex:1;-webkit-overflow-scrolling:touch">
        <div style="display:flex;flex-direction:column;gap:10px">
          ${dateFull?`<div style="display:flex;align-items:center;gap:10px">
            <span style="font-size:1.2rem">📅</span>
            <div>
              <div style="font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#98988f">Meeting date</div>
              <div style="font-size:.95rem;font-weight:600;color:#181816;margin-top:1px">${esc(dateFull)}</div>
            </div>
          </div>`:''}
          ${m.uploadedBy?`<div style="display:flex;align-items:center;gap:10px">
            <span style="font-size:1.2rem">👤</span>
            <div>
              <div style="font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#98988f">Uploaded by</div>
              <div style="font-size:.9rem;color:#181816;margin-top:1px">${esc(m.uploadedBy)}</div>
            </div>
          </div>`:''}
          ${m.summary?`<div style="border-top:1px solid #e8e7e1;padding-top:12px;margin-top:2px">
            <div style="font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#98988f;margin-bottom:6px">Summary</div>
            <div style="font-size:.9rem;color:#3a3a35;line-height:1.55;white-space:pre-wrap">${esc(m.summary)}</div>
          </div>`:''}
        </div>
        ${fileUrl?`<a href="${fileUrl}" target="_blank" rel="noopener" class="btn btn-primary" style="width:100%;margin-top:18px;display:block;text-align:center;text-decoration:none" onclick="logMeetingNotePdfView('${m.id}')">📄 View PDF</a>`:''}
        ${myAck
          ? `<div style="margin-top:10px;padding:10px 12px;background:#EAF7F1;color:#0F6E56;border-radius:12px;font-size:.85rem;font-weight:600;display:flex;align-items:center;gap:8px">✓ You acknowledged this on ${esc(new Date(myAck.ackedAt).toLocaleDateString('en-AU',{day:'numeric',month:'short',year:'numeric'}))}</div>`
          : `<button id="mn-ack-btn" class="btn" style="width:100%;margin-top:10px;background:#534AB7;color:#fff;border-color:#534AB7" onclick="acknowledgeMeetingNote('${m.id}')">✓ I've read this</button>`
        }

        <div style="border-top:1px solid #e8e7e1;padding-top:14px;margin-top:18px">
          <div style="font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#98988f;margin-bottom:8px">Comments</div>
          <div id="mn-comments-list" style="display:flex;flex-direction:column;gap:8px;margin-bottom:10px">${meetingNoteCommentsHTML_(noteId)}</div>
          <div style="display:flex;gap:8px;align-items:flex-end">
            <textarea id="mn-comment-input" rows="1" placeholder="Add a comment or question…" style="flex:1;resize:none;border:1px solid #e0dfd8;border-radius:12px;padding:10px 12px;font-size:.85rem;font-family:inherit;min-height:40px;box-sizing:border-box"></textarea>
            <button id="mn-comment-send" class="btn btn-primary btn-sm" style="min-height:40px" onclick="postMeetingNoteComment('${m.id}')">Send</button>
          </div>
        </div>
      </div>
      <div style="padding:14px 22px calc(14px + env(safe-area-inset-bottom,0px));flex-shrink:0;border-top:1px solid rgba(24,24,22,.06)">
        <button onclick="document.getElementById('meeting-note-popup').remove()" class="btn btn-secondary" style="width:100%">Close</button>
      </div>
    </div>`;

  popup.addEventListener('click', e=>{ if(e.target===popup) popup.remove(); });
  document.body.appendChild(popup);
};

// ── ROSTER ─────────────────────────────────────────────────────
function renderRoster() {
  const emp      = state.emp;
  const ws       = weekStart(state.weekOffset);
  const we       = addDays(ws,6);
  const td       = today();

  const myShifts = getList('shifts').filter(s=>isMyEmpId_(s.empId)&&s.published&&!(s.entryType==='leave'||s.entry_type==='leave'));
  const myPartialLeaves = getList('shifts').filter(s=>isMyEmpId_(s.empId)&&s.published&&(s.entryType==='leave'||s.entry_type==='leave'));
  const mySick   = getList('sickDays').filter(s=>isMyEmpId_(s.empId));
  const myLeaves = getList('leaveRequests').filter(l=>isMyEmpId_(l.empId)&&l.status==='approved');
  const myHolidays = getList('publicHolidays');
  const wkTot    = myShifts.filter(s=>s.date>=ws&&s.date<=we).reduce((t,s)=>t+shiftHrs(s),0);

  const days = Array.from({length:7},(_,i)=>{
    const ds = addDays(ws,i);
    const hol = myHolidays.find(h=>h.date===ds);
    return {
      ds,
      myShift: myShifts.find(s=>s.date===ds),
      myPartialLeave: myPartialLeaves.find(s=>s.date===ds),
      mySick:  mySick.find(s=>s.date===ds),
      myLeave: myLeaves.find(l=>l.from<=ds&&l.to>=ds),
      holiday: hol,
      grantedHoliday: hol && (hol.staffIds||[]).map(String).includes(String(state.emp.id)) ? hol : null,
      isToday: ds===td
    };
  });

  qs('#view-roster').innerHTML=`
    <div class="page-header stack">
      <h1 class="page-title">Roster</h1>
      <div class="page-subtitle">${esc(FDS(ws))} – ${esc(FDS(we))} · ${wkTot.toFixed(1)} hrs this week</div>
      <div class="btn-row" style="margin-top:12px">
        <button class="btn btn-secondary btn-sm" onclick="rNav(-1)">‹ Prev</button>
        <button class="btn btn-secondary btn-sm" onclick="rNav(0)">Today</button>
        <button class="btn btn-secondary btn-sm" onclick="rNav(1)">Next ›</button>
      </div>
    </div>
    <div style="font-size:.75rem;color:#98988f;margin-bottom:10px;padding:0 2px">Tap any day to see the full team roster</div>
    <div class="info-grid">
      ${days.map(d=>{
        const dObj = new Date(d.ds+'T00:00:00');
        const dow  = dObj.toLocaleDateString('en-AU',{weekday:'short'}).toUpperCase();
        const num  = dObj.getDate();
        const mon  = dObj.toLocaleDateString('en-AU',{month:'short'});

let myStatus='Off', myTime='', chipStyle='';

// A remaining working shift (even one shortened by a partial leave/sick
// segment) takes priority — a same-day sick/leave record must not hide the
// hours actually worked, only the mySick/myLeave-with-no-shift case should
// show the full-day banner instead.
if (d.myShift) {
  const otAnnotations = Array.isArray(d.myShift.otAnnotations)
    ? d.myShift.otAnnotations
    : [];

  myStatus = (d.myShift.start || '') + '–' + (d.myShift.end || '');
  myTime = shiftHrs(d.myShift).toFixed(1) + 'h';

  d.otDesc = otAnnotations.length
    ? '<div style="font-size:.72rem;color:#3B6D11;margin-top:4px">OT approved: ' +
      otAnnotations.map(o => (o.start || '') + '–' + (o.end || '')).join(', ') +
      '</div>'
    : '';

  chipStyle='background:#EEEDFE;color:#534AB7;';

  if (d.myPartialLeave) {
    d.otDesc = (d.otDesc || '') +
      '<div style="font-size:.72rem;color:#712B13;margin-top:4px">Partial leave - ' +
      esc(d.myPartialLeave.leaveType || d.myPartialLeave.leave_type || d.myPartialLeave.status || 'Leave') +
      ': ' + esc(d.myPartialLeave.start || '') + '–' + esc(d.myPartialLeave.end || '') + '</div>';
  }

} else if (d.mySick) {
  myStatus='Sick';
  chipStyle='background:#FCEBEB;color:#791F1F;';

} else if (d.myLeave) {
  myStatus=(d.myLeave.type || 'Leave').replace(' Leave','');
  chipStyle='background:#FAEEDA;color:#633806;';

} else if (d.grantedHoliday) {
  myStatus='Public holiday';
  chipStyle='background:#E6F1FB;color:#0C447C;';
}

if (d.holiday && !d.myShift) {
  d.otDesc = (d.otDesc || '') +
    '<div style="font-size:.72rem;color:#0C447C;margin-top:4px">🎉 ' + esc(d.holiday.name) + '</div>';
}

        // Count total staff on this day (for the badge)
        const allShiftsDay = getList('shifts').filter(s=>s.date===d.ds&&s.published);
        const allLeaveDay  = getList('leaveRequests').filter(l=>l.status==='approved'&&l.from<=d.ds&&l.to>=d.ds);
        const teamCount    = new Set([...allShiftsDay.map(s=>s.empId),...allLeaveDay.map(l=>l.empId)]).size;

        const todayRing = d.isToday ? 'border:2px solid #534AB7;' : 'border:1px solid rgba(24,24,22,.09);';

        return `<div class="card" style="${todayRing}cursor:pointer;padding:14px 16px;margin-bottom:8px;-webkit-tap-highlight-color:transparent"
          onclick="openDayRoster('${d.ds}')">
          <div style="display:flex;align-items:center;gap:14px">
            <!-- Date column -->
            <div style="min-width:40px;text-align:center;flex-shrink:0">
              <div style="font-size:.6rem;font-weight:700;letter-spacing:.07em;color:${d.isToday?'#534AB7':'#98988f'}">${dow}</div>
              <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.75rem;line-height:1;color:${d.isToday?'#534AB7':'#181816'}">${num}</div>
              <div style="font-size:.65rem;color:#98988f">${mon}</div>
            </div>
            <!-- My status -->
            <div style="flex:1;min-width:0">
              ${chipStyle?`<span style="font-size:.78rem;font-weight:600;padding:2px 9px;border-radius:12px;${chipStyle}">${esc(myStatus)}</span>`:`<span style="font-size:.82rem;color:#98988f">Off</span>`}
              ${myTime?`<span style="font-size:.75rem;color:#58584e;margin-left:6px">${myTime}</span>`:''}
              ${d.otDesc || ''}
              ${d.myShift&&d.isToday?`<div style="margin-top:6px"><button class="btn btn-secondary btn-sm" style="font-size:.75rem" onclick="event.stopPropagation();openLate()">⏱ Running late?</button></div>`:''}
            </div>
            <!-- Team count badge + chevron -->
            <div style="display:flex;align-items:center;gap:8px;flex-shrink:0">
              ${teamCount>0?`<span style="font-size:.75rem;font-weight:700;background:var(--s2);color:#58584e;padding:2px 8px;border-radius:10px">${teamCount} on shift</span>`:''}
              <span style="color:#98988f;font-size:1.1rem">›</span>
            </div>
          </div>
        </div>`;
      }).join('')}
    </div>
    <div id="late-wrap"></div>`;
}

window.rNav = function(d) {
  if(d===0){ state.weekOffset=0; } else { state.weekOffset+=d; }
  renderRoster();
};

// ── DAY ROSTER POPUP ───────────────────────────────────────────
window.openDayRoster = function(ds) {
  const existing = qs('#day-roster-popup');
  if (existing) existing.remove();

  const allStaff  = getList('staff').sort((a,b)=>(a.first||'').localeCompare(b.first||''));
  // published may be boolean true, string "true", or 1 — accept all
  const isPublished = s => s.published===true||s.published==='true'||s.published===1;
  const isLeaveEntry = s => s.entryType==='leave'||s.entry_type==='leave';
  const allShiftsRaw = getList('shifts').filter(s=>{
    const d = cleanDate_(s.date||'');
    return d===ds && isPublished(s);
  });
  // Partial leave/sick segments are their own shift rows (entryType 'leave')
  // separate from any remaining working portion — they must never be
  // conflated with a real shift when deciding what to strike through.
  const allShifts = allShiftsRaw.filter(s=>!isLeaveEntry(s));
  const allLeaveSegments = allShiftsRaw.filter(isLeaveEntry);
  const allSick   = getList('sickDays').filter(s=>cleanDate_(s.date||'')===ds);
  const allLeaves = getList('leaveRequests').filter(l=>l.status==='approved'&&l.from<=ds&&l.to>=ds);

  const dObj    = new Date(ds+'T00:00:00');
  const dayFull = dObj.toLocaleDateString('en-AU',{weekday:'long',day:'numeric',month:'long',year:'numeric'});
  const isToday = ds===today();

  // Build unified team list: staff with shifts + staff on leave (no shift)
  const seen = {};
  const rows = [];

  // Staff with a real working shift first (sorted by start time) — a partial
  // leave/sick segment on the same day annotates the row, it never strikes
  // out hours that were actually worked.
  allShifts.slice().sort((a,b)=>(a.start||"").localeCompare(b.start||"")).forEach(s=>{
    const col     = allStaff.find(x=>normaliseId_(x.id)===normaliseId_(s.empId));
    if (!col) return;
    seen[s.empId] = true;
    const partialSeg = allLeaveSegments.find(seg=>seg.empId===s.empId);
    const isSick  = !partialSeg && allSick.some(sk=>sk.empId===s.empId);
    const onLeave = !partialSeg && allLeaves.find(l=>l.empId===s.empId);
const netH = shiftHrs(s).toFixed(1);
    const ini     = ((col.first||'')[0]||'')+((col.last||'')[0]||'');
    rows.push({col, s, isSick, onLeave, partialSeg, netH, ini, type:'shift'});
  });

  // Leave/sick segments whose entire original shift was consumed (no working
  // portion remains) — show as a leave row using the segment's own times.
  allLeaveSegments.forEach(seg=>{
    if (seen[seg.empId]) return;
    const col = allStaff.find(x=>normaliseId_(x.id)===normaliseId_(seg.empId));
    if (!col) return;
    seen[seg.empId] = true;
    const ini = ((col.first||'')[0]||'')+((col.last||'')[0]||'');
    rows.push({col, s:null, isSick:false, onLeave:null, partialSeg:seg, netH:'0', ini, type:'leave'});
  });

  // Then leave-only (no shift, no leave segment, that day)
  allLeaves.forEach(l=>{
    if (seen[l.empId]) return;
    const col = allStaff.find(x=>normaliseId_(x.id)===normaliseId_(l.empId));
    if (!col) return;
    const ini = ((col.first||'')[0]||'')+((col.last||'')[0]||'');
    rows.push({col, s:null, isSick:false, onLeave:l, partialSeg:null, netH:'0', ini, type:'leave'});
  });

  // Then anyone granted public holiday leave for this date who has neither a
  // shift nor any other leave/sick record.
  const holiday = getList('publicHolidays').find(h=>h.date===ds);
  if (holiday) {
    (holiday.staffIds||[]).forEach(empId=>{
      if (seen[empId]) return;
      const col = allStaff.find(x=>normaliseId_(x.id)===normaliseId_(empId));
      if (!col) return;
      seen[empId] = true;
      const ini = ((col.first||'')[0]||'')+((col.last||'')[0]||'');
      rows.push({col, s:null, isSick:false, onLeave:null, partialSeg:null, holidayGrant:holiday, netH:'0', ini, type:'holiday'});
    });
  }

  const rowsHTML = rows.length ? rows.map(r=>{
    const partialNote = r.partialSeg
      ? `<div style="font-size:.72rem;color:#712B13;margin-top:2px">Partial leave - ${esc(r.partialSeg.leaveType||r.partialSeg.leave_type||r.partialSeg.status||'Leave')}: ${esc(r.partialSeg.start||'')}–${esc(r.partialSeg.end||'')}</div>`
      : '';

    const badge = r.type==='holiday'
      ? `<span style="font-size:.72rem;background:#E6F1FB;color:#0C447C;padding:2px 9px;border-radius:10px;font-weight:600;flex-shrink:0">🎉 Public holiday</span>`
      : r.partialSeg
      ? ''
      : r.isSick
      ? `<span style="font-size:.72rem;background:#FCEBEB;color:#791F1F;padding:2px 9px;border-radius:10px;font-weight:600;flex-shrink:0">🤒 Sick</span>`
      : r.onLeave
      ? `<span style="font-size:.72rem;background:#FAEEDA;color:#633806;padding:2px 9px;border-radius:10px;font-weight:600;flex-shrink:0">🏖 ${esc((r.onLeave.type||'').replace(' Leave',''))}</span>`
      : '';

    const timeRow = r.type==='holiday'
      ? `<div style="font-size:.78rem;color:#58584e">Public holiday - paid leave</div>`
      : r.type==='leave'
      ? (r.partialSeg
          ? `<div style="font-size:.78rem;color:#58584e">Off all day</div>`
          : `<div style="font-size:.78rem;color:#58584e">On leave all day</div>`)
      : r.isSick||r.onLeave
      ? `<div style="font-size:.78rem;color:#58584e;text-decoration:line-through;opacity:.5">${esc(r.s.start)} – ${esc(r.s.end)}</div>`
      : `<div style="font-size:.78rem;color:#58584e">${esc(r.s.start)} – ${esc(r.s.end)} · ${r.netH}h</div>`;

    return `<div style="display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid rgba(24,24,22,.06)">
      <div style="width:36px;height:36px;border-radius:50%;background:${r.col.color||'#534AB7'}22;color:${r.col.color||'#534AB7'};display:flex;align-items:center;justify-content:center;font-size:.78rem;font-weight:700;flex-shrink:0">${esc(r.ini)}</div>
      <div style="flex:1;min-width:0">
        <div style="font-size:.9rem;font-weight:600;color:#181816">${esc(r.col.first)} ${esc(r.col.last)}</div>
        <div style="font-size:.72rem;color:#98988f">${esc(r.col.role||'')}</div>
        ${timeRow}
        ${partialNote}
      </div>
      ${badge}
    </div>`;
  }).join('') : `<div style="padding:24px 0;text-align:center;color:#98988f;font-size:.9rem">No shifts scheduled for this day.</div>`;

  const popup = document.createElement('div');
  popup.id = 'day-roster-popup';
  popup.style.cssText = 'position:fixed;inset:0;z-index:500;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,.45);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)';

  popup.innerHTML = `
    <div style="width:100%;max-width:520px;background:#fff;border-radius:22px 22px 0 0;max-height:85vh;display:flex;flex-direction:column;animation:slideUp .28s cubic-bezier(.22,1,.36,1)">
      <!-- Handle -->
      <div style="padding:12px 0 0;text-align:center;flex-shrink:0">
        <div style="width:36px;height:4px;background:rgba(24,24,22,.15);border-radius:2px;margin:0 auto"></div>
      </div>
      <!-- Header -->
      <div style="padding:16px 20px 12px;border-bottom:1px solid rgba(24,24,22,.08);flex-shrink:0;display:flex;align-items:flex-start;justify-content:space-between">
        <div>
          <div style="font-size:1.1rem;font-weight:700;color:#181816">${esc(dayFull)}</div>
          <div style="font-size:.82rem;color:#98988f;margin-top:2px">${rows.length} staff scheduled</div>
          ${holiday?`<div style="font-size:.78rem;font-weight:600;color:#0C447C;margin-top:4px">🎉 Public holiday - ${esc(holiday.name)}</div>`:''}
        </div>
        <button onclick="document.getElementById('day-roster-popup').remove()" style="width:32px;height:32px;border-radius:50%;background:rgba(24,24,22,.07);border:none;font-size:16px;cursor:pointer;color:#58584e;flex-shrink:0">✕</button>
      </div>
      <!-- Team list -->
      <div style="overflow-y:auto;padding:0 20px;flex:1">
        ${rowsHTML}
      </div>
      <!-- Close button -->
      <div style="padding:16px 20px calc(16px + env(safe-area-inset-bottom,0px));flex-shrink:0;border-top:1px solid rgba(24,24,22,.06)">
        <button onclick="document.getElementById('day-roster-popup').remove()" class="btn btn-secondary" style="width:100%">Close</button>
      </div>
    </div>`;

  popup.addEventListener('click', e=>{ if(e.target===popup) popup.remove(); });
  document.body.appendChild(popup);
};

window.openLate = function() {
  // Remove any existing modal
  const existing = qs('#late-modal');
  if (existing) existing.remove();

  const modal = document.createElement('div');
  modal.id = 'late-modal';
  modal.style.cssText = 'position:fixed;inset:0;z-index:500;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,.45);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);animation:fadeIn .2s ease';
  modal.innerHTML = `
    <div style="width:100%;max-width:520px;background:#fff;border-radius:22px 22px 0 0;padding:24px 20px calc(24px + env(safe-area-inset-bottom,0px));animation:slideUp .28s cubic-bezier(.22,1,.36,1)">
      <div style="width:36px;height:4px;background:rgba(24,24,22,.15);border-radius:2px;margin:0 auto 20px"></div>
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:18px">
        <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.4rem;color:#181816">Running late</div>
        <button onclick="qs('#late-modal').remove()" style="width:32px;height:32px;border-radius:50%;background:rgba(24,24,22,.07);display:flex;align-items:center;justify-content:center;font-size:16px;color:#58584e;border:none;cursor:pointer">✕</button>
      </div>
      <div class="form-grid">
        <div class="input-wrap">
          <label>Reason <span style="color:#A32D2D">*</span></label>
          <textarea class="textarea" id="late-r" rows="2" placeholder="e.g. Traffic, transport delay..." style="min-height:72px"></textarea>
        </div>
        <div class="input-wrap">
          <label>Estimated arrival time <span style="color:#A32D2D">*</span></label>
          <input class="input" type="time" id="late-eta">
        </div>
        <label style="display:flex;align-items:center;gap:12px;font-size:.9rem;font-weight:600;cursor:pointer;padding:12px 14px;background:rgba(24,24,22,.04);border-radius:var(--r-sm);border:1px solid var(--border)">
          <input type="checkbox" id="late-c" style="width:20px;height:20px;accent-color:#534AB7;cursor:pointer;flex-shrink:0">
          I have notified ${esc(MANAGER_CONTACT_NAME)} that I'm running late <span style="color:#A32D2D">*</span>
        </label>
        <div id="late-err" style="display:none;color:#A32D2D;font-size:.82rem;padding:8px 12px;background:rgba(163,45,45,.06);border-radius:var(--r-sm)">⚠ Please fill in the reason and estimated arrival time, and confirm you've notified ${esc(MANAGER_CONTACT_NAME)}.</div>
        <div class="btn-row full-span" style="margin-top:4px">
          <button class="btn btn-secondary" style="flex:1" onclick="qs('#late-modal').remove()">Cancel</button>
          <button class="btn btn-primary" style="flex:1;background:#BA7517;box-shadow:0 4px 16px rgba(186,117,23,.3)" onclick="submitLate()">Notify manager</button>
        </div>
      </div>
    </div>
    <style>
      @keyframes fadeIn { from{opacity:0} to{opacity:1} }
      @keyframes slideUp { from{transform:translateY(100%)} to{transform:translateY(0)} }
    </style>`;
  // Tap backdrop to dismiss
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });
  document.body.appendChild(modal);
  // Focus reason field after animation
  setTimeout(() => qs('#late-r')?.focus(), 300);
};

async function saveRunningLateReport_(payload) {
  const row = {
    id: payload.id,
    emp_id: payload.empId,
    staff_name: payload.staffName,
    staff_email: payload.staffEmail || null,
    shift_id: payload.shiftId || null,
    date: payload.date,
    shift_start: payload.shiftStart || null,
    shift_end: payload.shiftEnd || null,
    eta: payload.eta,
    reason: payload.reason,
    manager_contacted: !!payload.managerContacted,
    acknowledged: false,
    acknowledged_at: null,
    created_at: payload.createdAt
  };

  const { error } = await supabase
    .from('late_reports')
    .upsert(row, { onConflict: 'id' });

  if (error) throw new Error('Could not save running-late report: ' + error.message);
}

window.submitLate = async function() {
  const reason=qs('#late-r')?.value.trim(), eta=qs('#late-eta')?.value.trim(), contacted=qs('#late-c')?.checked||false;
  const errEl=qs('#late-err');
  // Notifying the manager directly is mandatory — the in-app/email
  // notification this submits is a record of that, not a replacement for it.
  if (!reason||!eta||!contacted){ if(errEl) errEl.style.display='block'; return; }
  if (errEl) errEl.style.display='none';

  const td=today();
  const shift=getList('shifts').find(s=>isMyEmpId_(s.empId)&&s.date===td&&s.published);
  if (!shift) {
    toast('Your rostered shift could not be found. Please refresh and try again.','error');
    return;
  }

  const staffName = `${state.emp?.first || ''} ${state.emp?.last || ''}`.trim() || 'Staff member';
  const createdAt = new Date().toISOString();
  const reportId = ['late', normaliseId_(shift.empId || state.emp?.id), td, eta, Date.now()].join('-');
  const payload = {
    id: reportId,
    reportId,
    empId: normaliseId_(shift.empId || state.emp?.id),
    employeeId: normaliseId_(shift.empId || state.emp?.id),
    empFirst: state.emp?.first || '',
    empLast: state.emp?.last || '',
    empName: staffName,
    staffName,
    staffMember: staffName,
    empEmail: state.emp?.email || '',
    staffEmail: state.emp?.email || '',
    shiftId: normaliseId_(shift.id),
    date: td,
    shiftStart: shift.start,
    shiftEnd: shift.end,
    reason,
    eta,
    contacted,
    managerContacted: contacted,
    createdAt
  };

  const sendBtn = qs('#late-modal .btn-primary');
  if (sendBtn) { sendBtn.textContent='Sending…'; sendBtn.disabled=true; }

  try {
    // Save first so the manager portal and timesheet receive a durable record,
    // even if the email service is temporarily delayed or unavailable — the
    // saved report is what actually matters, so a failed notification email
    // must never make this look like it failed when it didn't.
    await saveRunningLateReport_(payload);

    gasPost({action:'sendEmail',fn:'sendRunningLateNotification',payload})
      .catch(err => console.warn('Running-late notification email failed:', err.message));

    notifyManagerOfRunningLate_(payload)
      .catch(err => console.warn('Running-late SMS notify failed:', err.message));

    qs('#late-modal')?.remove();
    toast('Your manager has been notified and your timesheet has been noted. ✓','success');
  } catch(e){
    console.error('Running-late submission failed:', e);
    if(sendBtn){ sendBtn.textContent='Notify manager'; sendBtn.disabled=false; }
    toast('Could not send — please contact your manager directly.','error');
  }
};

// ── LEAVE ──────────────────────────────────────────────────────
function isAnnualLeave_(leave) {
  return String(leave?.type || leave?.leaveType || leave?.leave_type || '')
    .trim().toLowerCase() === 'annual leave';
}

function approvedAnnualLeave_() {
  const staffById = new Map(getList('staff').map(person => [normaliseId_(person.id), person]));

  const seen = new Set();

  return getList('leaveRequests')
    .filter(leave => String(leave.status || '').toLowerCase() === 'approved' && isAnnualLeave_(leave))
    .map(leave => ({
      ...leave,
      empId: normaliseId_(leave.empId ?? leave.emp_id),
      from: cleanDate_(leave.from),
      to: cleanDate_(leave.to),
      person: staffById.get(normaliseId_(leave.empId ?? leave.emp_id)) || null
    }))
    .filter(leave => leave.from && leave.to && leave.person)
    .filter(leave => {
      const key = `${leave.empId}|${leave.from}|${leave.to}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.from.localeCompare(b.from) || String(a.person.first || '').localeCompare(String(b.person.first || '')));
}

function staffLeaveColour_(person) {
  const colour = String(person?.color || '#534AB7').trim();
  return /^#[0-9a-f]{6}$/i.test(colour) ? colour : '#534AB7';
}

function leaveCalendarHTML_() {
  const approved = approvedAnnualLeave_();
  const [year, month] = String(state.leaveCalendarMonth || today().slice(0, 7)).split('-').map(Number);
  const first = new Date(year, month - 1, 1);
  const calendarStart = new Date(year, month - 1, 1 - ((first.getDay() + 6) % 7));
  const monthLabel = first.toLocaleDateString('en-AU', { month: 'long', year: 'numeric' });
  const td = today();
  const todayAway = approved.filter(leave => leave.from <= td && leave.to >= td);
  const upcomingEnd = addDays(td, 90);
  const upcoming = approved.filter(leave => leave.to >= td && leave.from <= upcomingEnd).slice(0, 12);
  const weekdays = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  const cells = [];

  for (let i = 0; i < 42; i++) {
    const date = new Date(calendarStart);
    date.setDate(calendarStart.getDate() + i);
    const ds = localISO(date);
    const inMonth = date.getMonth() === month - 1;
    const dayLeave = approved.filter(leave => leave.from <= ds && leave.to >= ds);
    const visible = dayLeave.slice(0, 2);

    cells.push(`
      <button type="button" class="team-leave-day ${inMonth ? '' : 'is-outside'} ${ds === td ? 'is-today' : ''} ${dayLeave.length ? 'has-leave' : ''}"
        aria-label="${esc(FD(ds))}${dayLeave.length ? `, ${dayLeave.length} ${dayLeave.length === 1 ? 'person' : 'people'} away` : ', no one away'}"
        onclick="openLeaveDayPopup('${ds}')">
        <div class="team-leave-date">${date.getDate()}</div>
        <div class="team-leave-events">
          ${visible.map(leave => {
            const colour = staffLeaveColour_(leave.person);
            const fullName = `${leave.person.first || ''} ${leave.person.last || ''}`.trim();
            const shortName = `${leave.person.first || ''}${leave.person.last ? ` ${String(leave.person.last).charAt(0)}.` : ''}`;
            return `<div class="team-leave-pill" style="--leave-colour:${colour}" title="${esc(fullName)}">${esc(shortName)}</div>`;
          }).join('')}
          ${dayLeave.length > 2 ? `<div class="team-leave-more">+${dayLeave.length - 2} more</div>` : ''}
        </div>
        <div class="team-leave-mobile-dots">
          ${dayLeave.slice(0, 4).map(leave => `<span class="team-leave-mobile-dot" style="--leave-colour:${staffLeaveColour_(leave.person)}"></span>`).join('')}
          ${dayLeave.length > 4 ? `<span class="team-leave-more">+${dayLeave.length - 4}</span>` : ''}
        </div>
      </button>`);
  }

  return `
    <style id="team-leave-calendar-styles">
      .team-leave-card{overflow:hidden;margin-bottom:18px}
      .team-leave-today{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 14px;margin-bottom:14px;border-radius:14px;background:#f4f2ff;border:1px solid rgba(83,74,183,.16);cursor:pointer}
      .team-leave-today-main{min-width:0}
      .team-leave-today-label{font-size:.68rem;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#534AB7;margin-bottom:3px}
      .team-leave-today-names{font-size:.84rem;font-weight:750;color:#181816;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .team-leave-today-count{display:flex;align-items:center;justify-content:center;min-width:32px;height:32px;padding:0 9px;border-radius:999px;background:#534AB7;color:#fff;font-size:.78rem;font-weight:800;flex-shrink:0}
      .team-leave-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;margin-bottom:14px}
      .team-leave-title{font-weight:750;font-size:1rem;color:#181816}
      .team-leave-copy{font-size:.78rem;color:#707067;line-height:1.45;margin-top:3px}
      .team-leave-nav{display:flex;align-items:center;gap:8px;flex-shrink:0}
      .team-leave-month{min-width:132px;text-align:center;font-weight:700;font-size:.82rem}
      .team-leave-weekdays,.team-leave-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr))}
      .team-leave-weekdays{border:1px solid rgba(24,24,22,.09);border-bottom:0;border-radius:14px 14px 0 0;overflow:hidden;background:#f5f5f0}
      .team-leave-weekday{text-align:center;padding:7px 2px;font-size:.64rem;font-weight:700;letter-spacing:.05em;color:#77776e;text-transform:uppercase}
      .team-leave-grid{border-left:1px solid rgba(24,24,22,.09);border-top:1px solid rgba(24,24,22,.09)}
      .team-leave-day{appearance:none;-webkit-appearance:none;text-align:left;font-family:inherit;color:inherit;min-height:84px;padding:6px;border:0;border-right:1px solid rgba(24,24,22,.09);border-bottom:1px solid rgba(24,24,22,.09);background:#fff;min-width:0;cursor:pointer;transition:background .15s ease,box-shadow .15s ease}
      .team-leave-day:hover,.team-leave-day:focus-visible{background:#f8f7ff;outline:none;box-shadow:inset 0 0 0 2px rgba(83,74,183,.35)}
      .team-leave-day.is-outside{background:#fafaf7;color:#aaa}
      .team-leave-day.is-outside:hover{background:#f4f3fb}
      .team-leave-day.is-today{box-shadow:inset 0 0 0 2px #534AB7}
      .team-leave-day.has-leave{background:#fdfdfb}
      .team-leave-date{font-size:.7rem;font-weight:700;margin-bottom:5px}
      .team-leave-events{display:flex;flex-direction:column;gap:3px;pointer-events:none}
      .team-leave-pill{background:color-mix(in srgb,var(--leave-colour) 14%,white);color:var(--leave-colour);border:1px solid color-mix(in srgb,var(--leave-colour) 38%,white);border-left:3px solid var(--leave-colour);border-radius:5px;padding:3px 5px;font-size:.63rem;font-weight:750;line-height:1.15;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .team-leave-more{font-size:.61rem;color:#707067;padding-left:3px;font-weight:650}
      .team-leave-mobile-dots{display:none;align-items:center;gap:2px;flex-wrap:wrap;pointer-events:none}
      .team-leave-mobile-dot{width:5px;height:5px;border-radius:50%;background:var(--leave-colour)}
      .team-leave-upcoming{display:none}
      .team-leave-upcoming-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-bottom:1px solid rgba(24,24,22,.08);cursor:pointer;border-radius:8px}
      .team-leave-upcoming-row:last-child{border-bottom:0}
      .team-leave-upcoming-row:hover{background:#f7f6fc}
      .team-leave-person{display:flex;align-items:center;gap:9px;min-width:0}
      .team-leave-dot{width:10px;height:10px;border-radius:50%;background:var(--leave-colour);flex-shrink:0;box-shadow:0 0 0 3px color-mix(in srgb,var(--leave-colour) 14%,white)}
      .team-leave-name{font-size:.83rem;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .team-leave-dates{font-size:.74rem;color:#707067;white-space:nowrap;text-align:right}
      .leave-day-overlay{position:fixed;inset:0;background:rgba(15,15,14,.42);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);z-index:9998;display:flex;align-items:center;justify-content:center;padding:18px;animation:leaveFadeIn .16s ease}
      .leave-day-modal{width:100%;max-width:430px;max-height:min(620px,88dvh);overflow:auto;background:#fff;border-radius:20px;box-shadow:0 22px 60px rgba(0,0,0,.24);padding:20px;animation:leaveModalIn .2s cubic-bezier(.22,.8,.3,1)}
      .leave-day-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding-bottom:14px;border-bottom:1px solid rgba(24,24,22,.09)}
      .leave-day-modal-title{font-size:1.05rem;font-weight:800;color:#181816}
      .leave-day-modal-sub{font-size:.76rem;color:#77776e;margin-top:2px}
      .leave-day-close{width:32px;height:32px;border-radius:50%;border:1px solid rgba(24,24,22,.12);background:#f6f6f1;font-size:20px;line-height:1;cursor:pointer;color:#58584e;display:flex;align-items:center;justify-content:center;flex-shrink:0}
      .leave-day-close:hover{background:#ecebe5}
      .leave-day-list{padding-top:6px}
      .leave-day-person{display:flex;align-items:center;gap:12px;padding:13px 2px;border-bottom:1px solid rgba(24,24,22,.08)}
      .leave-day-person:last-child{border-bottom:0}
      .leave-day-avatar{width:38px;height:38px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--leave-colour) 15%,white);color:var(--leave-colour);border:1px solid color-mix(in srgb,var(--leave-colour) 38%,white);font-size:.72rem;font-weight:800;flex-shrink:0}
      .leave-day-person-name{font-size:.88rem;font-weight:750;color:#181816}
      .leave-day-person-range{font-size:.73rem;color:#77776e;margin-top:2px}
      .leave-day-empty{text-align:center;padding:30px 12px 22px;color:#77776e;font-size:.84rem}
      @keyframes leaveFadeIn{from{opacity:0}to{opacity:1}}
      @keyframes leaveModalIn{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
      @media(max-width:680px){
        .team-leave-head{align-items:center}.team-leave-copy{max-width:240px}
        .team-leave-calendar-desktop{display:block}.team-leave-upcoming{display:none}
        .team-leave-month{min-width:112px}
        .team-leave-weekday{font-size:.55rem;padding:6px 1px;letter-spacing:.02em}
        .team-leave-day{min-height:48px;padding:4px 3px;text-align:center}
        .team-leave-date{font-size:.66rem;margin-bottom:4px}
        .team-leave-events{display:none}
        .team-leave-mobile-dots{display:flex;justify-content:center}
        .team-leave-day.is-today{box-shadow:inset 0 0 0 2px #534AB7;background:#f4f2ff}
      }
      @media(max-width:420px){.team-leave-head{align-items:flex-start;flex-direction:column}.team-leave-nav{width:100%;justify-content:space-between}.leave-day-modal{border-radius:18px;padding:18px}}
    </style>
    <div class="card team-leave-card">
      <div class="team-leave-today" role="button" tabindex="0" onclick="openLeaveDayPopup('${td}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openLeaveDayPopup('${td}')}">
        <div class="team-leave-today-main">
          <div class="team-leave-today-label">Away today</div>
          <div class="team-leave-today-names">${todayAway.length ? esc(todayAway.map(leave => leave.person.first || `${leave.person.first || ''} ${leave.person.last || ''}`.trim()).join(', ')) : 'No one is on approved annual leave today'}</div>
        </div>
        <div class="team-leave-today-count">${todayAway.length}</div>
      </div>
      <div class="team-leave-head">
        <div>
          <div class="team-leave-title">Who’s away</div>
          <div class="team-leave-copy">Approved annual leave only. Tap any date to see everyone away. Leave reasons remain private.</div>
        </div>
        <div class="team-leave-nav">
          <button class="btn btn-secondary btn-sm" onclick="changeLeaveCalendarMonth(-1)" aria-label="Previous month">‹</button>
          <div class="team-leave-month">${esc(monthLabel)}</div>
          <button class="btn btn-secondary btn-sm" onclick="changeLeaveCalendarMonth(1)" aria-label="Next month">›</button>
        </div>
      </div>
      <div class="team-leave-calendar-desktop">
        <div class="team-leave-weekdays">${weekdays.map(day => `<div class="team-leave-weekday">${day}</div>`).join('')}</div>
        <div class="team-leave-grid">${cells.join('')}</div>
      </div>
      <div class="team-leave-upcoming">
        ${upcoming.length ? upcoming.map(leave => {
          const colour = staffLeaveColour_(leave.person);
          const dateToOpen = leave.from < td ? td : leave.from;
          return `
          <div class="team-leave-upcoming-row" role="button" tabindex="0" onclick="openLeaveDayPopup('${dateToOpen}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openLeaveDayPopup('${dateToOpen}')}" style="--leave-colour:${colour}">
            <div class="team-leave-person"><span class="team-leave-dot"></span><div class="team-leave-name">${esc(`${leave.person.first} ${leave.person.last || ''}`.trim())}</div></div>
            <div class="team-leave-dates">${esc(FDS(leave.from))}${leave.to !== leave.from ? ` – ${esc(FDS(leave.to))}` : ''}</div>
          </div>`;
        }).join('') : '<div class="helper-note">No approved annual leave in the next 90 days.</div>'}
      </div>
    </div>`;
}

window.changeLeaveCalendarMonth = function(delta) {
  const [year, month] = String(state.leaveCalendarMonth || today().slice(0, 7)).split('-').map(Number);
  const next = new Date(year, month - 1 + Number(delta || 0), 1);
  state.leaveCalendarMonth = localISO(next).slice(0, 7);
  renderLeave();
};

window.openLeaveDayPopup = function(date) {
  const cleanDate = cleanDate_(date);
  const peopleAway = approvedAnnualLeave_().filter(leave => leave.from <= cleanDate && leave.to >= cleanDate);
  const existing = document.getElementById('leave-day-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'leave-day-overlay';
  overlay.className = 'leave-day-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', `Staff away on ${FD(cleanDate)}`);
  overlay.onclick = event => { if (event.target === overlay) closeLeaveDayPopup(); };

  overlay.innerHTML = `
    <div class="leave-day-modal">
      <div class="leave-day-modal-head">
        <div>
          <div class="leave-day-modal-title">Who’s away</div>
          <div class="leave-day-modal-sub">${esc(FD(cleanDate))} · ${peopleAway.length} ${peopleAway.length === 1 ? 'person' : 'people'}</div>
        </div>
        <button type="button" class="leave-day-close" onclick="closeLeaveDayPopup()" aria-label="Close">×</button>
      </div>
      ${peopleAway.length ? `
        <div class="leave-day-list">
          ${peopleAway.map(leave => {
            const colour = staffLeaveColour_(leave.person);
            const fullName = `${leave.person.first || ''} ${leave.person.last || ''}`.trim();
            const leaveRange = leave.from === leave.to ? FD(leave.from) : `${FDS(leave.from)} – ${FDS(leave.to)}`;
            return `
              <div class="leave-day-person" style="--leave-colour:${colour}">
                <div class="leave-day-avatar">${esc(initials(leave.person))}</div>
                <div>
                  <div class="leave-day-person-name">${esc(fullName)}</div>
                  <div class="leave-day-person-range">Annual leave · ${esc(leaveRange)}</div>
                </div>
              </div>`;
          }).join('')}
        </div>` : `
        <div class="leave-day-empty">No staff members are on approved annual leave on this date.</div>`}
    </div>`;

  document.body.appendChild(overlay);
  overlay.querySelector('.leave-day-close')?.focus();
};

window.closeLeaveDayPopup = function() {
  document.getElementById('leave-day-overlay')?.remove();
};

if (!window.__leaveCalendarEscapeBound) {
  window.__leaveCalendarEscapeBound = true;
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && document.getElementById('leave-day-overlay')) {
      closeLeaveDayPopup();
    }
  });
}

function renderLeave() {
  const emp    = state.emp;
  const reqs   = getList('leaveRequests').filter(l=>isMyEmpId_(l.empId)).sort((a,b)=>(b.submitted||b.from||'').localeCompare(a.submitted||a.from||''));
  const sick   = getList('sickDays').filter(s=>isMyEmpId_(s.empId)).sort((a,b)=>(b.date||"").localeCompare(a.date||""));
  const mcs    = getList('medCerts').filter(m=>isMyEmpId_(m.empId));
  const pending= reqs.filter(l=>l.status==='pending');
  const hist   = reqs.filter(l=>l.status!=='pending');
  const partialLeaves = getList('shifts')
  .filter(s =>
    s.empId === emp.id &&
    s.published &&
    (s.entryType === 'leave' || s.entry_type === 'leave')
  )
  .sort((a,b)=>(b.date||'').localeCompare(a.date||''));

  const badge = s => {
    if (s==='approved') return `<span class="badge badge-green">approved</span>`;
    if (s==='declined') return `<span class="badge badge-red">declined</span>`;
    return `<span class="badge badge-amber">pending</span>`;
  };

  qs('#view-leave').innerHTML=`
    <div class="page-header">
      <div><h1 class="page-title">Leave</h1></div>
      <button class="btn btn-primary" onclick="openLeaveForm()">+ Request leave</button>
    </div>
    <div id="lv-form"></div>
    ${leaveCalendarHTML_()}
    ${partialLeaves.length ? `
  <div class="section-label">Approved partial leave</div>
  <div class="info-grid">
    ${partialLeaves.map(pl=>`
      <div class="card list-card" style="border-left:4px solid #993C1D;background:#FAECE7">
        <div>
          <div class="list-title">Partial leave - ${esc(pl.leaveType || pl.leave_type || pl.status || 'Leave')}</div>
          <div class="list-copy">${esc(FDS(pl.date))} · ${esc(pl.start)}–${esc(pl.end)}</div>
          ${pl.leaveReason || pl.leave_reason ? `<div class="list-copy" style="margin-top:3px">${esc(pl.leaveReason || pl.leave_reason)}</div>` : ''}
        </div>
        <span class="badge badge-amber">approved</span>
      </div>
    `).join('')}
  </div>
` : ''}
    <div class="section-label">Pending requests</div>
${pending.length?pending.map(l=>`
  <div class="card list-card" style="margin-bottom:0">
    <div>
      <div class="list-title">${esc(l.type)}</div>

      <div class="list-copy">
        ${esc(FDS(l.from))} – ${esc(FDS(l.to))}
      </div>

<div class="btn-row" style="margin-top:10px">
  <button class="btn btn-secondary btn-sm" onclick="openEditLeaveRequest('${l.id}')">Edit</button>
  <button class="btn btn-danger btn-sm" onclick="cancelLeaveRequest('${l.id}')">Cancel request</button>
</div>

    </div>

    ${badge(l.status)}
  </div>
`).join(''):'<div class="helper-note">No pending requests.</div>'}
    <div class="section-label">History</div>
    <div class="info-grid">
${hist.length?hist.map(l=>`
  <div class="card list-card">
    <div>
      <div class="list-title">${esc(l.type)}</div>
      <div class="list-copy">${esc(FDS(l.from))} – ${esc(FDS(l.to))}</div>
      ${l.denialReason?`<div class="list-copy" style="color:#A32D2D;font-size:.78rem;margin-top:3px">Reason: ${esc(l.denialReason)}</div>`:''}

      <div class="btn-row" style="margin-top:10px">
        <button class="btn btn-secondary btn-sm" onclick="openEditLeaveRequest('${l.id}')">Edit</button>
        <button class="btn btn-danger btn-sm" onclick="cancelLeaveRequest('${l.id}')">Cancel request</button>
      </div>
    </div>
    ${badge(l.status)}
  </div>`).join(''):'<div class="helper-note">No leave history.</div>'}
    </div>
    <div class="section-label">Sick days &amp; medical certificates</div>
    <div class="info-grid">
      ${sick.length?sick.map(sk=>{
        const spell=sickSpellForEmp_(sick,sk.empId,sk.date);
        const mc=mcs.find(m=>m.sickId===sk.id) ||
                 mcs.find(m=>m.empId===sk.empId&&m.date>=spell.from&&m.date<=spell.to);
        let statusLine, actionEl;
        if(mc && mc.fileType==='waived'){
          statusLine=`<div class="list-copy" style="color:#58584e;font-size:.78rem">Certificate not required</div>`;
          actionEl=`<span class="badge badge-amber">Not required</span>`;
        }else if(mc && mc.fileType==='receivedElsewhere'){
          statusLine=`<div class="list-copy" style="color:#0F6E56;font-size:.78rem">✓ Received via another avenue</div>`;
          actionEl=`<span class="badge badge-green">Received</span>`;
        }else if(mc){
          statusLine=`<div class="list-copy" style="color:#0F6E56;font-size:.78rem">✓ Uploaded ${esc(new Date(mc.uploadedAt).toLocaleDateString('en-AU'))}</div>`;
          actionEl=`<span class="badge badge-green">MC uploaded</span>`;
        }else{
          statusLine=`<div class="list-copy" style="color:#BA7517;font-size:.78rem">⚠ Medical certificate required</div>`;
          actionEl=`<button class="btn btn-secondary btn-sm" onclick="openMC('${esc(sk.id)}','${esc(sk.date)}')">Upload MC</button>`;
        }
        return `<div class="card list-card">
          <div>
            <div class="list-title">Sick day — ${esc(FDS(sk.date))}</div>
            ${statusLine}
          </div>
          ${actionEl}
        </div>`;}).join(''):'<div class="helper-note">No sick days recorded.</div>'}
    </div>`;
}

window.openLeaveForm = function() {
  const c=qs('#lv-form'); if(!c) return;
  c.innerHTML=`
    <div class="card" style="margin-bottom:14px">
      <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.3rem;margin-bottom:16px">New leave request</div>

      <div class="form-grid">
        <div class="input-wrap"><label>Leave type</label>
          <select class="select" id="lv-t" onchange="togglePartialMCNotice()">
            <option>Annual Leave</option>
            <option>Sick Leave</option>
            <option>Personal Leave</option>
            <option>Carers Leave</option>
            <option>Unpaid Leave</option>
          </select>
        </div>

        <div class="input-wrap"><label>Request type</label>
          <select class="select" id="lv-kind" onchange="togglePartialLeaveFields()">
            <option value="full_day">Full day / date range</option>
            <option value="partial_day">Partial day</option>
          </select>
        </div>

        <div class="input-wrap"><label>From</label><input class="input" id="lv-f" type="date" onchange="checkLeaveConflict()"></div>
        <div class="input-wrap"><label>To</label><input class="input" id="lv-to" type="date" onchange="checkLeaveConflict()"></div>

        <div id="lv-partial-fields" class="full-span" style="display:none">
          <div class="form-grid">
            <div class="input-wrap"><label>Leave start</label><input class="input" id="lv-ps" type="time"></div>
            <div class="input-wrap"><label>Leave end</label><input class="input" id="lv-pe" type="time"></div>
          </div>
        </div>

        <div id="lv-mc-note" class="full-span" style="display:none;background:#FCEBEB;color:#791F1F;border-radius:12px;padding:10px 12px;font-size:.84rem">
          Medical certificate required. After submitting, please upload your certificate below.
        </div>

        <div id="lv-conflict-warn" class="full-span" style="display:none;background:var(--amber-soft);color:var(--amber);border-radius:12px;padding:10px 12px;font-size:.84rem"></div>

        <div class="input-wrap full-span"><label>Notes / Reason</label><textarea class="textarea" id="lv-n" placeholder="Please provide a reason for this leave request."></textarea></div>

        <div id="lv-err" style="display:none;color:#A32D2D;font-size:.82rem" class="full-span">⚠ Please enter valid leave details.</div>

        <div class="btn-row full-span">
          <button class="btn btn-secondary" onclick="qs('#lv-form').innerHTML=''">Cancel</button>
          <button class="btn btn-primary" id="lv-submit" onclick="submitLeave()">Submit request</button>
        </div>
      </div>
    </div>`;
};

window.togglePartialLeaveFields = function(){
  const kind = qs('#lv-kind')?.value;
  const box = qs('#lv-partial-fields');

  if(box) box.style.display = kind === 'partial_day' ? 'block' : 'none';

  if(kind === 'partial_day'){
    const from = qs('#lv-f')?.value;
    if(from && qs('#lv-to')) qs('#lv-to').value = from;
  }

  togglePartialMCNotice();
  checkLeaveConflict();
};

// ── DEPARTMENT LEAVE CONFLICT CHECK ─────────────────────────────
// Rule: only one staff member per department/role can be on approved leave
// at the same time. This is a non-blocking warning — staff can still submit.
function datesOverlap_(from1,to1,from2,to2){ return from1<=to2 && to1>=from2; }

function addDays_(ds,n){
  const d = new Date(ds+'T00:00:00');
  d.setDate(d.getDate()+n);
  return d.toISOString().slice(0,10);
}

function getApprovedLeaveConflicts_(from,to,role,excludeEmpId){
  if(!from || !to || !role) return [];
  const staff = getList('staff');
  return getList('leaveRequests')
    .filter(l=>l.status==='approved')
    .filter(l=>String(l.empId)!==String(excludeEmpId))
    .filter(l=>datesOverlap_(from,to,l.from,l.to))
    .map(l=>({ req:l, colleague: staff.find(s=>String(s.id)===String(l.empId)) }))
    .filter(({colleague})=>colleague && colleague.role===role);
}

// Searches outward day-by-day (-1, +1, -2, +2, ...) for the nearest date range
// of the same length that has no department conflict.
function findNearestNonConflictingLeaveDate_(from,to,role,excludeEmpId){
  const spanDays = Math.round((new Date(to+'T00:00:00') - new Date(from+'T00:00:00'))/86400000);
  for(let offset=1; offset<=30; offset++){
    for(const dir of [-1,1]){
      const candFrom = addDays_(from, dir*offset);
      const candTo = addDays_(candFrom, spanDays);
      if(!getApprovedLeaveConflicts_(candFrom, candTo, role, excludeEmpId).length){
        return {from:candFrom, to:candTo};
      }
    }
  }
  return null;
}

window.checkLeaveConflict = function(){
  const warnEl = qs('#lv-conflict-warn');
  if(!warnEl || !state.emp) return;

  const kind = qs('#lv-kind')?.value || 'full_day';
  const from = qs('#lv-f')?.value;
  const to = kind === 'partial_day' ? from : (qs('#lv-to')?.value || from);

  if(!from || !to || from > to){ warnEl.style.display='none'; warnEl.innerHTML=''; return; }

  const role = state.emp.role;
  const conflicts = getApprovedLeaveConflicts_(from, to, role, state.emp.id);

  if(!conflicts.length){ warnEl.style.display='none'; warnEl.innerHTML=''; return; }

  const names = [...new Set(conflicts.map(c=>`${c.colleague.first} ${c.colleague.last}`))].join(' & ');
  const isAre = conflicts.length > 1 ? 'are' : 'is';
  const suggestion = findNearestNonConflictingLeaveDate_(from, to, role, state.emp.id);
  const suggestionLine = suggestion
    ? `The nearest available dates without an existing leave conflict are: <strong>${esc(FDS(suggestion.from))}${suggestion.to !== suggestion.from ? ' – ' + esc(FDS(suggestion.to)) : ''}</strong>.`
    : `We couldn't find nearby dates without a conflict within a month — please check with your manager.`;

  warnEl.style.display = 'block';
  warnEl.innerHTML = `⚠ <strong>${esc(names)}</strong> ${isAre} on approved leave during the dates you have selected. As we generally need to limit leave to one team member per department at a time, please be aware that your request may not be approved.<br><br>${suggestionLine}`;
};

window.togglePartialMCNotice = function(){
  const type = qs('#lv-t')?.value;
  const kind = qs('#lv-kind')?.value;
  const note = qs('#lv-mc-note');

  if(note) {
    note.style.display =
      type === 'Sick Leave' && kind === 'partial_day'
        ? 'block'
        : 'none';
  }
};

window.submitLeave = async function() {
  const type = qs('#lv-t')?.value;
  const kind = qs('#lv-kind')?.value || 'full_day';
  const from = qs('#lv-f')?.value;
  const to = kind === 'partial_day' ? from : qs('#lv-to')?.value;
  const partialStart = qs('#lv-ps')?.value || '';
  const partialEnd = qs('#lv-pe')?.value || '';
  const notes = (qs('#lv-n')?.value || '').trim();

  const errEl = qs('#lv-err');
  const btn = qs('#lv-submit');

  const badFull = !from || !to || from > to;
  const badPartial = kind === 'partial_day' && (!from || !partialStart || !partialEnd || partialStart >= partialEnd);
  const badNotes = !notes;

  if (badFull || badPartial || badNotes) {
    if (errEl) {
      errEl.textContent = badNotes && !badFull && !badPartial
        ? '⚠ Please enter a reason for this leave request.'
        : '⚠ Please enter valid leave details.';
      errEl.style.display = 'block';
    }
    return;
  }

  if (errEl) errEl.style.display = 'none';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Submitting...';
  }

  const reqs = getList('leaveRequests');

  const newReq = {
    id: 'lr' + Date.now(),
    empId: state.emp.id,
    type,
    from,
    to,
    notes,
    status: 'pending',
    submitted: new Date().toISOString(),
    requestKind: kind,
    partialStart: kind === 'partial_day' ? partialStart : null,
    partialEnd: kind === 'partial_day' ? partialEnd : null,
    medicalCertificateRequired: type === 'Sick Leave',
    syncedToRoster: false,
    syncedToLeaveTracker: false,
    changeRequested: false,
    denialReason: null,
    processedAt: null
  };

  reqs.push(newReq);

  try {
    await saveList('leaveRequests', reqs);

    let createdSickDays = [];

    if (type === 'Sick Leave') {
      const shifts = getList('shifts').filter(s =>
        s.empId === state.emp.id &&
        s.published &&
        s.date >= from &&
        s.date <= to
      );

      const existingSick = getList('sickDays');
      const sickDays = [...existingSick];

      createdSickDays = shifts
        .filter(s => !existingSick.some(sk => sk.empId === state.emp.id && sk.date === s.date))
        .map(s => ({
          id: 'sk' + Date.now() + Math.random().toString(36).slice(2, 7),
          empId: state.emp.id,
          date: s.date,
          shiftId: s.id,
          medCertId: null,
          mcUploaded: false,
          notes,
          ts: new Date().toISOString()
        }));

      sickDays.push(...createdSickDays);

      if (createdSickDays.length) {
        await saveList('sickDays', sickDays);
      }
    }

    gasPost({
      action: 'sendEmail',
      fn: 'sendLeaveRequestNotification',
      payload: {
        empId: state.emp.id,
        empName: `${state.emp.first || ''} ${state.emp.last || ''}`.trim(),
        empFirst: state.emp.first || '',
        empLast: state.emp.last || '',
        empEmail: state.emp.email || '',
        empRole: state.emp.role || '',
        type: kind === 'partial_day' ? `[PARTIAL] ${type}` : type,
        from,
        to,
        notes,
        reason: notes,
        source: 'Staff Portal'
      }
    }).catch(err => console.warn('Leave email failed:', err));

    if (qs('#lv-form')) qs('#lv-form').innerHTML = '';

    const fresh = await getAllData();
    if (fresh.ok) state.allData = fresh.data || state.allData;

    renderLeave();
    renderHome();

    toast(
      type === 'Sick Leave'
        ? 'Sick leave submitted. Please upload your medical certificate once for the applicable sick days. ✓'
        : 'Leave request submitted! Your manager has been notified. ✓',
      'success',
      6000
    );

    if (type === 'Sick Leave') {
      const firstSick = createdSickDays[0] || getList('sickDays').find(s => s.empId === state.emp.id && s.date >= from && s.date <= to);
      if (firstSick) openMC(firstSick.id, firstSick.date);
    }

  } catch (e) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Submit request';
    }
    toast('Could not submit leave request: ' + e.message, 'error', 6000);
  }
};

window.openEditLeaveRequest = function(id) {
  const reqs = getList('leaveRequests');
  const lr = reqs.find(l => l.id === id && l.empId === state.emp.id);

  if (!lr) {
    toast('Could not find that leave request.', 'error');
    return;
  }

  const c = qs('#lv-form');
  if (!c) return;

  c.innerHTML = `
    <div class="card" style="margin-bottom:14px">
      <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.3rem;margin-bottom:16px">Edit leave request</div>

      <div class="form-grid">
        <div class="input-wrap"><label>Leave type</label>
          <select class="select" id="lv-edit-t">
            ${['Annual Leave','Sick Leave','Personal Leave','Carers Leave','Unpaid Leave'].map(t =>
              `<option ${t === lr.type ? 'selected' : ''}>${t}</option>`
            ).join('')}
          </select>
        </div>

        <div class="input-wrap"><label>From</label><input class="input" id="lv-edit-f" type="date" value="${esc(lr.from || '')}"></div>
        <div class="input-wrap"><label>To</label><input class="input" id="lv-edit-to" type="date" value="${esc(lr.to || '')}"></div>

        <div class="input-wrap full-span">
          <label>Notes / Reason</label>
          <textarea class="textarea" id="lv-edit-n" placeholder="Please provide a reason for this leave request.">${esc(lr.notes || '')}</textarea>
        </div>

        <div id="lv-edit-err" style="display:none;color:#A32D2D;font-size:.82rem" class="full-span">
          ⚠ Please enter valid from and to dates.
        </div>

        <div class="btn-row full-span">
          <button class="btn btn-secondary" onclick="qs('#lv-form').innerHTML=''">Cancel</button>
          <button class="btn btn-primary" id="lv-edit-submit" onclick="saveEditedLeaveRequest('${lr.id}')">Save changes</button>
        </div>
      </div>
    </div>
  `;

  window.nav('leave');
};

window.saveEditedLeaveRequest = async function(id) {
  const type = qs('#lv-edit-t')?.value;
  const from = qs('#lv-edit-f')?.value;
  const to = qs('#lv-edit-to')?.value;
  const notes = (qs('#lv-edit-n')?.value || '').trim();
  const errEl = qs('#lv-edit-err');
  const btn = qs('#lv-edit-submit');

  if (!from || !to || from > to || !notes) {
    if (errEl) {
      errEl.textContent = (!notes && from && to && from <= to)
        ? '⚠ Please enter a reason for this leave request.'
        : '⚠ Please enter valid from and to dates.';
      errEl.style.display = 'block';
    }
    return;
  }

  if (errEl) errEl.style.display = 'none';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Saving...';
  }

  try {
    const reqs = getList('leaveRequests');
    const idx = reqs.findIndex(l => l.id === id && l.empId === state.emp.id);

    if (idx < 0) throw new Error('Leave request not found.');
    const wasApproved = reqs[idx].status === 'approved';

    const old = { ...reqs[idx] };

reqs[idx] = {
  ...reqs[idx],
  type,
  from,
  to,
  notes,
  status: wasApproved ? 'pending' : reqs[idx].status,
  changeRequested: wasApproved,
  previousFrom: wasApproved ? old.from : reqs[idx].previousFrom,
  previousTo: wasApproved ? old.to : reqs[idx].previousTo,
  previousType: wasApproved ? old.type : reqs[idx].previousType,
  previousStatus: wasApproved ? old.status : reqs[idx].previousStatus,
  syncedToRoster: wasApproved ? false : reqs[idx].syncedToRoster,
  syncedToLeaveTracker: wasApproved ? false : reqs[idx].syncedToLeaveTracker,
  editedAt: new Date().toISOString(),
  lastEditedBy: state.emp.id
};

    await saveList('leaveRequests', reqs);

    await gasPost({
      action: 'sendEmail',
      fn: 'sendLeaveRequestNotification',
      payload: {
        empId: state.emp.id,
        empName: `${state.emp.first || ''} ${state.emp.last || ''}`.trim(),
        empFirst: state.emp.first || '',
        empLast: state.emp.last || '',
        empEmail: state.emp.email || '',
        empRole: state.emp.role || '',
        type: `[UPDATED] ${type}`,
        from,
        to,
notes:
  (wasApproved ? 'APPROVED LEAVE DATE CHANGE REQUEST\n\n' : 'UPDATED LEAVE REQUEST\n\n') +
  `Previous request: ${old.type || ''}, ${old.from || ''} to ${old.to || ''}\n` +
  `New request: ${type || ''}, ${from || ''} to ${to || ''}\n` +
  `Previous notes: ${old.notes || 'None'}\n\n` +
  `Updated notes: ${notes || 'None'}`,
        reason: notes,
        source: 'Staff Portal'
      }
    }).catch(err => console.warn('Leave edit email failed:', err));

    if (qs('#lv-form')) qs('#lv-form').innerHTML = '';

    const fresh = await getAllData();
    if (fresh.ok) state.allData = fresh.data || state.allData;

    renderLeave();
    renderHome();

    toast('Leave request updated. Your manager has been notified. ✓', 'success', 5000);

  } catch (e) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Save changes';
    }
    toast('Could not update request: ' + e.message, 'error', 6000);
  }
};

window.cancelLeaveRequest = async function(id) {
  const reqs = getList('leaveRequests');
  const lr = reqs.find(l => l.id === id && l.empId === state.emp.id);

  if (!lr) {
    toast('Could not find that leave request.', 'error');
    return;
  }

  if (!confirm('Cancel this leave request? Your manager will be notified.')) return;

  try {
const updated = reqs.filter(l => !(l.id === id && l.empId === state.emp.id));
state.allData.rx3_leaveRequests = JSON.stringify(updated);

const { error } = await supabase
  .from('leave_requests')
  .delete()
  .eq('id', id)
  .eq('emp_id', state.emp.id);

if (error) throw new Error(error.message);

    await gasPost({
      action: 'sendEmail',
      fn: 'sendLeaveRequestNotification',
      payload: {
        empId: state.emp.id,
        empName: `${state.emp.first || ''} ${state.emp.last || ''}`.trim(),
        empFirst: state.emp.first || '',
        empLast: state.emp.last || '',
        empEmail: state.emp.email || '',
        empRole: state.emp.role || '',
        type: `[CANCELLED] ${lr.type}`,
        from: lr.from,
        to: lr.to,
        notes:
          `CANCELLED LEAVE REQUEST\n\n` +
          `Original request: ${lr.type || ''}, ${lr.from || ''} to ${lr.to || ''}\n` +
          `Original notes: ${lr.notes || 'None'}\n\n` +
          `This request has been cancelled by the staff member via the Staff Portal.`,
        reason: lr.notes || '',
        source: 'Staff Portal'
      }
    }).catch(err => console.warn('Leave cancellation email failed:', err));

    const fresh = await getAllData();
    if (fresh.ok) state.allData = fresh.data || state.allData;

    renderLeave();
    renderHome();

    toast('Leave request cancelled. Your manager has been notified. ✓', 'success', 5000);

  } catch (e) {
    toast('Could not cancel request: ' + e.message, 'error', 6000);
  }
};

// ── MC UPLOAD ──────────────────────────────────────────────────
// _mcF holds an array of processed files, since one certificate spell can need
// more than one file (e.g. separate certificates for separate portions of it).
let _mcS=null, _mcD=null, _mcF=[];

// Presented as a pop-up (not an inline section) so it works the same way
// from anywhere it's triggered — the Leave page's per-day "Upload MC" button,
// the Home page's "Medical certificate required" tile, or straight after
// submitting a sick leave request — without forcing a page redirect/scroll.
window.openMC = function(sickId,date) {
  _mcS=sickId; _mcD=date; _mcF=[];
  const existing = document.getElementById('mc-overlay');
  if(existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'mc-overlay';
  overlay.className = 'uf-guide-overlay';
  overlay.setAttribute('role','dialog');
  overlay.addEventListener('click', e => { if(e.target === overlay) closeMC(); });
  overlay.innerHTML = `
    <style>
      .uf-guide-overlay{position:fixed;inset:0;background:rgba(15,15,14,.42);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);z-index:9998;display:flex;align-items:center;justify-content:center;padding:18px;animation:leaveFadeIn .16s ease}
      .uf-guide-modal{width:100%;max-width:480px;max-height:min(620px,88dvh);overflow:auto;background:#fff;border-radius:20px;box-shadow:0 22px 60px rgba(0,0,0,.24);padding:20px;animation:leaveModalIn .2s cubic-bezier(.22,.8,.3,1)}
      .uf-guide-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding-bottom:14px;border-bottom:1px solid rgba(24,24,22,.09);margin-bottom:14px}
      .uf-guide-title{font-size:1.05rem;font-weight:800;color:#181816;font-family:'DM Serif Display',Georgia,serif}
      .uf-guide-sub{font-size:.76rem;color:#77776e;margin-top:4px;line-height:1.4}
      .uf-guide-close{width:32px;height:32px;border-radius:50%;border:1px solid rgba(24,24,22,.12);background:#f6f6f1;font-size:20px;line-height:1;cursor:pointer;color:#58584e;display:flex;align-items:center;justify-content:center;flex-shrink:0}
      .uf-guide-close:hover{background:#ecebe5}
      @keyframes leaveFadeIn{from{opacity:0}to{opacity:1}}
      @keyframes leaveModalIn{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
    </style>
    <div class="uf-guide-modal">
      <div class="uf-guide-head">
        <div>
          <div class="uf-guide-title">Upload certificate</div>
          <div class="uf-guide-sub">For sick day: ${esc(FDS(date))} — if this is part of a consecutive run of sick days, this covers the whole run.</div>
        </div>
        <button class="uf-guide-close" onclick="closeMC()" aria-label="Close">×</button>
      </div>
      <div id="mc-drop" style="border:2px dashed rgba(24,24,22,.15);border-radius:var(--r-md);padding:24px;text-align:center;cursor:pointer;margin-bottom:14px" onclick="qs('#mc-fi').click()">
        <div style="font-size:26px;margin-bottom:6px">📎</div>
        <div style="font-size:.88rem;font-weight:600;color:#58584e">Tap to select file(s)</div>
        <div style="font-size:.75rem;color:#98988f;margin-top:3px">JPG or PNG recommended · PDF accepted · multiple files allowed</div>
      </div>
      <input type="file" id="mc-fi" accept=".pdf,.jpg,.jpeg,.png" multiple style="display:none" onchange="handleMC(event)">
      <div id="mc-st" style="display:none;font-size:.82rem;margin-bottom:12px"></div>
      <div id="mc-err" style="display:none;color:#A32D2D;font-size:.82rem;margin-bottom:10px">⚠ Please select a file first.</div>
      <div class="btn-row">
        <button class="btn btn-secondary" style="flex:1" onclick="closeMC()">Cancel</button>
        <button id="mc-submit-btn" class="btn btn-primary" style="flex:1" onclick="window.submitMC()">Upload certificate</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
};

window.closeMC = function(){
  document.getElementById('mc-overlay')?.remove();
};

if (!window.__mcEscapeBound) {
  window.__mcEscapeBound = true;
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && document.getElementById('mc-overlay')) {
      closeMC();
    }
  });
}

function processMCFile_(file) {
  // Read the raw file as a data URL — used directly for non-images, and as the
  // fallback for any image the browser can't decode into a <canvas> (e.g. an
  // unconverted iPhone HEIC photo), so a file we can't compress still uploads
  // instead of leaving the picker hung forever.
  const readRaw = () => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = ev => resolve({ data: ev.target.result, name: file.name, type: file.type || 'application/octet-stream', origName: file.name });
    r.onerror = () => reject(new Error(`Could not read "${file.name}"`));
    r.readAsDataURL(file);
  });

  if (!file.type.startsWith('image/')) return readRaw();

  return new Promise(resolve => {
    const r = new FileReader();
    r.onerror = () => resolve(readRaw());
    r.onload = ev => {
      const img = new Image();
      img.onerror = () => resolve(readRaw());
      img.onload = () => {
        try {
          const MAX=1400; let w=img.width,h=img.height;
          if(w>MAX||h>MAX){if(w>h){h=Math.round(h*MAX/w);w=MAX;}else{w=Math.round(w*MAX/h);h=MAX;}}
          const cv=document.createElement('canvas'); cv.width=w;cv.height=h;
          cv.getContext('2d').drawImage(img,0,0,w,h);
          const data=cv.toDataURL('image/jpeg',0.75);
          resolve({data,name:file.name.replace(/\.[^.]+$/,'.jpg'),type:'image/jpeg',origName:file.name});
        } catch(err) {
          resolve(readRaw());
        }
      };
      img.src=ev.target.result;
    };
    r.readAsDataURL(file);
  });
}

window.handleMC = async function(e) {
  const files=Array.from(e.target.files||[]); if(!files.length) return;
  const st=qs('#mc-st'); if(st){st.style.display='block';st.style.color='#98988f';st.textContent='⏳ Processing...';}
  // A hard timeout guarantees the UI never gets stuck on "Processing…" —
  // if a file genuinely can't be read within 20s, surface an error instead
  // of leaving the upload button permanently blocked.
  const withTimeout = p => Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out reading file')), 20000))
  ]);
  try {
    const processed = await withTimeout(Promise.all(files.map(processMCFile_)));
    _mcF=processed;
    if(st){
      const totalKb=Math.round(processed.reduce((n,f)=>n+f.data.length,0)*.75/1024);
      st.style.color=totalKb>3000?'#BA7517':'#0F6E56';
      st.textContent=`✓ ${processed.length} file${processed.length>1?'s':''} ready (${totalKb}KB)`;
    }
    const drop=qs('#mc-drop'); if(drop) drop.style.borderColor='#0F6E56';
  } catch(err) {
    console.error('MC file processing failed:', err);
    _mcF=[];
    if(st){ st.style.display='block'; st.style.color='#A32D2D'; st.textContent=`⚠ Could not process file(s): ${err.message}. Please try a different photo or format.`; }
  }
};

window.submitMC = async function() {
  const errEl = qs('#mc-err');
  const btn = qs('#mc-submit-btn');

  if (!_mcF.length) {
    if (errEl) errEl.style.display = 'block';
    return;
  }

  const empName = `${state.emp.first || ''} ${state.emp.last || ''}`.trim();
  const sickDays = getList('sickDays');
  const currentSick = sickDays.find(s => s.id === _mcS);
  const spell = currentSick
    ? sickSpellForEmp_(sickDays, state.emp.id, currentSick.date)
    : { from: _mcD, to: _mcD };
  const relatedSickDays = sickDays.filter(s => s.empId === state.emp.id && s.date >= spell.from && s.date <= spell.to);
  const sickIds = relatedSickDays.length ? relatedSickDays.map(s => s.id) : [_mcS];
  const dateRangeLabel = spell.from === spell.to ? FDS(spell.from) : `${FDS(spell.from)} - ${FDS(spell.to)}`;

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Uploading…';
  }

  toast('Uploading certificate...', 'info', 15000);

  try {
    const mcs = getList('medCerts');
    const uploadedRecords = [];

    for (let i = 0; i < _mcF.length; i++) {
      const { data, name, type } = _mcF[i];
      const mcId = 'mc' + Date.now() + '_' + i;
      const ext = (name.match(/\.[^.]+$/) || [''])[0];
      const suffix = _mcF.length > 1 ? ` (${i + 1} of ${_mcF.length})` : '';
      const driveFileName = `Medical Certificate - ${empName} - ${dateRangeLabel}${suffix}${ext}`;

      const r = await gasPost({
        action: 'uploadMC',
        mcId,
        empId: state.emp.id,
        empName,
        date: _mcD,
        sickId: _mcS,
        fileName: name,
        driveFileName,
        fileType: type,
        data
      });

      const ok = r?.ok || r?.result?.ok;
      if (!ok) throw new Error(r?.error || r?.result?.error || 'Upload failed');

      const result = r?.result || r;

      const fileId = result.fileId || result.file_id || result.id || '';
      const fileUrl = result.fileUrl || result.file_url || result.url || result.webViewLink || '';
      const downloadUrl = result.downloadUrl || result.download_url || '';
      const driveFolderId = result.folderId || result.driveFolderId || '1HDf6Wk7UIHl4hvaTByrUINZOqckCS_1q';

      if (!fileId && !fileUrl) {
        throw new Error('Upload completed, but no Google Drive file ID or URL was returned.');
      }

      const record = {
        id: mcId,
        empId: state.emp.id,
        date: _mcD,
        sickId: _mcS,
        sickDayIds: sickIds,
        fileName: name,
        driveFileName,
        fileType: type,
        fileId,
        fileUrl,
        downloadUrl,
        driveFolderId,
        uploadedAt: new Date().toISOString(),
        managerNotified: true
      };
      mcs.push(record);
      uploadedRecords.push(record);
    }

    sickDays.forEach(s => {
      if (sickIds.includes(s.id)) {
        s.mcUploaded = true;
        s.medCertId = uploadedRecords[0].id;
      }
    });

    await saveList('sickDays', sickDays);
    await saveList('medCerts', mcs);

    await gasPost({
      action: 'sendEmail',
      fn: 'sendMCUploadNotification',
      payload: {
        empId: state.emp.id,
        empName,
        date: _mcD,
        fileName: uploadedRecords.map(r => r.fileName).join(', '),
        fileUrl: uploadedRecords[0].fileUrl
      }
    }).catch(err => console.warn('MC email failed:', err));

    closeMC();
    _mcF = [];

    const fresh = await getAllData();
    if (fresh.ok) state.allData = fresh.data || state.allData;

    renderLeave();
    renderHome();

    toast('Certificate uploaded and linked to sick leave. ✓', 'success');

  } catch (e) {
    console.error('MC upload failed:', e);
    toast('Upload failed: ' + e.message, 'error', 6000);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Upload certificate';
    }
  }
};

// ── OT ─────────────────────────────────────────────────────────
function otBadgeHTML_(o) {
  if (o.approved === true) return `<span class="badge badge-green">Approved</span>`;
  if (o.approved === false) return `<span class="badge badge-red">${o.staffConfirmed === false ? 'Declined by you' : 'Denied by manager'}</span>`;

  if (
    o.requestedBy === 'manager' &&
    o.availConfirmed !== true &&
    o.staffConfirmed !== false
  ) {
    return `<span class="badge badge-amber">Awaiting your response</span>`;
  }

  return `<span class="badge badge-amber">Pending</span>`;
}

function otRequestCardHTML_(o) {
  const needsStaffResponse =
    o.requestedBy === 'manager' &&
    o.availConfirmed !== true &&
    o.approved !== true &&
    o.approved !== false;

  // Only the staff member's OWN requests (not ones the manager initiated)
  // can be edited/cancelled here — editing stops once a decision is made,
  // but cancelling stays available after approval since that's exactly
  // when it matters most (plans change after the fact).
  const isMine = o.requestedBy !== 'manager';
  const isPending = o.approved !== true && o.approved !== false;
  const canEdit = isMine && isPending;
  const canCancel = isMine && o.approved !== false;

  return `
    <div class="card list-card" id="ot-card-${esc(o.id)}">
      <div style="flex:1;min-width:0">
        <div class="list-title">${esc(FDS(o.date))} · ${esc(o.start || '')} – ${esc(o.end || '')}</div>
        ${o.reason ? `<div class="list-copy">${esc(o.reason)}</div>` : ''}
        ${o.task ? `<div class="list-copy">Task: ${esc(o.task)}</div>` : ''}
        ${o.staffDenialReason ? `<div class="list-copy" style="color:#A32D2D">Your decline reason: ${esc(o.staffDenialReason)}</div>` : ''}
        ${(o.approved === false && o.staffConfirmed !== false && o.denialReason) ? `<div class="list-copy" style="color:#A32D2D">Manager's reason: ${esc(o.denialReason)}</div>` : ''}
      </div>

      <div style="display:flex;flex-direction:column;gap:7px;align-items:flex-end">
        ${otBadgeHTML_(o)}

        ${needsStaffResponse ? `
          <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">
            <button class="btn btn-primary btn-sm" type="button" onclick="respondManagerOT('${o.id}', true)">
              Approve
            </button>
            <button class="btn btn-secondary btn-sm" type="button" onclick="respondManagerOT('${o.id}', false)">
              Decline
            </button>
          </div>
        ` : ''}

        ${(canEdit || canCancel) ? `
          <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">
            ${canEdit ? `<button class="btn btn-secondary btn-sm" type="button" onclick="editMyOT('${o.id}')">Edit</button>` : ''}
            ${canCancel ? `<button class="btn btn-secondary btn-sm" type="button" style="color:#A32D2D;border-color:rgba(163,45,45,.3)" onclick="cancelMyOT('${o.id}')">Cancel</button>` : ''}
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

// "Active" = anything still needing a decision (pending, regardless of
// date), plus anything already approved for today or tomorrow — so the
// page stays short and relevant instead of listing every OT request ever
// made. Everything else (older approved requests, declined/denied ones)
// lives in the "OT History" pop-up instead.
function isActiveOTRequest_(o, todayStr, tomorrowStr) {
  const isPending = o.approved !== true && o.approved !== false;
  if (isPending) return true;
  return o.approved === true && (o.date === todayStr || o.date === tomorrowStr);
}

function renderOT() {
  const emp = state.emp;
  const todayStr = today();
  const tomorrowStr = addDays(todayStr, 1);
  const reqs = getList('otRequests')
    .filter(o => String(o.empId) === String(emp.id))
    .sort((a,b) => (b.date || "").localeCompare(a.date || ""));

  const activeReqs = reqs.filter(o => isActiveOTRequest_(o, todayStr, tomorrowStr));

  qs('#view-ot').innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Overtime</h1>
        <div class="page-subtitle">Submit and review overtime requests.</div>
      </div>
      <button class="btn btn-primary" type="button" onclick="openOTForm()">+ Request OT</button>
    </div>

    <div id="ot-form"></div>

    <div class="page-header" style="margin-bottom:0">
      <div class="section-label" style="margin:0">My OT requests</div>
      <button class="btn btn-secondary btn-sm" type="button" onclick="openOTHistory()">OT History</button>
    </div>
    <div class="info-grid">
      ${activeReqs.length ? activeReqs.map(otRequestCardHTML_).join('') : '<div class="helper-note">No active OT requests — pending requests and anything approved for today or tomorrow will show up here.</div>'}
    </div>

    <div class="page-header" style="margin-top:28px">
      <div>
        <div class="section-label" style="margin:0">Shift time changes</div>
        <div class="page-subtitle">Request a different start/end time for an already-rostered shift.</div>
      </div>
      <button class="btn btn-primary" type="button" onclick="openShiftAdjustmentForm()">+ Request a time change</button>
    </div>

    <div id="shiftadj-form"></div>

    <div class="info-grid">
      ${renderMyShiftAdjustmentRequests_()}
    </div>
  `;
}

// Full historical OT list, shown as a pop-up rather than inline so the main
// Overtime page doesn't force staff to scroll past every OT request ever
// made just to reach the shift time-change section below it.
window.openOTHistory = function() {
  const emp = state.emp;
  const reqs = getList('otRequests')
    .filter(o => String(o.empId) === String(emp.id))
    .sort((a,b) => (b.date || "").localeCompare(a.date || ""));

  const existing = document.getElementById('ot-history-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'ot-history-overlay';
  overlay.className = 'uf-guide-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'OT history');
  overlay.addEventListener('click', e => { if (e.target === overlay) closeOTHistory(); });
  overlay.innerHTML = `
    <style>
      .uf-guide-overlay{position:fixed;inset:0;background:rgba(15,15,14,.42);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);z-index:9998;display:flex;align-items:center;justify-content:center;padding:18px;animation:leaveFadeIn .16s ease}
      .uf-guide-modal{width:100%;max-width:480px;max-height:min(620px,88dvh);overflow:auto;background:#fff;border-radius:20px;box-shadow:0 22px 60px rgba(0,0,0,.24);padding:20px;animation:leaveModalIn .2s cubic-bezier(.22,.8,.3,1)}
      .uf-guide-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding-bottom:14px;border-bottom:1px solid rgba(24,24,22,.09);margin-bottom:14px}
      .uf-guide-title{font-size:1.05rem;font-weight:800;color:#181816;font-family:'DM Serif Display',Georgia,serif}
      .uf-guide-sub{font-size:.76rem;color:#77776e;margin-top:4px;line-height:1.4}
      .uf-guide-close{width:32px;height:32px;border-radius:50%;border:1px solid rgba(24,24,22,.12);background:#f6f6f1;font-size:20px;line-height:1;cursor:pointer;color:#58584e;display:flex;align-items:center;justify-content:center;flex-shrink:0}
      .uf-guide-close:hover{background:#ecebe5}
      @keyframes leaveFadeIn{from{opacity:0}to{opacity:1}}
      @keyframes leaveModalIn{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
    </style>
    <div class="uf-guide-modal">
      <div class="uf-guide-head">
        <div>
          <div class="uf-guide-title">OT history</div>
          <div class="uf-guide-sub">Every overtime request you've made or been sent, most recent first.</div>
        </div>
        <button class="uf-guide-close" onclick="closeOTHistory()" aria-label="Close">×</button>
      </div>
      <div class="info-grid">
        ${reqs.length ? reqs.map(otRequestCardHTML_).join('') : '<div class="helper-note">No OT requests yet.</div>'}
      </div>
    </div>`;
  document.body.appendChild(overlay);
};

window.closeOTHistory = function() {
  document.getElementById('ot-history-overlay')?.remove();
};

if (!window.__otHistoryEscapeBound) {
  window.__otHistoryEscapeBound = true;
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && document.getElementById('ot-history-overlay')) {
      closeOTHistory();
    }
  });
}

function renderMyShiftAdjustmentRequests_() {
  const emp = state.emp;
  const reqs = getList('shiftAdjustmentRequests')
    .filter(r => String(r.empId) === String(emp.id))
    .sort((a,b) => (b.date || "").localeCompare(a.date || ""));

  if (!reqs.length) return '<div class="helper-note">No shift time change requests yet.</div>';

  const badge = r => {
    if (r.status === 'approved') return `<span class="badge badge-green">Approved</span>`;
    if (r.status === 'denied') return `<span class="badge badge-red">Denied</span>`;
    return `<span class="badge badge-amber">Pending</span>`;
  };

  return reqs.map(r => `
    <div class="card list-card">
      <div style="flex:1;min-width:0">
        <div class="list-title">${esc(FDS(r.date))} · ${esc(r.originalStart || '?')}–${esc(r.originalEnd || '?')} → <strong>${esc(r.requestedStart || '?')}–${esc(r.requestedEnd || '?')}</strong></div>
        ${r.reason ? `<div class="list-copy">${esc(r.reason)}</div>` : ''}
        ${r.denialReason ? `<div class="list-copy" style="color:#A32D2D">Denied reason: ${esc(r.denialReason)}</div>` : ''}
      </div>
      <div style="display:flex;flex-direction:column;gap:7px;align-items:flex-end">
        ${badge(r)}
      </div>
    </div>
  `).join('');
}

// Break policy, keyed off gross (total) shift hours — mirrors the Manager
// Portal's calcBreakMin so an OT-extended shift picks up the right break
// allowance wherever it's read from, not just recalculated live on-screen.
//   3–5h   = 10 min
//   6–7.5h = 40 min
//   8h+    = 50 min
//   <3h    = no mandated break
function calcBreakMin(start, end) {
  if (!start || !end) return 0;
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  const grossHrs = ((eh * 60 + em) - (sh * 60 + sm)) / 60;
  if (grossHrs > 8) return 50;
  if (grossHrs >= 6) return 40;
  if (grossHrs >= 3) return 10;
  return 0;
}

async function applyApprovedOTToShift(ot) {
  const shifts = getList('shifts');

  // Normalise IDs to strings before comparison — Supabase can return numeric IDs
  // while the local cache may have them as strings, causing bare === to miss the
  // match and incorrectly fall through to creating a phantom standalone OT shift
  // that never merges into (and therefore never updates the start/end time of)
  // the staff member's actual rostered shift.
  const otEmpId = String(ot.empId ?? '');
  const otDate = String(ot.date ?? '');

  const shiftIdx = shifts.findIndex(s =>
    String(s.empId ?? '') === otEmpId &&
    String(s.date ?? '') === otDate &&
    !s.isOT
  );

  if (shiftIdx >= 0) {
    const s = shifts[shiftIdx];

    const origStart = s.otOriginalStart || s.start;
    const origEnd = s.otOriginalEnd || s.end;

    const newStart = ot.start < origStart ? ot.start : origStart;
    const newEnd = ot.end > origEnd ? ot.end : origEnd;

    const annotations = Array.isArray(s.otAnnotations)
      ? [...s.otAnnotations]
      : [];

    if (!annotations.find(a => a.otId === ot.id)) {
      annotations.push({
        otId: ot.id,
        start: ot.start,
        end: ot.end,
        reason: ot.reason || ''
      });
    }

    const updatedShift = {
      ...s,
      start: newStart,
      end: newEnd,
      breakMin: calcBreakMin(newStart, newEnd),
      published: true,
      status: 'published',
      otOriginalStart: origStart,
      otOriginalEnd: origEnd,
      otAnnotations: annotations
    };

    const dbRow = {
      id: updatedShift.id,
      emp_id: updatedShift.empId,
      date: updatedShift.date,
      start: updatedShift.start,
      end: updatedShift.end,
      break_min: updatedShift.breakMin,
      paid_break_min: updatedShift.paidBreakMin || 0,
      role: updatedShift.role || '',
      notes: updatedShift.notes || '',
      published: updatedShift.published === true,
      status: updatedShift.status || '',
      is_ot: updatedShift.isOT || false,
      ot_id: updatedShift.otId || null,
      ot_original_start: updatedShift.otOriginalStart,
      ot_original_end: updatedShift.otOriginalEnd,
      ot_annotations: updatedShift.otAnnotations || []
    };

    const { error } = await supabase
      .from('shifts')
      .upsert(dbRow, { onConflict: 'id' });

    if (error) throw error;

  } else {
    const staff = getList('staff');
    const emp = staff.find(s => String(s.id) === String(ot.empId));

    const dbRow = {
      id: 'sh-ot-' + Date.now(),
      emp_id: ot.empId,
      date: ot.date,
      start: ot.start,
      end: ot.end,
      break_min: 0,
      paid_break_min: 0,
      role: emp ? emp.role : '',
      notes: 'OT: ' + (ot.reason || ''),
      published: true,
      status: 'ot',
      is_ot: true,
      ot_id: ot.id,
      ot_annotations: [{
        otId: ot.id,
        start: ot.start,
        end: ot.end,
        reason: ot.reason || ''
      }]
    };

    const { error } = await supabase
      .from('shifts')
      .upsert(dbRow, { onConflict: 'id' });

    if (error) throw error;
  }
}

// Undoes applyApprovedOTToShift's merge when an already-approved OT request
// is cancelled by the staff member who requested it — mirrors the Manager
// Portal's reverseOTFromShift() so the rostered shift goes back to its
// pre-OT hours (or the standalone OT shift row is removed) instead of
// silently keeping the extended hours after the OT itself is gone.
async function reverseMyOTFromShift_(ot) {
  const shifts = getList('shifts');
  const otEmpId = String(ot.empId ?? '');
  const otDate = String(ot.date ?? '');
  const otId = ot.id;

  const standalone = shifts.find(s =>
    String(s.empId ?? '') === otEmpId &&
    String(s.date ?? '') === otDate &&
    s.isOT &&
    String(s.otId ?? '') === String(otId)
  );

  if (standalone) {
    const { error } = await supabase.from('shifts').delete().eq('id', standalone.id);
    if (error) throw error;
    return;
  }

  const s = shifts.find(x =>
    String(x.empId ?? '') === otEmpId &&
    String(x.date ?? '') === otDate &&
    !x.isOT &&
    !(x.entryType === 'leave' || x.entry_type === 'leave')
  );
  if (!s) return;

  const annotations = Array.isArray(s.otAnnotations)
    ? s.otAnnotations.filter(a => a.otId !== otId)
    : [];

  const origStart = s.otOriginalStart || s.start;
  const origEnd = s.otOriginalEnd || s.end;

  let newStart = origStart;
  let newEnd = origEnd;
  annotations.forEach(a => {
    if (a.start && a.start < newStart) newStart = a.start;
    if (a.end && a.end > newEnd) newEnd = a.end;
  });

  const dbRow = {
    id: s.id,
    emp_id: s.empId,
    date: s.date,
    start: newStart,
    end: newEnd,
    break_min: calcBreakMin(newStart, newEnd),
    paid_break_min: s.paidBreakMin || 0,
    role: s.role || '',
    notes: s.notes || '',
    published: s.published === true,
    status: s.status || '',
    is_ot: s.isOT || false,
    ot_id: s.otId || null,
    ot_original_start: annotations.length ? origStart : null,
    ot_original_end: annotations.length ? origEnd : null,
    ot_annotations: annotations
  };

  const { error } = await supabase.from('shifts').upsert(dbRow, { onConflict: 'id' });
  if (error) throw error;
}

window.respondManagerOT = async function(id, accepted) {
  const reqs = getList('otRequests');
  const ot = reqs.find(o => o.id === id && o.empId === state.emp.id);

  if (!ot) {
    toast('Could not find this OT request.', 'error');
    return;
  }

  let denialReason = '';

  if (!accepted) {
    denialReason = prompt('Please provide a reason for declining this OT request:') || '';

    if (!denialReason.trim()) {
      toast('A reason is required to decline OT.', 'warning');
      return;
    }
  }

  try {
    const update = accepted
      ? {
          staff_confirmed: true,
          avail_confirmed: true,
          approved: true,
          staff_denial_reason: null
        }
      : {
          staff_confirmed: false,
          avail_confirmed: false,
          approved: false,
          staff_denial_reason: denialReason.trim()
        };

    const { error } = await supabase
      .from('ot_requests')
      .update(update)
      .eq('id', id)
      .eq('emp_id', state.emp.id);

    if (error) throw error;

    if (accepted) {
      await applyApprovedOTToShift({
        ...ot,
        staffConfirmed: true,
        availConfirmed: true,
        approved: true
      });
    }

    await gasPost({
      action: 'sendEmail',
      fn: 'sendOTDecisionEmail',
      payload: {
        empId: state.emp.id,
        decision: accepted ? 'approved' : 'declined',
        date: ot.date,
        start: ot.start,
        end: ot.end,
        reason: accepted ? (ot.reason || '') : denialReason.trim(),
        source: 'Staff Portal'
      }
    }).catch(err => console.warn('OT response email failed:', err));

    if (!accepted) {
      notifyManagerOfOTEvent_('decline', ot, `${state.emp.first || ''} ${state.emp.last || ''}`.trim())
        .catch(err => console.warn('Manager OT SMS notify failed:', err.message));
    }

    const fresh = await getAllData();
    if (fresh.ok) state.allData = fresh.data || state.allData;

    renderOT();
    renderRoster();
    renderHome();

    toast(
      accepted
        ? 'OT approved and added to your roster. ✓'
        : 'OT declined. Your manager has been notified.',
      accepted ? 'success' : 'info',
      5000
    );

  } catch (e) {
    console.error('OT response failed:', e);
    toast('Could not submit OT response: ' + e.message, 'error', 6000);
  }
};

// ── WEEKEND SHIFT REQUESTS ───────────────────────────────────────
// Approving adds a brand-new rostered shift on the proposed day (the staff
// member isn't normally rostered that day at all, unlike OT which extends
// an existing shift) — published immediately since the manager already
// confirmed a Pharmacist is rostered to cover it.
async function applyApprovedWeekendShiftToShift(req) {
  const staff = getList('staff');
  const emp = staff.find(s => String(s.id) === String(req.empId));

  const dbRow = {
    id: 'sh-wknd-' + Date.now(),
    emp_id: req.empId,
    date: req.date,
    start: req.start,
    end: req.end,
    break_min: calcBreakMin(req.start, req.end),
    paid_break_min: 0,
    role: emp ? emp.role : '',
    notes: 'Weekend shift: ' + (req.reason || ''),
    published: true,
    status: 'published',
    is_ot: false
  };

  const { error } = await supabase.from('shifts').upsert(dbRow, { onConflict: 'id' });
  if (error) throw error;
}

window.respondWeekendShift = async function(id, accepted) {
  const reqs = getList('weekendShiftRequests');
  const req = reqs.find(r => r.id === id && String(r.empId) === String(state.emp.id));

  if (!req) {
    toast('Could not find this weekend shift request.', 'error');
    return;
  }

  let declineReason = '';

  if (!accepted) {
    declineReason = prompt('Please provide a reason for declining this weekend shift request:') || '';
    if (!declineReason.trim()) {
      toast('A reason is required to decline.', 'warning');
      return;
    }
  }

  try {
    const update = accepted
      ? { status: 'approved', decided_at: new Date().toISOString(), decline_reason: null }
      : { status: 'declined', decided_at: new Date().toISOString(), decline_reason: declineReason.trim() };

    const { error } = await supabase
      .from('weekend_shift_requests')
      .update(update)
      .eq('id', id)
      .eq('emp_id', state.emp.id);

    if (error) throw error;

    if (accepted) {
      await applyApprovedWeekendShiftToShift(req);
    }

    const fresh = await getAllData();
    if (fresh.ok) state.allData = fresh.data || state.allData;

    renderHome();
    renderRoster();

    toast(
      accepted
        ? 'Weekend shift approved and added to your roster. ✓'
        : 'Weekend shift declined. Your manager has been notified.',
      accepted ? 'success' : 'info',
      5000
    );

  } catch (e) {
    console.error('Weekend shift response failed:', e);
    toast('Could not submit your response: ' + e.message, 'error', 6000);
  }
};



window.openOTForm = function() {
  const c = qs('#ot-form');
  if (!c) return;

  c.innerHTML = `
    <div class="card" style="margin-bottom:14px">
      <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.3rem;margin-bottom:16px">New overtime request</div>

      <div class="form-grid">
        <div class="input-wrap">
          <label for="ot-date">Date</label>
          <input class="input" id="ot-date" type="date" autocomplete="off">
        </div>

        <div class="input-wrap">
          <label for="ot-start">From</label>
          <input class="input" id="ot-start" type="time" autocomplete="off">
        </div>

        <div class="input-wrap">
          <label for="ot-end">To</label>
          <input class="input" id="ot-end" type="time" autocomplete="off">
        </div>

        <div class="input-wrap full-span">
          <label for="ot-reason">Reason</label>
          <textarea class="textarea" id="ot-reason" placeholder="Why is OT needed?"></textarea>
        </div>

        <div id="ot-err" style="display:none;color:#A32D2D;font-size:.82rem" class="full-span">
          ⚠ Please fill in date and times.
        </div>

        <div class="btn-row full-span">
          <button type="button" class="btn btn-secondary" onclick="qs('#ot-form').innerHTML=''">Cancel</button>
          <button type="button" class="btn btn-primary" id="ot-submit" onclick="submitOT()">Submit</button>
        </div>
      </div>
    </div>
  `;
};

window.submitOT = async function() {
  const date = qs('#ot-date')?.value || '';
  const start = qs('#ot-start')?.value || '';
  const end = qs('#ot-end')?.value || '';
  const reason = (qs('#ot-reason')?.value || '').trim();

  const errEl = qs('#ot-err');
  const btn = qs('#ot-submit');

  if (!date || !start || !end) {
    if (errEl) errEl.style.display = 'block';
    return;
  }

  if (errEl) errEl.style.display = 'none';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Submitting…';
  }

  const row = {
    id: 'ot' + Date.now(),
    emp_id: state.emp.id,
    date,
    start,
    end,
    reason,
    approved: null,
    requested_by: 'staff',
    submitted: new Date().toISOString(),
    staff_read: false,
    avail_confirmed: true
  };

  try {
    const { error } = await supabase
      .from('ot_requests')
      .insert([row]);

    if (error) throw error;

gasPost({
  action: 'sendEmail',
  fn: 'sendOTRequestNotification',
  payload: {
    empId: state.emp.id,
    empName: `${state.emp.first || ''} ${state.emp.last || ''}`.trim(),
    empFirst: state.emp.first || '',
    empLast: state.emp.last || '',
    empEmail: state.emp.email || '',
    empRole: state.emp.role || '',
    date,
    start,
    end,
    reason,
      requestedBy: 'staff',
      source: 'Staff Portal'
    }
  })
    .catch(err => console.warn('OT email failed:', err));

    notifyManagerOfOTEvent_('request', { date, start, end }, `${state.emp.first || ''} ${state.emp.last || ''}`.trim())
      .catch(err => console.warn('Manager OT SMS notify failed:', err.message));

    const fresh = await getAllData();
    state.allData = fresh.data || {};

    if (qs('#ot-form')) qs('#ot-form').innerHTML = '';
    renderOT();

    toast('OT request submitted! Your manager has been notified. ✓', 'success', 5000);

  } catch (e) {
    console.error('OT submit failed:', e);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Submit';
    }
    toast('Could not submit OT: ' + e.message, 'error', 5000);
  }
};

// ── EDIT / CANCEL MY OT REQUEST ──────────────────────────────────
window.editMyOT = function(id) {
  const o = getList('otRequests').find(x => String(x.id) === String(id));
  if (!o) return;
  const c = qs('#ot-form');
  if (!c) return;

  c.innerHTML = `
    <div class="card" style="margin-bottom:14px">
      <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.3rem;margin-bottom:16px">Edit overtime request</div>

      <div class="form-grid">
        <div class="input-wrap">
          <label for="ot-date">Date</label>
          <input class="input" id="ot-date" type="date" autocomplete="off" value="${esc(o.date || '')}">
        </div>

        <div class="input-wrap">
          <label for="ot-start">From</label>
          <input class="input" id="ot-start" type="time" autocomplete="off" value="${esc(o.start || '')}">
        </div>

        <div class="input-wrap">
          <label for="ot-end">To</label>
          <input class="input" id="ot-end" type="time" autocomplete="off" value="${esc(o.end || '')}">
        </div>

        <div class="input-wrap full-span">
          <label for="ot-reason">Reason</label>
          <textarea class="textarea" id="ot-reason" placeholder="Why is OT needed?">${esc(o.reason || '')}</textarea>
        </div>

        <div id="ot-err" style="display:none;color:#A32D2D;font-size:.82rem" class="full-span">
          ⚠ Please fill in date and times.
        </div>

        <div class="btn-row full-span">
          <button type="button" class="btn btn-secondary" onclick="qs('#ot-form').innerHTML=''">Cancel</button>
          <button type="button" class="btn btn-primary" id="ot-submit" onclick="submitOTEdit('${esc(o.id)}')">Save changes</button>
        </div>
      </div>
    </div>
  `;
  c.scrollIntoView({ behavior: 'smooth', block: 'start' });
};

window.submitOTEdit = async function(id) {
  const date = qs('#ot-date')?.value || '';
  const start = qs('#ot-start')?.value || '';
  const end = qs('#ot-end')?.value || '';
  const reason = (qs('#ot-reason')?.value || '').trim();

  const errEl = qs('#ot-err');
  const btn = qs('#ot-submit');

  if (!date || !start || !end) {
    if (errEl) errEl.style.display = 'block';
    return;
  }

  if (errEl) errEl.style.display = 'none';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Saving…';
  }

  try {
    const { error } = await supabase
      .from('ot_requests')
      .update({ date, start, end, reason })
      .eq('id', id);

    if (error) throw error;

    // An UPDATE blocked by an RLS policy reports success with zero rows
    // affected, not an error — verify the change actually landed instead of
    // optimistically claiming success and leaving the stale request to
    // silently reappear on the next refresh.
    const verify = await supabase.from('ot_requests').select('date,start,end,reason').eq('id', id).maybeSingle();
    if (verify.error) throw verify.error;
    if (!verify.data || verify.data.date !== date || verify.data.start !== start || verify.data.end !== end) {
      throw new Error('The change did not save — please check your connection and try again.');
    }

    const fresh = await getAllData();
    state.allData = fresh.data || {};

    if (qs('#ot-form')) qs('#ot-form').innerHTML = '';
    renderOT();

    toast('OT request updated. ✓', 'success', 4000);

  } catch (e) {
    console.error('OT edit failed:', e);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Save changes';
    }
    toast('Could not save changes: ' + e.message, 'error', 6000);
  }
};

window.cancelMyOT = async function(id) {
  const o = getList('otRequests').find(x => String(x.id) === String(id));
  if (!o) return;

  const wasApproved = o.approved === true;
  const msg = wasApproved
    ? 'Cancel this overtime request? Since it was already approved, your rostered shift will be restored to its original hours.'
    : 'Cancel this overtime request?';
  if (!confirm(msg)) return;

  const card = qs('#ot-card-' + id);
  const cancelBtn = card ? card.querySelector('button[onclick*="cancelMyOT"]') : null;
  if (cancelBtn) { cancelBtn.disabled = true; cancelBtn.textContent = 'Cancelling…'; }

  try {
    if (wasApproved) {
      await reverseMyOTFromShift_(o);
    }

    const { error } = await supabase.from('ot_requests').delete().eq('id', id);
    if (error) throw error;

    // A DELETE blocked by an RLS policy also reports success with zero rows
    // affected — re-select to confirm it's actually gone before telling the
    // staff member it worked.
    const verify = await supabase.from('ot_requests').select('id').eq('id', id).maybeSingle();
    if (verify.error && verify.error.code !== 'PGRST116') throw verify.error;
    if (verify.data) throw new Error('Could not cancel this request — please try again or check your connection.');

    const fresh = await getAllData();
    state.allData = fresh.data || {};

    renderOT();
    toast('OT request cancelled.', 'success', 4000);

  } catch (e) {
    console.error('OT cancel failed:', e);
    if (cancelBtn) { cancelBtn.disabled = false; cancelBtn.textContent = 'Cancel'; }
    toast('Could not cancel: ' + e.message, 'error', 6000);
  }
};

window.openShiftAdjustmentForm = function() {
  const c = qs('#shiftadj-form');
  if (!c) return;

  const emp = state.emp;
  const myShifts = getList('shifts')
    .filter(s => isMyEmpId_(s.empId) && s.published && s.date >= today() && !(s.entryType === 'leave' || s.entry_type === 'leave') && !s.isOT && !s.is_ot)
    .sort((a,b) => (a.date || '').localeCompare(b.date || '') || (a.start || '').localeCompare(b.start || ''));

  if (!myShifts.length) {
    c.innerHTML = `<div class="card" style="margin-bottom:14px"><div class="helper-note">You have no upcoming rostered shifts to change.</div></div>`;
    return;
  }

  c.innerHTML = `
    <div class="card" style="margin-bottom:14px">
      <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.3rem;margin-bottom:16px">New shift time change request</div>

      <div class="form-grid">
        <div class="input-wrap full-span">
          <label for="shiftadj-shift">Which shift?</label>
          <select class="input" id="shiftadj-shift" onchange="updateShiftAdjustmentCurrentTimes_()">
            ${myShifts.map(s => `<option value="${esc(s.id)}" data-start="${esc(s.start||'')}" data-end="${esc(s.end||'')}" data-date="${esc(s.date||'')}">${esc(FDS(s.date))} · ${esc(s.start||'')}–${esc(s.end||'')}</option>`).join('')}
          </select>
        </div>

        <div class="input-wrap">
          <label for="shiftadj-start">New start</label>
          <input class="input" id="shiftadj-start" type="time" autocomplete="off">
        </div>

        <div class="input-wrap">
          <label for="shiftadj-end">New end</label>
          <input class="input" id="shiftadj-end" type="time" autocomplete="off">
        </div>

        <div class="input-wrap full-span">
          <label for="shiftadj-reason">Reason</label>
          <textarea class="textarea" id="shiftadj-reason" placeholder="Why do you need this time change?"></textarea>
        </div>

        <div class="input-wrap full-span" style="display:flex;align-items:flex-start;gap:8px">
          <input type="checkbox" id="shiftadj-cover" style="margin-top:3px">
          <label for="shiftadj-cover" style="font-weight:400">I've organised cover with the team members affected by this change</label>
        </div>

        <div class="input-wrap full-span">
          <label for="shiftadj-cover-notes">Who's covering? (optional)</label>
          <input class="input" id="shiftadj-cover-notes" type="text" placeholder="e.g. Sam is covering 8am-9am">
        </div>

        <div id="shiftadj-err" style="display:none;color:#A32D2D;font-size:.82rem" class="full-span">
          ⚠ Please choose new times, give a reason, and confirm cover has been organised.
        </div>

        <div class="btn-row full-span">
          <button type="button" class="btn btn-secondary" onclick="qs('#shiftadj-form').innerHTML=''">Cancel</button>
          <button type="button" class="btn btn-primary" id="shiftadj-submit" onclick="submitShiftAdjustment()">Submit</button>
        </div>
      </div>
    </div>
  `;
};

window.updateShiftAdjustmentCurrentTimes_ = function() {
  const sel = qs('#shiftadj-shift');
  const opt = sel?.selectedOptions?.[0];
  if (!opt) return;
  if (qs('#shiftadj-start')) qs('#shiftadj-start').value = opt.dataset.start || '';
  if (qs('#shiftadj-end')) qs('#shiftadj-end').value = opt.dataset.end || '';
}

window.submitShiftAdjustment = async function() {
  const sel = qs('#shiftadj-shift');
  const opt = sel?.selectedOptions?.[0];
  const shiftId = sel?.value || '';
  const date = opt?.dataset.date || '';
  const originalStart = opt?.dataset.start || '';
  const originalEnd = opt?.dataset.end || '';
  const requestedStart = qs('#shiftadj-start')?.value || '';
  const requestedEnd = qs('#shiftadj-end')?.value || '';
  const reason = (qs('#shiftadj-reason')?.value || '').trim();
  const coverArranged = !!qs('#shiftadj-cover')?.checked;
  const coverNotes = (qs('#shiftadj-cover-notes')?.value || '').trim();

  const errEl = qs('#shiftadj-err');
  const btn = qs('#shiftadj-submit');

  if (!shiftId || !requestedStart || !requestedEnd || !reason || !coverArranged) {
    if (errEl) errEl.style.display = 'block';
    return;
  }
  if (requestedEnd <= requestedStart) {
    if (errEl) { errEl.textContent = '⚠ New end time must be after the new start time.'; errEl.style.display = 'block'; }
    return;
  }

  if (errEl) errEl.style.display = 'none';
  if (btn) { btn.disabled = true; btn.textContent = 'Submitting…'; }

  const row = {
    id: 'shiftadj' + Date.now(),
    emp_id: state.emp.id,
    shift_id: shiftId,
    date,
    original_start: originalStart,
    original_end: originalEnd,
    requested_start: requestedStart,
    requested_end: requestedEnd,
    reason,
    cover_arranged: coverArranged,
    cover_notes: coverNotes || null,
    status: 'pending',
    denial_reason: null,
    decided_at: null,
    created_at: new Date().toISOString()
  };

  try {
    const { error } = await supabase
      .from('shift_adjustment_requests')
      .insert([row]);

    if (error) throw error;

    gasPost({
      action: 'sendEmail',
      fn: 'sendShiftAdjustmentRequestNotification',
      payload: {
        empId: state.emp.id,
        empName: `${state.emp.first || ''} ${state.emp.last || ''}`.trim(),
        empFirst: state.emp.first || '',
        empLast: state.emp.last || '',
        empEmail: state.emp.email || '',
        empRole: state.emp.role || '',
        date,
        originalStart, originalEnd,
        requestedStart, requestedEnd,
        reason,
        coverArranged,
        coverNotes,
        source: 'Staff Portal'
      }
    }).catch(err => console.warn('Shift adjustment email failed:', err));

    const fresh = await getAllData();
    state.allData = fresh.data || {};

    if (qs('#shiftadj-form')) qs('#shiftadj-form').innerHTML = '';
    renderOT();

    toast('Time change request submitted! Your manager has been notified. ✓', 'success', 5000);

  } catch (e) {
    console.error('Shift adjustment submit failed:', e);
    if (btn) { btn.disabled = false; btn.textContent = 'Submit'; }
    toast('Could not submit request: ' + e.message, 'error', 5000);
  }
};

function normaliseAvailabilityEntry_(value) {
  if (value === false || value === null) {
    return { mode: 'unavailable', start: '', end: '' };
  }

  if (value === true || value === undefined) {
    return { mode: 'full', start: '', end: '' };
  }

  if (typeof value === 'string') {
    const mode = value.toLowerCase();
    return {
      mode: mode === 'times' ? 'times' : mode === 'unavailable' ? 'unavailable' : 'full',
      start: '',
      end: ''
    };
  }

  const mode = String(value.mode || value.type || (value.available === false ? 'unavailable' : 'full')).toLowerCase();
  return {
    mode: mode === 'times' ? 'times' : mode === 'unavailable' ? 'unavailable' : 'full',
    start: cleanTime_(value.start || value.from || ''),
    end: cleanTime_(value.end || value.to || '')
  };
}

function availabilityForDay_(emp, day) {
  return normaliseAvailabilityEntry_(emp?.availability?.[day]);
}

function availabilityLabel_(entry) {
  const value = normaliseAvailabilityEntry_(entry);
  if (value.mode === 'unavailable') return 'Unavailable';
  if (value.mode === 'times') return `${value.start || '—'} – ${value.end || '—'}`;
  return 'Available all day';
}

function availabilityEditorHTML_(emp) {
  const days = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  return `
    <div class="card" style="margin-bottom:18px">
      <div style="font-weight:700;font-size:1rem;margin-bottom:4px">Your regular availability</div>
      <div style="font-size:.82rem;color:#58584e;line-height:1.5;margin-bottom:14px">
        Set each day as fully available, unavailable, or available between specific times. Changes are visible to managers immediately.
      </div>
      <div id="availability-save-message" style="display:none;margin-bottom:12px"></div>
      <div style="display:flex;flex-direction:column;gap:9px">
        ${days.map(day => {
          const entry = availabilityForDay_(emp, day);
          return `
            <div style="border:1px solid rgba(24,24,22,.09);border-radius:14px;padding:12px;background:#fff" data-availability-day="${day}">
              <div style="display:grid;grid-template-columns:54px minmax(0,1fr);gap:10px;align-items:center">
                <div style="font-weight:750;font-size:.86rem">${day}</div>
                <select class="input availability-mode" data-day="${day}" onchange="updateAvailabilityRow('${day}')" style="padding:9px 10px">
                  <option value="full" ${entry.mode === 'full' ? 'selected' : ''}>Available all day</option>
                  <option value="times" ${entry.mode === 'times' ? 'selected' : ''}>Available between times</option>
                  <option value="unavailable" ${entry.mode === 'unavailable' ? 'selected' : ''}>Unavailable</option>
                </select>
              </div>
              <div class="availability-times" id="availability-times-${day}" style="display:${entry.mode === 'times' ? 'grid' : 'none'};grid-template-columns:1fr 1fr;gap:10px;margin-top:10px;padding-left:64px">
                <div class="input-wrap">
                  <label>From</label>
                  <input class="input availability-start" data-day="${day}" type="time" value="${esc(entry.start || '09:00')}">
                </div>
                <div class="input-wrap">
                  <label>Until</label>
                  <input class="input availability-end" data-day="${day}" type="time" value="${esc(entry.end || '17:00')}">
                </div>
              </div>
            </div>`;
        }).join('')}
      </div>
      <div class="btn-row" style="margin-top:14px">
        <button class="btn btn-primary" id="availability-save-btn" onclick="saveAvailability()">Save availability</button>
      </div>
    </div>`;
}

window.updateAvailabilityRow = function(day) {
  const mode = qs(`.availability-mode[data-day="${day}"]`)?.value || 'full';
  const times = qs(`#availability-times-${day}`);
  if (times) times.style.display = mode === 'times' ? 'grid' : 'none';
};

window.saveAvailability = async function() {
  const btn = qs('#availability-save-btn');
  const message = qs('#availability-save-message');
  const days = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  const availability = {};

  for (const day of days) {
    const mode = qs(`.availability-mode[data-day="${day}"]`)?.value || 'full';
    const start = qs(`.availability-start[data-day="${day}"]`)?.value || '';
    const end = qs(`.availability-end[data-day="${day}"]`)?.value || '';

    if (mode === 'times') {
      if (!start || !end) {
        toast(`Please enter both times for ${day}.`, 'error');
        return;
      }
      if (parseTime(end) <= parseTime(start)) {
        toast(`${day}'s end time must be after its start time.`, 'error');
        return;
      }
      availability[day] = { mode: 'times', start, end };
    } else if (mode === 'unavailable') {
      availability[day] = { mode: 'unavailable', start: '', end: '' };
    } else {
      availability[day] = { mode: 'full', start: '', end: '' };
    }
  }

  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const { error } = await supabase
      .from('staff')
      .update({ availability })
      .eq('id', state.emp.id);
    if (error) throw new Error(error.message);

    state.emp = { ...state.emp, availability };
    const staff = getList('staff').map(person =>
      normaliseId_(person.id) === normaliseId_(state.emp.id)
        ? { ...person, availability }
        : person
    );
    state.allData.rx3_staff = JSON.stringify(staff);

    if (message) {
      message.style.display = 'block';
      message.className = 'helper-note';
      message.style.cssText = 'display:block;margin-bottom:12px;background:rgba(15,110,86,.08);border:1px solid rgba(15,110,86,.18);color:#0F6E56;border-radius:10px;padding:10px 12px;font-size:.8rem';
      message.textContent = 'Availability saved and synced with the manager portal.';
    }
    toast('Availability updated ✓', 'success');
  } catch (error) {
    toast('Could not save availability: ' + error.message, 'error', 5000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Save availability'; }
  }
};

// ── HOURS ──────────────────────────────────────────────────────
function renderHours() {
  const emp    = state.emp;
  const shifts = getList('shifts').filter(s=>isMyEmpId_(s.empId)&&s.published&&!(s.entryType==='leave'||s.entry_type==='leave'));
  const td     = today();
  const ws     = weekStart(0), we=addDays(ws,6);
  const now    = new Date();
  const ms     = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-01`;
  const me     = localISO(new Date(now.getFullYear(),now.getMonth()+1,0));

  const wkH  = shifts.filter(s=>s.date>=ws&&s.date<=we).reduce((t,s)=>t+shiftHrs(s),0);
  const moH  = shifts.filter(s=>s.date>=ms&&s.date<=me).reduce((t,s)=>t+shiftHrs(s),0);
  const futH = shifts.filter(s=>s.date>td).reduce((t,s)=>t+shiftHrs(s),0);
  const rec  = shifts.filter(s=>s.date<=td).sort((a,b)=>(b.date||"").localeCompare(a.date||"")).slice(0,8);

  qs('#view-hours').innerHTML=`
    <button class="btn btn-secondary btn-sm" style="margin-bottom:14px" onclick="window.nav('profile')">‹ Back to Profile</button>
    <div class="page-header stack">
      <h1 class="page-title">Hours</h1>
      <div class="page-subtitle">A summary of your rostered hours.</div>
    </div>
    <div class="kpis">
      <div class="kpi"><div class="kpi-label">This week</div><div class="kpi-value">${wkH.toFixed(1)}h</div></div>
      <div class="kpi"><div class="kpi-label">This month</div><div class="kpi-value">${moH.toFixed(1)}h</div></div>
      <div class="kpi"><div class="kpi-label">Upcoming</div><div class="kpi-value">${futH.toFixed(1)}h</div></div>
      <div class="kpi"><div class="kpi-label">Status</div><div class="kpi-value" style="font-size:1rem;color:#0F6E56">Live ✓</div></div>
    </div>
    <div class="section-label">Availability</div>
    ${availabilityEditorHTML_(emp)}
    <div class="section-label">Recent shifts</div>
    <div class="info-grid">
      ${rec.length?rec.map(s=>`
        <div class="card list-card">
          <div>
            <div class="list-title">${esc(FDS(s.date))} <span style="font-weight:400;color:#58584e">${esc(FDOW(s.date))}</span></div>
            <div class="list-copy">${esc(s.start)} – ${esc(s.end)} · ${s.breakMin||0}m break</div>
          </div>
          <div class="list-meta">${shiftHrs(s).toFixed(1)}h</div>
        </div>`).join(''):'<div class="helper-note">No past shifts on record.</div>'}
    </div>`;
}

// ── TEAM MEETINGS (dedicated page) ──────────────────────────────
function renderTeamMeetingsPage() {
  const notes = myMeetingNotes_()
    .slice().sort((a,b)=>(b.meetingDate||b.meeting_date||'').localeCompare(a.meetingDate||a.meeting_date||''));
  const myAckedNoteIds = new Set(getList('meetingNoteAcks').filter(a=>isMyEmpId_(a.staffId)).map(a=>String(a.noteId)));

  qs('#view-teammeetings').innerHTML = `
    <div class="page-header stack">
      <h1 class="page-title">Team Meetings</h1>
      <div class="page-subtitle">Notes and recordings from team meetings.</div>
    </div>
    <div class="info-grid">
      ${notes.length ? notes.map(m=>{
        const mDate = m.meetingDate || m.meeting_date;
        const dateLabel = mDate ? FDS(mDate) : '';
        const isUnacked = !myAckedNoteIds.has(String(m.id));
        return `<div class="card list-card" style="cursor:pointer;border-left:3px solid ${isUnacked?'#A32D2D':'#534AB7'};padding-left:12px" onclick="openMeetingNotePopup('${m.id}')">
          <div style="flex:1;min-width:0">
            <div class="list-title" style="font-size:.95rem">${esc(m.title)}${isUnacked?' <span style="font-size:.7rem;font-weight:700;color:#A32D2D;vertical-align:middle">● unread</span>':' <span style="font-size:.7rem;font-weight:700;color:#0F6E56;vertical-align:middle">✓ read</span>'}</div>
            <div class="list-copy" style="margin-top:3px;font-size:.8rem">${dateLabel?`📅 ${esc(dateLabel)}`:''}${m.uploadedBy?` · ${esc(m.uploadedBy)}`:''}</div>
            ${m.summary?`<div class="list-copy" style="margin-top:6px;font-size:.82rem;color:#3a3a35;line-height:1.45">${esc(m.summary.length>140?m.summary.slice(0,140)+'…':m.summary)}</div>`:''}
          </div>
          <div style="font-size:1.2rem;color:#534AB7;flex-shrink:0">›</div>
        </div>`;
      }).join('') : `<div class="card" style="text-align:center;padding:34px 20px;color:#707067">
        <div style="font-size:28px;margin-bottom:8px">📋</div>
        <p>No meeting notes have been posted yet.</p>
      </div>`}
    </div>`;
}

// ── ANNOUNCEMENTS (dedicated page) ──────────────────────────────
window.setAnnFilter = function(filter){
  state.annFilter = filter;
  renderAnnouncementsPage();
};

const ANNOUNCEMENT_REACTION_EMOJIS = ['👍','❤️','🎉','😂','👀'];

function myAnnouncementAck_(annId) {
  return getList('announcementAcks').find(a =>
    String(a.announcementId) === String(annId) && isMyEmpId_(a.staffId)
  );
}

window.reactToAnnouncement = async function(annId, emoji) {
  const emp = state.emp;
  if (!emp) return;
  const existing = myAnnouncementAck_(annId);
  const now = new Date().toISOString();
  // Tapping a reaction also counts as acknowledging — an ack date, once set,
  // is never overwritten by a later reaction change.
  const ackedAt = existing?.ackedAt || now;
  try {
    const { error } = await supabase.from('announcement_acks').upsert({
      announcement_id: annId,
      staff_id: emp.id,
      staff_name: `${emp.first || ''} ${emp.last || ''}`.trim(),
      acked_at: ackedAt,
      emoji: emoji || existing?.emoji || null,
      reacted_at: emoji ? now : (existing?.reactedAt || null)
    }, { onConflict: 'announcement_id,staff_id' });
    if (error) throw error;

    const acks = getList('announcementAcks').filter(a =>
      !(String(a.announcementId) === String(annId) && isMyEmpId_(a.staffId))
    );
    acks.push({
      announcementId: annId, staffId: emp.id,
      staffName: `${emp.first || ''} ${emp.last || ''}`.trim(),
      ackedAt, emoji: emoji || existing?.emoji || null,
      reactedAt: emoji ? now : (existing?.reactedAt || null)
    });
    state.allData['rx3_announcementAcks'] = JSON.stringify(acks);

    // Refresh whichever surface triggered this, without closing an open popup.
    const popupBody = qs('#ann-popup [data-ack-react]');
    if (popupBody) popupBody.outerHTML = `<div data-ack-react>${annPopupAckReactHTML_(annId)}</div>`;
    renderAnnouncementsPage();
    renderHome();
  } catch(e) {
    alert('Could not save your response: ' + (e.message || e));
  }
};

window.acknowledgeAnnouncement = function(annId) {
  reactToAnnouncement(annId, null);
};

function renderAnnouncementsPage() {
  const td = today();
  const filter = state.annFilter || 'active';
  const allAnns = myAnnouncements_();
  const anns = allAnns
    .filter(a => {
      const isPast = a.date && a.date < td;
      return filter === 'past' ? isPast : !isPast;
    })
    .slice()
    .sort((a,b)=> filter === 'past' ? (b.date||"").localeCompare(a.date||"") : (a.date||"").localeCompare(b.date||""));

  const tabBtn = (key, label) => `<button onclick="setAnnFilter('${key}')" style="flex:1;padding:8px 0;border-radius:10px;border:none;font-size:.82rem;font-weight:600;cursor:pointer;background:${filter===key?'#534AB7':'transparent'};color:${filter===key?'#fff':'#58584e'}">${label}</button>`;

  qs('#view-announcements').innerHTML = `
    <div class="page-header stack">
      <h1 class="page-title">Announcements</h1>
      <div class="page-subtitle">Nothing here disappears once its event date passes — switch to Past to find it.</div>
    </div>
    <div style="display:flex;gap:4px;background:#efeee9;border-radius:12px;padding:4px;margin-bottom:14px">
      ${tabBtn('active','Active')}
      ${tabBtn('past','Past')}
    </div>
    <div class="info-grid">
      ${anns.length ? anns.map(a=>{
        const annDate = a.date && String(a.date).match(/^\d{4}-\d{2}-\d{2}$/) ? a.date : null;
        const dateObj = annDate ? new Date(annDate+'T00:00:00') : null;
        const dateLabel = dateObj ? dateObj.toLocaleDateString('en-AU',{weekday:'short',day:'numeric',month:'short',year:'numeric'}) : (a.date||'');
        const isToday = annDate===td;
        const isTomorrow = annDate===addDays(td,1);
        const isPast = annDate && annDate < td;
        const relLabel = isToday?' · Today':isTomorrow?' · Tomorrow':isPast?' · Past':'';
        const myAck = myAnnouncementAck_(a.id);
        return `<div class="card" style="border-left:3px solid ${isPast?'#c9c8c2':'#534AB7'};padding-left:14px">
          <div class="list-title" style="font-size:.98rem">${esc(a.title)}</div>
          <div class="list-copy" style="margin-top:3px;font-size:.8rem">${annDate?`📅 ${esc(dateLabel)}${esc(relLabel)}`:''}${a.time?` · 🕐 ${esc(a.time)}`:''}${a.location?` · 📍 ${esc(a.location)}`:''}</div>
          ${a.desc?`<div style="margin-top:8px;font-size:.88rem;color:#3a3a35;line-height:1.55;white-space:pre-wrap">${esc(a.desc)}</div>`:''}
          <div style="margin-top:10px;padding-top:10px;border-top:1px solid #efeee9;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            ${myAck?.ackedAt
              ? `<span style="font-size:.78rem;font-weight:600;color:#0F6E56;background:#EAF7F1;border-radius:20px;padding:4px 10px">✓ Acknowledged</span>`
              : `<button class="btn btn-sm" style="background:#534AB7;color:#fff;border-color:#534AB7" onclick="acknowledgeAnnouncement('${a.id}')">✓ Acknowledge</button>`}
            <div style="display:flex;gap:2px">
              ${ANNOUNCEMENT_REACTION_EMOJIS.map(e=>`<button onclick="reactToAnnouncement('${a.id}','${e}')" style="border:none;background:${myAck?.emoji===e?'#efeee9':'transparent'};border-radius:8px;font-size:1.1rem;padding:3px 5px;cursor:pointer;line-height:1">${e}</button>`).join('')}
            </div>
          </div>
        </div>`;
      }).join('') : `<div class="card" style="text-align:center;padding:34px 20px;color:#707067">
        <div style="font-size:28px;margin-bottom:8px">📣</div>
        <p>No ${filter==='past'?'past':'active'} announcements.</p>
      </div>`}
    </div>`;
}

// ── UNIFORM ORDERS ───────────────────────────────────────────────
// Manufacturer size guides (chest/waist/hips, cm) — shown to staff via the
// "Size guide" link on each catalog card so they can check sizing before
// ordering instead of guessing.
const SIZE_CHARTS = {
  // Scrub Top and Scrub Pants are cut differently for Men's vs Women's fit,
  // so each fit gets its own chart — never shown blended, so staff always
  // check the guide that actually matches the fit they've selected.
  scrubsWomen: {
    label: "Scrub Top & Scrub Pants — Women's",
    head: ['Size','Chest','Waist','Hips'],
    rows: [
      ['2XS','79 – 82','70 – 72','88 – 90'],
      ['XS','85 – 87','74 – 76','93 – 95'],
      ['S','90 – 92','78 – 80','98 – 100'],
      ['M','95 – 97','82 – 84','103 – 105'],
      ['L','100 – 102','86 – 88','108 – 110'],
      ['XL','104 – 109','90 – 92','113 – 115'],
      ['2X','112 – 117','94 – 96','118 – 120'],
      ['3X','121 – 124','98 – 100','123 – 125'],
      ['4X','126 – 130','102 – 104','128 – 130'],
      ['5X','131 – 135','106 – 108','133 – 135']
    ]
  },
  scrubsMen: {
    label: "Scrub Top & Scrub Pants — Men's",
    head: ['Size','Chest','Waist','Hips'],
    rows: [
      ['S','96 – 98','76 – 81','96 – 98'],
      ['M','101 – 103','80 – 86','101 – 103'],
      ['L','106 – 108','84 – 90','106 – 108'],
      ['XL','114 – 117','88 – 94','111 – 113'],
      ['2X','119 – 122','92 – 98','116 – 118'],
      ['3X','126 – 130','96 – 102','121 – 123'],
      ['4X','132 – 137','100 – 106','126 – 128'],
      ['5X','139 – 143','104 – 110','131 – 133']
    ]
  },
  labCoat: {
    label: "Lab Coat",
    head: ['Size','Chest','Waist','Hips'],
    rows: [
      ['S','96 – 98','76 – 81','96 – 98'],
      ['M','101 – 103','80 – 86','101 – 103'],
      ['L','106 – 108','84 – 90','106 – 108'],
      ['XL','114 – 117','88 – 94','111 – 113'],
      ['2X','119 – 122','92 – 98','116 – 118'],
      ['3X','126 – 130','96 – 102','121 – 123'],
      ['4X','132 – 137','100 – 106','126 – 128'],
      ['5X','139 – 143','104 – 110','131 – 133']
    ]
  },
  fleece: {
    label: "Winter Fleece Crewneck Jumper (FL01)",
    head: ['Size','Half Chest','Body Length'],
    rows: [
      ['S','60','72'],
      ['M','62.5','74'],
      ['L','65','76'],
      ['XL','67.5','78'],
      ['2XL','70','80'],
      ['3XL','72.5','82'],
      ['4XL','75','84'],
      ['5XL','77.5','86']
    ]
  },
  jumperSpec: {
    label: "Summer Cotton Crewneck Jumper",
    head: ['Size','Width (A)','Length (B)','Sleeve, centre back (D2)'],
    rows: [
      ['S','51','71','86'],
      ['M','56','74','89'],
      ['L','61','76','91'],
      ['XL','66','79','94'],
      ['2XL','71','81','97'],
      ['3XL','76','84','99'],
      ['4XL','81','86','102']
    ]
  }
};

const UNIFORM_CATALOG = [
  { key:'scrubTop', name:'Scrub Top', price:70,
    fitSizes:{ "Women's":['XXS','XS','S','M','L','XL','XXL','3XL','4XL','5XL'], "Men's":['S','M','L','XL','XXL','3XL','4XL','5XL'] },
    sizeChartByFit:{ "Women's":'scrubsWomen', "Men's":'scrubsMen' } },
  { key:'scrubPants', name:'Scrub Pants', price:80, styles:['Straight Leg','Jogger'],
    lengths:['Petite','Regular','Tall'],
    fitSizes:{ "Women's":['XXS','XS','S','M','L','XL','XXL','3XL','4XL','5XL'], "Men's":['S','M','L','XL','XXL','3XL','4XL','5XL'] },
    sizeChartByFit:{ "Women's":'scrubsWomen', "Men's":'scrubsMen' } },
  { key:'winterFleece', name:'Winter Fleece Crewneck Jumper', price:70, sizeChart:'fleece', unisex:true, sizes:['S','M','L','XL','XXL','3XL','4XL','5XL'], productUrl:'https://houseofuniforms.com.au/products/the-eagle-fleece-jumper-adults?variant=45974733324589' },
  { key:'summerJumper', name:'Summer Cotton Crewneck Jumper', price:70, sizeChart:'jumperSpec', unisex:true, sizes:['S','M','L','XL','XXL','3XL','4XL'] },
  { key:'labCoat', name:'Lab Coat', price:70, types:['Pharmacist Coat','Lab Technician Coat'], sizeChart:'labCoat', sizes:['XS','S','M','L','XL','XXL','3XL'] }
];

function initUniformOrderState(){
  if(!state.uniformOrder) state.uniformOrder = {};
  if(!state.uniformConfirm) state.uniformConfirm = {};
}

function uniformItemTotal(sel){
  return (Number(sel.qty)||0) * (sel.price||0);
}

function uniformOrderTotal(){
  return Object.values(state.uniformOrder||{}).filter(Boolean).reduce((t,sel)=>t+uniformItemTotal(sel),0);
}

window.toggleUniformItem = function(key, on){
  initUniformOrderState();
  const item = UNIFORM_CATALOG.find(i=>i.key===key);
  if(on){
    const firstFit = item.fitSizes ? Object.keys(item.fitSizes)[0] : undefined;
    state.uniformOrder[key] = {
      price: item.price,
      qty: 1,
      fit: firstFit,
      style: item.styles ? item.styles[0] : undefined,
      type: item.types ? item.types[0] : undefined,
      length: item.lengths ? item.lengths[1] : undefined,
      size: item.sizes ? item.sizes[0] : (item.fitSizes ? item.fitSizes[firstFit][0] : undefined)
    };
  } else {
    delete state.uniformOrder[key];
  }
  renderUniformPage();
};

window.updateUniformField = function(key, field, value){
  if(!state.uniformOrder[key]) return;
  state.uniformOrder[key][field] = field==='qty' ? Math.max(1, parseInt(value)||1) : value;
  if(field==='fit'){
    const item = UNIFORM_CATALOG.find(i=>i.key===key);
    if(item.fitSizes) state.uniformOrder[key].size = item.fitSizes[value][0];
  }
  renderUniformPage();
};

window.setUniformConfirm = function(key, val){
  initUniformOrderState();
  state.uniformConfirm[key] = val;
  renderUniformPage();
};

function renderUniformCatalogCard(item){
  const sel = state.uniformOrder?.[item.key];
  const checked = !!sel;
  let fieldsHtml = '';
  if(checked){
    const sizeOptions = item.fitSizes ? item.fitSizes[sel.fit] : item.sizes;
    // Men's and Women's Scrub Tops/Pants are cut to different measurements,
    // so the size guide must follow whichever fit is currently selected —
    // never a single blended chart — while unisex items (jumpers) and the
    // Lab Coat use one fixed chart regardless of any other selection.
    const chartKey = item.sizeChartByFit ? item.sizeChartByFit[sel.fit] : item.sizeChart;
    const guideLabel = item.sizeChartByFit ? `📏 Size guide (${sel.fit})` : '📏 Size guide';
    fieldsHtml = `
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;align-items:center">
        ${item.fitSizes ? `<select onchange="updateUniformField('${item.key}','fit',this.value)" class="input" style="flex:1;min-width:100px">
          ${Object.keys(item.fitSizes).map(f=>`<option value="${esc(f)}" ${sel.fit===f?'selected':''}>${esc(f)}</option>`).join('')}
        </select>` : ''}
        ${item.styles ? `<select onchange="updateUniformField('${item.key}','style',this.value)" class="input" style="flex:1;min-width:110px">
          ${item.styles.map(s=>`<option value="${esc(s)}" ${sel.style===s?'selected':''}>${esc(s)}</option>`).join('')}
        </select>` : ''}
        ${item.types ? `<select onchange="updateUniformField('${item.key}','type',this.value)" class="input" style="flex:1;min-width:150px">
          ${item.types.map(t=>`<option value="${esc(t)}" ${sel.type===t?'selected':''}>${esc(t)}</option>`).join('')}
        </select>` : ''}
        ${item.lengths ? `<select onchange="updateUniformField('${item.key}','length',this.value)" class="input" style="flex:1;min-width:110px">
          ${item.lengths.map(l=>`<option value="${esc(l)}" ${sel.length===l?'selected':''}>${esc(l)} leg</option>`).join('')}
        </select>` : ''}
        <select onchange="updateUniformField('${item.key}','size',this.value)" class="input" style="flex:1;min-width:80px">
          ${sizeOptions.map(s=>`<option value="${esc(s)}" ${sel.size===s?'selected':''}>${esc(s)}</option>`).join('')}
        </select>
        <input type="number" min="1" value="${sel.qty}" oninput="updateUniformField('${item.key}','qty',this.value)" class="input" style="width:64px;flex:0 0 64px">
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:8px">
        <div style="font-size:.85rem;color:#534AB7;font-weight:700">$${uniformItemTotal(sel).toFixed(2)}</div>
        ${chartKey ? `<button type="button" class="uf-size-guide-link" onclick="event.preventDefault();openSizeGuide('${chartKey}')">${esc(guideLabel)}</button>` : ''}
      </div>
    `;
  }
  return `
    <div class="card" style="margin-bottom:10px;${checked?'border-color:#534AB7':''}">
      <div style="display:flex;align-items:center;gap:10px">
        <label style="display:flex;align-items:center;gap:10px;cursor:pointer;flex:1;min-width:0">
          <input type="checkbox" ${checked?'checked':''} onchange="toggleUniformItem('${item.key}',this.checked)" style="width:20px;height:20px;flex-shrink:0;accent-color:#534AB7">
          <div style="flex:1;min-width:0">
            <div class="list-title" style="font-size:.95rem">${esc(item.name)}</div>
            <div class="list-copy" style="font-size:.8rem">$${item.price} each${item.unisex?' · Unisex fit':''}</div>
          </div>
        </label>
        ${item.productUrl ? `<a href="${esc(item.productUrl)}" target="_blank" rel="noopener" style="font-size:.78rem;font-weight:600;color:#534AB7;white-space:nowrap;flex-shrink:0">View product ↗</a>` : ''}
      </div>
      ${fieldsHtml}
    </div>
  `;
}

function renderUniformPage(){
  initUniformOrderState();
  const hasItems = Object.keys(state.uniformOrder).length > 0;
  const total = uniformOrderTotal();
  const confirmed = state.uniformConfirm;
  const canSubmit = hasItems && confirmed.a && confirmed.b;

  const el = qs('#view-uniform');
  if(!el) return;

  el.innerHTML = `
    <style>
      .uf-size-guide-link{background:none;border:none;padding:2px 0;margin:0;font-size:.76rem;font-weight:700;color:#534AB7;cursor:pointer;flex-shrink:0;white-space:nowrap}
      .uf-size-guide-link:hover{text-decoration:underline}
      .uf-guide-overlay{position:fixed;inset:0;background:rgba(15,15,14,.42);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);z-index:9998;display:flex;align-items:center;justify-content:center;padding:18px;animation:leaveFadeIn .16s ease}
      .uf-guide-modal{width:100%;max-width:480px;max-height:min(620px,88dvh);overflow:auto;background:#fff;border-radius:20px;box-shadow:0 22px 60px rgba(0,0,0,.24);padding:20px;animation:leaveModalIn .2s cubic-bezier(.22,.8,.3,1)}
      .uf-guide-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding-bottom:14px;border-bottom:1px solid rgba(24,24,22,.09);margin-bottom:14px}
      .uf-guide-title{font-size:1.05rem;font-weight:800;color:#181816}
      .uf-guide-sub{font-size:.76rem;color:#77776e;margin-top:2px}
      .uf-guide-close{width:32px;height:32px;border-radius:50%;border:1px solid rgba(24,24,22,.12);background:#f6f6f1;font-size:20px;line-height:1;cursor:pointer;color:#58584e;display:flex;align-items:center;justify-content:center;flex-shrink:0}
      .uf-guide-close:hover{background:#ecebe5}
      .uf-guide-table{width:100%;border-collapse:collapse;font-size:.82rem}
      .uf-guide-table th{background:#534AB7;color:#fff;padding:9px 8px;text-align:center;font-weight:700}
      .uf-guide-table td{padding:8px;text-align:center;border-bottom:1px solid rgba(24,24,22,.07)}
      .uf-guide-table td:first-child,.uf-guide-table th:first-child{font-weight:700;background:#f6f6f1;color:#181816}
      .uf-guide-table th:first-child{background:#4a428f}
      .uf-guide-note{margin-top:12px;font-size:.74rem;color:#98988f;font-style:italic;text-align:center}
      @keyframes leaveFadeIn{from{opacity:0}to{opacity:1}}
      @keyframes leaveModalIn{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
    </style>
    <div class="page-header stack">
      <button class="btn btn-secondary btn-sm" onclick="window.nav('home')" style="margin-bottom:8px">← Back</button>
      <h1 class="page-title">Order uniform</h1>
      <div class="page-subtitle">Select everything you need, then submit one order. You'll be emailed a payment link once it's placed.</div>
    </div>
    ${UNIFORM_CATALOG.map(renderUniformCatalogCard).join('')}
    ${hasItems ? `
      <div class="card" style="margin-top:16px;background:#f4f2ff;border:1px solid rgba(83,74,183,.25)">
        <div style="font-weight:700;color:#534AB7;margin-bottom:10px;font-size:1.05rem">Order total: $${total.toFixed(2)}</div>
        <label style="display:flex;align-items:flex-start;gap:8px;font-size:.82rem;margin-bottom:10px;cursor:pointer;line-height:1.4">
          <input type="checkbox" ${confirmed.a?'checked':''} onchange="setUniformConfirm('a',this.checked)" style="margin-top:2px;width:18px;height:18px;flex-shrink:0;accent-color:#534AB7">
          <span>I have checked my selected items and sizing and understand that payment must be made before my uniform order is placed.</span>
        </label>
        <label style="display:flex;align-items:flex-start;gap:8px;font-size:.82rem;margin-bottom:16px;cursor:pointer;line-height:1.4">
          <input type="checkbox" ${confirmed.b?'checked':''} onchange="setUniformConfirm('b',this.checked)" style="margin-top:2px;width:18px;height:18px;flex-shrink:0;accent-color:#534AB7">
          <span>I understand that uniform orders are placed specifically based on the selections submitted above and changes may not be possible once the order has been placed.</span>
        </label>
        <button class="btn btn-primary" id="uf-submit-btn" style="width:100%" ${canSubmit?'':'disabled'} onclick="submitUniformOrder()">Submit order — $${total.toFixed(2)}</button>
      </div>
    ` : `<div class="card" style="text-align:center;padding:28px 20px;color:#707067">
      <div style="font-size:28px;margin-bottom:8px">🧺</div>
      <p>Select at least one item above to continue.</p>
    </div>`}
  `;
}

window.openSizeGuide = function(chartKey){
  const chart = SIZE_CHARTS[chartKey];
  if(!chart) return;
  const existing = document.getElementById('uf-guide-overlay');
  if(existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'uf-guide-overlay';
  overlay.className = 'uf-guide-overlay';
  overlay.setAttribute('role','dialog');
  overlay.addEventListener('click', e => { if(e.target === overlay) closeSizeGuide(); });
  overlay.innerHTML = `
    <div class="uf-guide-modal">
      <div class="uf-guide-head">
        <div>
          <div class="uf-guide-title">Size guide — ${esc(chart.label)}</div>
          <div class="uf-guide-sub">Measurements in centimetres (cm)</div>
        </div>
        <button class="uf-guide-close" onclick="closeSizeGuide()" aria-label="Close">×</button>
      </div>
      <table class="uf-guide-table">
        <thead><tr>${chart.head.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${chart.rows.map(r=>`<tr>${r.map(c=>`<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>
      <div class="uf-guide-note">This size chart serves as a guide only.</div>
    </div>`;
  document.body.appendChild(overlay);
};

window.closeSizeGuide = function(){
  document.getElementById('uf-guide-overlay')?.remove();
};

if (!window.__uniformSizeGuideEscapeBound) {
  window.__uniformSizeGuideEscapeBound = true;
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && document.getElementById('uf-guide-overlay')) {
      closeSizeGuide();
    }
  });
}

window.submitUniformOrder = async function submitUniformOrder(){
  initUniformOrderState();
  const entries = Object.entries(state.uniformOrder);
  if(!entries.length || !state.uniformConfirm.a || !state.uniformConfirm.b) return;

  const items = entries.map(([key, sel])=>{
    const item = UNIFORM_CATALOG.find(i=>i.key===key);
    const parts = [];
    if(sel.type) parts.push(sel.type); else parts.push(item.name);
    if(sel.fit) parts.push(sel.fit);
    if(sel.style) parts.push(sel.style);
    if(sel.length) parts.push(sel.length + ' Length');
    if(sel.size) parts.push('Size ' + sel.size);
    return {
      key, name: item.name, fit: sel.fit||null, style: sel.style||null,
      type: sel.type||null, length: sel.length||null, size: sel.size||null, qty: sel.qty,
      unitPrice: item.price, lineTotal: uniformItemTotal(sel),
      notes: parts.join(' · '),
      // Tracks supplier fulfilment separately from invoicing/payment status —
      // set on the Manager Portal's Order Tracker as stock actually gets
      // ordered/arrives. pending -> ordered -> complete.
      fulfillmentStatus: 'pending'
    };
  });
  const total = items.reduce((t,i)=>t+i.lineTotal,0);
  const orderId = 'uf' + Date.now() + Math.random().toString(36).slice(2,7);
  const empName = `${state.emp.first||''} ${state.emp.last||''}`.trim();

  const btn = qs('#uf-submit-btn');
  if(btn){ btn.disabled = true; btn.textContent = 'Submitting…'; }

  try {
    const { error: insertErr } = await supabase.from('uniform_orders').insert({
      id: orderId,
      emp_id: state.emp.id,
      emp_name: empName,
      emp_email: state.emp.email || '',
      items,
      total,
      status: 'submitted',
      created_at: new Date().toISOString()
    });
    if (insertErr) throw insertErr;

    // Invoice Ninja invoice + payment link — best-effort. The order itself is
    // already saved above even if this fails, so nothing is lost; the
    // Manager Portal's Uniform Orders page shows a "Retry invoice" action
    // for anything that lands in invoice_failed status.
    let invoiceResult;
    try {
      const res = await fetch('/api/invoiceninja', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientName: empName,
          clientEmail: state.emp.email || '',
          items: items.map(i => ({ name: i.name, notes: i.notes, unitPrice: i.unitPrice, qty: i.qty })),
          orderId
        })
      });
      invoiceResult = await res.json();
    } catch(err) {
      invoiceResult = { ok: false, error: err.message };
    }

    await supabase.from('uniform_orders').update({
      status: invoiceResult?.ok ? 'invoiced' : 'invoice_failed',
      invoice_ninja_invoice_id: invoiceResult?.invoiceId || null,
      invoice_url: invoiceResult?.invoiceUrl || null,
      error_message: invoiceResult?.ok ? null : (invoiceResult?.error || 'Unknown error')
    }).eq('id', orderId);

    // The payment link goes out via SMS, not email — Invoice Ninja is told to
    // mark_sent rather than email (see api/invoiceninja.js), so this text is
    // the only thing that actually delivers the link to the staff member.
    // The client's email still lands on their Invoice Ninja profile from the
    // find-or-create-client step regardless of this SMS succeeding.
    let smsSent = false;
    if (invoiceResult?.ok && invoiceResult?.invoiceUrl) {
      try {
        await smsPost_(state.emp.phone, `Hi ${state.emp.first || ''}, here's the payment link for your Dukasa uniform order ($${total.toFixed(2)}): ${invoiceResult.invoiceUrl}`);
        smsSent = true;
      } catch(err) {
        console.warn('Uniform order payment SMS failed:', err.message);
      }
    }

    gasPost({
      action: 'sendEmail',
      fn: 'sendUniformOrderNotification',
      payload: {
        empId: state.emp.id,
        empName, empFirst: state.emp.first || '', empLast: state.emp.last || '',
        empEmail: state.emp.email || '',
        items: items.map(i => `${i.notes} x${i.qty}`).join('; '),
        total: total.toFixed(2),
        invoiced: !!invoiceResult?.ok
      }
    }).catch(err => console.warn('Uniform order email failed:', err));

    state.uniformOrder = {};
    state.uniformConfirm = {};
    toast(
      smsSent
        ? "Order submitted! We've texted you the payment link."
        : invoiceResult?.ok
          ? 'Order submitted! Invoice created — check with your manager for the payment link.'
          : "Order submitted! We're following up on payment separately.",
      'success', 5000
    );
    window.nav('home');
    renderHome();
    renderUniformPage();

  } catch(err) {
    console.error('Uniform order submit failed:', err);
    toast('Could not submit your order: ' + err.message, 'error');
    if(btn){ btn.disabled = false; btn.textContent = `Submit order — $${total.toFixed(2)}`; }
  }
};

// ── TEAM CALENDAR (read-only) ───────────────────────────────────
window.shiftPortalCalMonth = function(delta){
  state.calMonthCursor.setMonth(state.calMonthCursor.getMonth() + delta);
  renderCalendarView();
};
window.goToPortalCalToday = function(){
  state.calMonthCursor = new Date(); state.calMonthCursor.setDate(1);
  state.calSelectedDate = today();
  renderCalendarView();
};
window.selectPortalCalDay = function(ds){
  state.calSelectedDate = ds;
  renderCalendarView();
};

function renderCalendarView(){
  const el = qs('#view-calendar');
  if(!el) return;
  if(!state.calMonthCursor){ state.calMonthCursor = new Date(); state.calMonthCursor.setDate(1); }
  if(!state.calSelectedDate) state.calSelectedDate = today();

  const events = myCalendarEvents_();
  const year = state.calMonthCursor.getFullYear(), month = state.calMonthCursor.getMonth();
  const firstOfMonth = new Date(year, month, 1);
  const startOffset = (firstOfMonth.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const td = today();

  const eventsForDate = ds => events.filter(e => ds >= e.date && ds <= (e.endDate || e.date));

  const dow = ['M','T','W','T','F','S','S'];
  let grid = dow.map(d => `<div style="text-align:center;font-size:10px;font-weight:700;color:#98988f;padding:4px 0">${d}</div>`).join('');
  for(let i=0;i<startOffset;i++) grid += `<div></div>`;
  for(let d=1; d<=daysInMonth; d++){
    const ds = `${year}-${String(month+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const dayEvents = eventsForDate(ds);
    const isToday = ds===td, isSelected = ds===state.calSelectedDate;
    grid += `<div onclick="selectPortalCalDay('${ds}')" style="aspect-ratio:1;border-radius:8px;padding:4px;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;background:${isSelected?'#534AB7':isToday?'#EEEDFE':'transparent'};border:1px solid ${isSelected?'#534AB7':'#e8e7e1'}">
      <span style="font-size:11px;font-weight:${isToday?'700':'500'};color:${isSelected?'#fff':isToday?'#534AB7':'#181816'}">${d}</span>
      ${dayEvents.length?`<div style="display:flex;gap:2px;margin-top:2px">${dayEvents.slice(0,3).map(()=>`<span style="width:5px;height:5px;border-radius:50%;background:${isSelected?'#fff':'#534AB7'}"></span>`).join('')}</div>`:''}
    </div>`;
  }

  const dayEvents = eventsForDate(state.calSelectedDate);
  const dateLabel = new Date(state.calSelectedDate+'T00:00:00').toLocaleDateString('en-AU',{weekday:'long',day:'numeric',month:'long',year:'numeric'});

  el.innerHTML = `
    <div class="page-header stack">
      <h1 class="page-title">Team Calendar</h1>
      <div class="page-subtitle">Events the team's been told about.</div>
    </div>
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:14px">
      <button class="btn btn-secondary btn-sm" onclick="shiftPortalCalMonth(-1)">‹</button>
      <div style="font-weight:700;font-size:.95rem;min-width:130px;text-align:center">${state.calMonthCursor.toLocaleDateString('en-AU',{month:'long',year:'numeric'})}</div>
      <button class="btn btn-secondary btn-sm" onclick="shiftPortalCalMonth(1)">›</button>
      <button class="btn btn-secondary btn-sm" onclick="goToPortalCalToday()" style="margin-left:auto">Today</button>
    </div>
    <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;margin-bottom:18px">${grid}</div>
    <div style="font-size:.85rem;font-weight:700;color:#181816;margin-bottom:10px">${esc(dateLabel)}</div>
    <div class="info-grid">
      ${dayEvents.length ? dayEvents.map(e => `
        <div class="card" style="border-left:3px solid #534AB7;padding-left:14px">
          <div class="list-title" style="font-size:.95rem">${esc(e.title)}</div>
          <div class="list-copy" style="margin-top:3px;font-size:.8rem">${e.endDate&&e.endDate!==e.date?`📅 ${esc(FDS(e.date))} – ${esc(FDS(e.endDate))}`:''}${e.time?` · 🕐 ${esc(e.time)}`:''}${e.location?` · 📍 ${esc(e.location)}`:''}</div>
          ${e.description?`<div style="margin-top:8px;font-size:.86rem;color:#3a3a35;line-height:1.5;white-space:pre-wrap">${esc(e.description)}</div>`:''}
        </div>`).join('') : `<div class="helper-note">No events on this day.</div>`}
    </div>`;
}

// ── PROFILE ────────────────────────────────────────────────────
function renderProfile() {
  const emp = state.emp;
  qs('#view-profile').innerHTML = `
    <div class="page-header stack">
      <h1 class="page-title">Profile</h1>
      <div class="page-subtitle">Review and update your personal details.</div>
    </div>

    <div class="card" style="margin-bottom:18px">
      <div class="list-title" style="font-size:1.18rem">${esc(emp.first)} ${esc(emp.last)}</div>
      <div class="list-copy">${esc(emp.role)}</div>
    </div>

    <div class="card list-card" style="cursor:pointer;margin-bottom:18px" onclick="window.nav('hours')">
      <div style="flex:1">
        <div class="list-title" style="font-size:.95rem">🕘 My Hours</div>
        <div class="list-copy" style="margin-top:2px">Weekly, monthly and upcoming hours summary</div>
      </div>
      <div style="font-size:1.2rem;color:#534AB7;flex-shrink:0">›</div>
    </div>

    <div class="section-label">Personal details</div>
    <div class="card" style="margin-bottom:18px">
      <div id="profile-save-message" style="display:none;margin-bottom:12px"></div>
      <div class="form-grid">
        <div class="input-wrap full-span">
          <label>Email address</label>
          <input class="input" id="profile-email" type="email" autocomplete="email" value="${esc(emp.email || '')}" placeholder="name@example.com">
        </div>
        <div class="input-wrap">
          <label>Phone number</label>
          <input class="input" id="profile-phone" type="tel" autocomplete="tel" value="${esc(emp.phone || '')}" placeholder="04xx xxx xxx">
        </div>
        <div class="input-wrap">
          <label>Date of birth</label>
          <input class="input" id="profile-dob" type="date" value="${esc(cleanDate_(emp.dob || ''))}">
        </div>
        <div class="btn-row full-span">
          <button class="btn btn-primary" id="profile-save-btn" onclick="savePersonalDetails()">Save personal details</button>
        </div>
      </div>
      <div style="font-size:.75rem;color:#707067;line-height:1.45;margin-top:10px">
        These details sync directly with your staff record in the manager portal.
      </div>
    </div>

    <div class="section-label" style="margin-top:24px">Security</div>
    <div class="card" style="margin-bottom:8px">
      <div style="font-weight:600;font-size:.95rem;margin-bottom:4px">Time Clock PIN</div>
      <div style="font-size:.85rem;color:#58584e;margin-bottom:14px">Your 4-digit PIN is used to clock in and out on the Dukasa Time Clock. Change it here at any time.</div>
      <div id="pin-change-err" style="display:none;background:rgba(163,45,45,.08);border:1px solid rgba(163,45,45,.2);border-radius:10px;padding:10px 14px;font-size:13px;color:#A32D2D;margin-bottom:12px"></div>
      <div id="pin-change-ok" style="display:none;background:rgba(15,110,86,.08);border:1px solid rgba(15,110,86,.2);border-radius:10px;padding:10px 14px;font-size:13px;color:#0F6E56;margin-bottom:12px"></div>
      <div class="form-grid">
        <div class="input-wrap">
          <label>New PIN</label>
          <input class="input" id="pc-pin1" type="password" inputmode="numeric" maxlength="4" placeholder="••••" style="letter-spacing:4px;font-size:1.2rem">
        </div>
        <div class="input-wrap">
          <label>Confirm PIN</label>
          <input class="input" id="pc-pin2" type="password" inputmode="numeric" maxlength="4" placeholder="••••" style="letter-spacing:4px;font-size:1.2rem">
        </div>
        <div class="btn-row full-span">
          <button class="btn btn-primary" id="pc-btn" onclick="changePin()">Update PIN</button>
        </div>
      </div>
    </div>

    <div style="margin-top:20px;text-align:center">
      <button class="btn btn-secondary" onclick="signOut()">Sign out</button>
    </div>`;
}

window.savePersonalDetails = async function() {
  const email = (qs('#profile-email')?.value || '').trim().toLowerCase();
  const phone = (qs('#profile-phone')?.value || '').trim();
  const dob = (qs('#profile-dob')?.value || '').trim();
  const btn = qs('#profile-save-btn');
  const message = qs('#profile-save-message');

  if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
    toast('Please enter a valid email address.', 'error');
    return;
  }

  if (dob && dob > today()) {
    toast('Date of birth cannot be in the future.', 'error');
    return;
  }

  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const { data, error } = await supabase
      .from('staff')
      .update({ email, phone, dob: dob || null })
      .eq('id', state.emp.id)
      .select('*')
      .single();
    if (error) throw new Error(error.message);

    state.emp = { ...state.emp, ...(data || {}), email, phone, dob };
    const staff = getList('staff').map(person =>
      normaliseId_(person.id) === normaliseId_(state.emp.id)
        ? { ...person, ...(data || {}), email, phone, dob }
        : person
    );
    state.allData.rx3_staff = JSON.stringify(staff);
    localStorage.setItem('dukasa_sx', JSON.stringify({ id: state.emp.id, email, ts: Date.now() }));

    if (message) {
      message.style.display = 'block';
      message.style.cssText = 'display:block;margin-bottom:12px;background:rgba(15,110,86,.08);border:1px solid rgba(15,110,86,.18);color:#0F6E56;border-radius:10px;padding:10px 12px;font-size:.8rem';
      message.textContent = 'Personal details saved and synced with the manager portal.';
    }
    toast('Personal details updated ✓', 'success');
  } catch (error) {
    toast('Could not save personal details: ' + error.message, 'error', 5000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Save personal details'; }
  }
};

window.changePin = async function() {
  const pin1 = (qs('#pc-pin1')?.value||'').trim();
  const pin2 = (qs('#pc-pin2')?.value||'').trim();
  const errEl = qs('#pin-change-err');
  const okEl  = qs('#pin-change-ok');
  const btn   = qs('#pc-btn');

  if(errEl) errEl.style.display='none';
  if(okEl)  okEl.style.display='none';

  function pinErr(msg){if(errEl){errEl.style.display='block';errEl.textContent=msg;}}
  function pinOk(msg) {if(okEl) {okEl.style.display='block'; okEl.textContent=msg;}}

  if(!pin1||pin1.length<4) return pinErr('PIN must be 4 digits.');
  if(!/^\d+$/.test(pin1))  return pinErr('PIN must be digits only.');
  if(pin1!==pin2)          return pinErr('PINs do not match — please try again.');

  if(btn){btn.textContent='Saving…';btn.disabled=true;}
  try {
    const res = await getAllData();
    if(!res.ok) throw new Error(res.error||'Could not load data');
    state.allData = res.data||{};
    const staffArr = getList('staff');
    const idx = staffArr.findIndex(s=>s.id===state.emp.id);
    if(idx<0) throw new Error('Staff record not found.');
    staffArr[idx].pin = pin1;
    await saveList('staff', staffArr);
    state.emp = staffArr[idx];
    // Update session
    localStorage.setItem('dukasa_sx', JSON.stringify({id:state.emp.id, email:state.emp.email, ts:Date.now()}));
    if(btn){btn.textContent='Update PIN';btn.disabled=false;}
    if(qs('#pc-pin1')) qs('#pc-pin1').value='';
    if(qs('#pc-pin2')) qs('#pc-pin2').value='';
    pinOk('PIN updated successfully. Your new PIN is active immediately.');
  } catch(e) {
    if(btn){btn.textContent='Update PIN';btn.disabled=false;}
    pinErr('Could not save: '+e.message);
  }
};

// ── PULL TO REFRESH ────────────────────────────────────────────
function initPullToRefresh() {
  let startY = 0, pulling = false, indicator = null;
  const THRESHOLD = 72; // px to pull before triggering

  function getIndicator() {
    if (!indicator) {
      indicator = document.createElement('div');
      indicator.id = 'ptr-indicator';
      indicator.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:999;display:flex;align-items:center;justify-content:center;height:0;overflow:hidden;background:rgba(83,74,183,.08);transition:height .2s,opacity .2s;font-size:13px;font-weight:600;color:#534AB7;letter-spacing:.04em;gap:8px';
      indicator.innerHTML = '<span id="ptr-spinner" style="display:inline-block;transition:transform .3s">↓</span><span id="ptr-label">Pull to refresh</span>';
      document.body.appendChild(indicator);
    }
    return indicator;
  }

  document.addEventListener('touchstart', e => {
    if (window.scrollY === 0) { startY = e.touches[0].clientY; pulling = true; }
  }, {passive:true});

  document.addEventListener('touchmove', e => {
    if (!pulling) return;
    const dy = e.touches[0].clientY - startY;
    if (dy <= 0) { pulling = false; return; }
    const ind = getIndicator();
    const progress = Math.min(dy / THRESHOLD, 1);
    ind.style.height = Math.min(dy * 0.4, THRESHOLD * 0.6) + 'px';
    ind.style.opacity = progress;
    qs('#ptr-spinner').style.transform = `rotate(${progress * 180}deg)`;
    qs('#ptr-label').textContent = progress >= 1 ? 'Release to refresh' : 'Pull to refresh';
  }, {passive:true});

  document.addEventListener('touchend', async e => {
    if (!pulling) return;
    pulling = false;
    const dy = e.changedTouches[0].clientY - startY;
    const ind = getIndicator();
    if (dy >= THRESHOLD) {
      // Triggered — show spinner and refresh
      ind.style.height = '44px';
      qs('#ptr-spinner').style.transform = 'rotate(360deg)';
      qs('#ptr-label').textContent = 'Refreshing…';
      qs('#ptr-spinner').style.animation = 'ptr-spin .8s linear infinite';
      if (!qs('#ptr-style')) {
        const s = document.createElement('style');
        s.id = 'ptr-style';
        s.textContent = '@keyframes ptr-spin{to{transform:rotate(360deg)}}';
        document.head.appendChild(s);
      }
      try {
        const res = await getAllData();
        if (res.ok) {
          state.allData = res.data || {};
          const fresh = getList('staff').find(s => normaliseId_(s.id) === normaliseId_(state.emp.id));
          if (fresh) state.emp = fresh;
          renderAll();
          toast('Updated ✓', 'success', 1500);
        }
      } catch(e) { toast('Could not refresh — check connection.', 'error'); }
    }
    // Collapse indicator
    ind.style.height = '0';
    ind.style.opacity = '0';
    if (qs('#ptr-spinner')) qs('#ptr-spinner').style.animation = '';
  }, {passive:true});
}

// ── LOCAL TICKER — updates clock and date every second ─────────
// Runs independently of GAS sync so UI is always live.
let _tickerDate = today();
function startTicker() {
  // Update immediately, then every second
  tickOnce();
  setInterval(tickOnce, 1000);
}
function tickOnce() {
  const now = new Date();
  const clockEl = qs('#home-clock');
  if (clockEl) clockEl.textContent = now.toLocaleTimeString('en-AU', {hour:'2-digit', minute:'2-digit'});
  const dateEl = qs('#home-date');
  if (dateEl) dateEl.textContent = now.toLocaleDateString('en-AU', {weekday:'long', day:'numeric', month:'long'});

  // ── Break elapsed timer ──────────────────────────────────
  const elEl = qs('#break-elapsed');
  if (elEl) {
    const banner    = qs('#break-timer-banner');
    const startIso  = banner ? banner.dataset.start : null;
    const remainingMinsAtStart = banner ? parseInt(banner.dataset.total||'30') : 30; // mins remaining when break started
    if (startIso && !isNaN(new Date(startIso).getTime())) {
      const startMs    = new Date(startIso).getTime();
      const elapsedSec = Math.max(0, Math.floor((now.getTime() - startMs) / 1000));
      const mm = String(Math.floor(elapsedSec/60)).padStart(2,'0');
      const ss = String(elapsedSec%60).padStart(2,'0');
      elEl.textContent = mm+':'+ss;

      // Remaining = remaining mins at break start - elapsed this session
      const totalRemainSec = (remainingMinsAtStart * 60) - elapsedSec;
      const remMin = Math.max(0, Math.floor(totalRemainSec / 60));
      const remSec = Math.max(0, Math.floor(totalRemainSec % 60));
      const remainLabel = qs('#break-remaining-label');
      if (remainLabel) {
        if (totalRemainSec > 0) {
          remainLabel.textContent = remMin+':'+String(remSec).padStart(2,'0')+' remaining';
        } else {
          remainLabel.textContent = 'Break time up';
          remainLabel.style.color = '#A32D2D';
        }
      }

      // Colour thresholds
      if (banner) {
        if (totalRemainSec <= 2 * 60) {
          banner.style.borderColor = 'rgba(163,45,45,.6)';
          banner.style.background  = '#FCEBEB';
          elEl.style.color = '#791F1F';
        } else if (totalRemainSec <= 5 * 60) {
          banner.style.borderColor = 'rgba(186,117,23,.75)';
          banner.style.background  = '#FAC775';
          elEl.style.color = '#412402';
        } else {
          banner.style.borderColor = 'rgba(186,117,23,.35)';
          banner.style.background  = '#FAEEDA';
          elEl.style.color = '#181816';
        }
      }
    }
  }

  // Re-render home if break ended while on home screen
  if (!qs('#break-elapsed') && qs('#break-timer-banner')) {
    renderHome();
  }

  // At midnight re-render
  const newDate = today();
  if (newDate !== _tickerDate) {
    _tickerDate = newDate;
    renderHome();
    renderRoster();
  }
}

// ── SYNC ───────────────────────────────────────────────────────
let _lm = '0';

async function startSync() {
  setInterval(async () => {
    try {
      // Do not refresh/re-render while a form is open
      const formOpen =
        qs('#ot-form')?.innerHTML.trim() ||
        qs('#lv-form')?.innerHTML.trim() ||
        qs('#late-modal');

      if (formOpen) return;

      const r = await getAllData();

      if (r.ok) {
        state.allData = r.data || {};

        const email = (state.emp?.email || '').toLowerCase();
        const f = email
          ? getList('staff').find(s => (s.email || '').toLowerCase() === email)
          : null;

        if (f) state.emp = f;

        // Only re-render the current view, not the whole app
        const viewEl = qs('#view-' + state.currentView);

        if (viewEl) {
          if (state.currentView === 'roster') renderRoster();
          if (state.currentView === 'leave') renderLeave();
          if (state.currentView === 'ot') renderOT();
          if (state.currentView === 'hours') renderHours();
          if (state.currentView === 'profile') renderProfile();
        }
      }

      // Fallback poll for chat, independent of realtime — keeps the unread
      // badge, home banner, and thread list accurate even if a realtime
      // event was missed.
      if (state.emp) {
        await loadChatData_().catch(()=>{});
        updateChatNavBadge_();
        if (state.currentView === 'chat' && !chatState.activeChatId) renderChatList_();
      }

      if (state.currentView === 'home') renderHome();
    } catch (e) {
      console.warn('Background sync failed:', e.message);
    }
  }, 30000);
}
function startClockEventsRealtime() {
  supabase
    .channel('staff-clock-events-live')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'clock_events' },
      async () => {
        try {
          const r = await getAllData();

          if (r.ok) {
            state.allData = r.data || {};

            const email = (state.emp?.email || '').toLowerCase();
            const freshEmp = email
              ? getList('staff').find(s => (s.email || '').toLowerCase() === email)
              : null;

            if (freshEmp) setEmployeeContext_(freshEmp, state.emp?.id);

            if (state.currentView === 'home') renderHome();
            if (state.currentView === 'roster') renderRoster();
            if (state.currentView === 'hours') renderHours();
          }
        } catch (e) {
          console.warn('Realtime clock event refresh failed:', e.message);
        }
      }
    )
    .subscribe(status => {
      console.log('Staff realtime clock_events:', status);
    });
}

function startShiftsRealtime() {
  supabase
    .channel('staff-shifts-live')
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'shifts'
      },
      async () => {
        try {
          const result = await fetchAllRows_(
            'shifts',
            query =>
              query
                .order('date', { ascending: true })
                .order('start', { ascending: true })
                .order('id', { ascending: true })
          );

          const mappedShifts = (result.data || []).map(s => ({
            ...s,
            id: normaliseId_(s.id),
            empId: normaliseId_(s.emp_id ?? s.empId),
            date: cleanDate_(s.date),
            start: cleanTime_(s.start),
            end: cleanTime_(s.end),
            published: isPublishedShift_(s),
            breakMin: s.break_min,
            paidBreakMin: s.paid_break_min,
            isOT: s.is_ot,
            otId: s.ot_id,
            otOriginalStart: s.ot_original_start,
            otOriginalEnd: s.ot_original_end,
            otAnnotations: s.ot_annotations || [],
            entryType: s.entry_type,
            leaveType: s.leave_type,
            leaveReason: s.leave_reason
          }));

          state.allData.rx3_shifts =
            JSON.stringify(mappedShifts);

          console.log(
            'Realtime shift refresh:',
            mappedShifts.length,
            'total shifts'
          );

          if (state.currentView === 'home') {
            renderHome();
          }

          if (state.currentView === 'roster') {
            renderRoster();
          }

          if (state.currentView === 'hours') {
            renderHours();
          }
        } catch (error) {
          console.warn(
            'Realtime shift refresh failed:',
            error.message
          );
        }
      }
    )
    .subscribe(status => {
      console.log('Staff realtime shifts:', status);
    });
}

// ── CHAT ──────────────────────────────────────────────────────
const STAFF_PORTAL_URL_ = 'https://dukasa-portal.vercel.app';

const chatState = {
  chats: [],
  activeChatId: null,
  messages: [],
  reads: {},
  members: [],
  pendingMentions: [],
  channel: null
};

function normalisePhoneForSMS_(phone){
  if(!phone) return '';
  let p = String(phone).replace(/[\s\-()]/g,'');
  if(p.startsWith('+')) return p;
  if(p.startsWith('0')) return '+61' + p.slice(1);
  if(p.startsWith('61')) return '+' + p;
  return p;
}

async function smsPost_(toPhone, message){
  const to = normalisePhoneForSMS_(toPhone);
  if(!to) throw new Error('No phone number on file');
  const res = await fetch('/api/sms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, message })
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { ok:false, error:text }; }
  if(!json.ok) throw new Error(json.error || 'SMS send failed');
  return json;
}

// A staff record can be recreated with a new id over time (see setEmployeeContext_ —
// state.empIds holds every id ever associated with this person's email). Chat
// membership must be checked against ALL of those ids, not just the current one,
// or a chat created while an older id was live becomes permanently invisible.
// If this staff login is the designated manager account (Settings > Chat
// notifications > Your Staff Portal email, in the Manager Portal), also pull
// in every chat "admin" belongs to — DMs from other staff and any groups —
// so Zoe can see and reply to her admin chats from either app.
// The settings row (and its managerEmail) is fetched once per page load and
// cached, but the isManagerStaff comparison itself is recomputed against
// whoever is CURRENTLY logged in every time — this is a shared device app,
// so a non-manager logging in after Zoe (or vice versa) must not inherit a
// stale boolean from an earlier login in the same browser session.
let _cachedManagerEmail = null;
let _cachedSmsTemplates = null;
async function loadChatSettings_(){
  if(_cachedManagerEmail === null){
    try{
      const { data, error } = await supabase.from('settings').select('*').eq('id','settings').maybeSingle();
      _cachedManagerEmail = (!error && data && data.value && data.value.managerEmail)
        ? String(data.value.managerEmail).trim().toLowerCase()
        : '';
      // The Manager Portal's Settings > Message templates editor stores overrides
      // here too — reuse the same fetch rather than a second round trip.
      _cachedSmsTemplates = (!error && data && data.value && data.value.smsTemplates) || {};
    }catch(e){
      console.warn('loadChatSettings_ failed:', e.message);
      _cachedManagerEmail = '';
      _cachedSmsTemplates = {};
    }
  }
  const myEmail = String(state.emp?.email||'').trim().toLowerCase();
  state.isManagerStaff = !!(_cachedManagerEmail && myEmail && _cachedManagerEmail===myEmail);
}

async function fetchMyChats_(){
  const myIds = (state.empIds && state.empIds.length) ? state.empIds : [state.emp.id];
  const idsToQuery = state.isManagerStaff ? [...myIds,'admin'] : myIds;
  const crewPromise = supabase.from('chats').select('*').eq('type','crew');
  const minePromises = idsToQuery.map(id => supabase.from('chats').select('*').neq('type','crew').contains('member_ids',[id]));
  const [{data:crew,error:e1}, ...mineResults] = await Promise.all([crewPromise, ...minePromises]);
  if(e1) console.warn('chats(crew) load failed', e1.message);
  const mineMap = new Map();
  mineResults.forEach(({data,error}) => {
    if(error){ console.warn('chats(mine) load failed', error.message); return; }
    (data||[]).forEach(c => mineMap.set(c.id, c));
  });
  const chats = [...(crew||[]), ...mineMap.values()];
  chats.sort((a,b)=>(b.updated_at||'').localeCompare(a.updated_at||''));
  return chats;
}

async function fetchMyReads_(){
  const myIds = myIds_();
  const { data, error } = await supabase.from('chat_reads').select('*').in('reader_id', myIds);
  if(error){ console.warn('chat_reads load failed', error.message); return {}; }
  const map = {};
  // If more than one id has a read row for the same chat (from an id change),
  // keep the most recent.
  (data||[]).forEach(r => {
    if(!map[r.chat_id] || new Date(r.last_read_at) > new Date(map[r.chat_id])) map[r.chat_id] = r.last_read_at;
  });
  return map;
}

async function loadChatData_(){
  await loadChatSettings_();
  const [chats, reads] = await Promise.all([fetchMyChats_(), fetchMyReads_()]);
  chatState.chats = chats;
  chatState.reads = reads;
}

async function ensureChatExists_(chatId, defaults){
  const { data: existing } = await supabase.from('chats').select('*').eq('id', chatId).maybeSingle();
  if(existing) return existing;
  const now = new Date().toISOString();
  const row = { id: chatId, created_at: now, updated_at: now, ...defaults };
  const { data, error } = await supabase.from('chats').insert(row).select().maybeSingle();
  if(error) throw error;
  return data;
}

// Resolves "my DM with the admin" — reuses whichever DM chat already exists in
// chatState.chats (which may have been created under an older staff id) rather
// than always assuming the current id, so the thread never appears to "lose"
// history after a staff record is recreated.
async function openDmWithAdmin_(){
  const existing = chatState.chats.find(c => c.type === 'dm');
  if(existing) return existing;
  const myId = state.emp.id;
  const chatId = 'dm-' + myId;
  return ensureChatExists_(chatId, {
    name: 'Zoe - Dukasa',
    type: 'dm',
    member_ids: ['admin', myId],
    created_by: myId
  });
}

async function fetchChatMessages_(chatId, limit=200){
  const { data, error } = await supabase.from('chat_messages').select('*').eq('chat_id', chatId).order('created_at',{ascending:true}).limit(limit);
  if(error){ console.warn('fetchChatMessages_ failed', error.message); return []; }
  return data || [];
}

async function markChatRead_(chatId){
  // For one of Zoe's admin chats, mark it read as "admin" — the same reader
  // id the Manager Portal uses — so reading it in either app clears the
  // unread status in both, instead of each app tracking it separately.
  const chat = chatState.chats.find(c=>c.id===chatId);
  const readerId = (state.isManagerStaff && chat && (chat.member_ids||[]).includes('admin')) ? 'admin' : state.emp.id;
  const { error } = await supabase.from('chat_reads').upsert({
    chat_id: chatId,
    reader_id: readerId,
    last_read_at: new Date().toISOString()
  }, { onConflict: 'chat_id,reader_id' });
  if(error) console.warn('markChatRead_ failed', error.message);
}

function chatMembersForMention_(chat){
  const staff = getList('staff');
  if(chat.type === 'crew') return staff.filter(s=>String(s.id)!==String(state.emp.id)).map(s=>({id:s.id, name:`${s.first} ${s.last}`}));
  if(chat.type === 'dm') return [];
  return (chat.member_ids||[]).filter(id=>id!=='admin' && String(id)!==String(state.emp.id)).map(id=>{
    const s = staff.find(x=>String(x.id)===String(id));
    return s ? {id:s.id, name:`${s.first} ${s.last}`} : null;
  }).filter(Boolean);
}

// Notifies staff by SMS when @mentioned (individually or via @dukasateam/"all") in a
// crew or group chat. DMs are notified from whichever side sends the message; staff
// messaging the admin doesn't SMS the admin — the manager portal is checked in-app.
function myIds_(){
  const ids = (state.empIds && state.empIds.length) ? state.empIds.map(String) : [String(state.emp.id)];
  if(state.isManagerStaff) ids.push('admin');
  return ids;
}

// Message wording is editable in the Manager Portal (Settings > Message
// templates, stored in settings.smsTemplates) — these are just the factory
// defaults, used whenever no override has been saved. Must match the
// DEFAULT_SMS_TEMPLATES keys/wording in the Manager Portal's index.html.
const DEFAULT_CHAT_SMS_TEMPLATE_ = `Hey {{first_name}}! You have a new Dukasa message. Please make sure you acknowledge and reply ASAP. {{link}}`;
const DEFAULT_CHAT_MANAGER_SMS_TEMPLATE_ = `Hey {{manager_first_name}}! New message from {{sender_name}} in {{chat_label}} — Dukasa Manager Portal.`;

function renderSmsTemplatePortal_(str, tokens){
  return String(str||'').replace(/\{\{(\w+)\}\}/g, (m,key) => (tokens[key]!==undefined && tokens[key]!==null) ? tokens[key] : '');
}

function chatSmsText_(firstName){
  const tmpl = (_cachedSmsTemplates && _cachedSmsTemplates.chat_message) || DEFAULT_CHAT_SMS_TEMPLATE_;
  return renderSmsTemplatePortal_(tmpl, { first_name: firstName, link: STAFF_PORTAL_URL_ });
}

async function notifyChatMessage_(chat, msg){
  const staff = getList('staff');
  const targets = new Set();

  if(chat.type === 'dm'){
    const otherId = (chat.member_ids||[]).map(String).find(id => id !== 'admin' && !myIds_().includes(id));
    if(otherId) targets.add(otherId);
  } else {
    const mentions = msg.mentions || [];
    if(mentions.includes('all')){
      const memberIds = chat.type === 'crew' ? staff.map(s=>s.id) : (chat.member_ids||[]).filter(id=>id!=='admin');
      memberIds.forEach(id => targets.add(String(id)));
    }
    mentions.forEach(id => { if(id !== 'all') targets.add(String(id)); });
  }
  myIds_().forEach(id => targets.delete(id));

  for(const id of targets){
    const person = staff.find(s => String(s.id) === id);
    if(!person || !person.phone) continue;
    try { await smsPost_(person.phone, chatSmsText_(person.first || 'there')); }
    catch(e){ console.warn('Chat SMS to', id, 'failed:', e.message); }
  }
}

// The manager (Zoe) wants an SMS to her own staff mobile number for every
// message an employee sends, in any chat — separate from the mention-based
// staff notifications above. The number lives in the shared "settings" table
// (Manager Portal → Settings → Chat notifications).
async function notifyManagerOfChatMessage_(chat, msg){
  try {
    const { data, error } = await supabase.from('settings').select('*').eq('id','settings').maybeSingle();
    if(error || !data || !data.value) return;
    const phone = data.value.managerNotifyPhone;
    if(!phone) return;
    const chatLabel = chat.type === 'crew' ? 'Dukasa Crew' : chat.type === 'dm' ? 'a direct message' : (chat.name || 'a group chat');
    const tmpl = (data.value.smsTemplates && data.value.smsTemplates.chat_manager_notify) || DEFAULT_CHAT_MANAGER_SMS_TEMPLATE_;
    const text = renderSmsTemplatePortal_(tmpl, { manager_first_name: 'Zoe', sender_name: msg.sender_name, chat_label: chatLabel });
    await smsPost_(phone, text);
  } catch(e){ console.warn('Manager chat SMS notify failed:', e.message); }
}

// Same "text Zoe's mobile" pattern as notifyManagerOfChatMessage_ above, for
// the two OT moments she wants a text for: a staff member submitting a new
// OT request, and a staff member declining OT the manager herself requested.
// Approving manager-initiated OT already emails her (sendOTDecisionEmail);
// this adds an SMS alongside, since email alone is easy to miss in the
// moment a roster gap needs covering.
const DEFAULT_OT_REQUEST_SMS_TEMPLATE_ = `Hey {{manager_first_name}}! {{staff_name}} just requested OT for {{date}} ({{start}}–{{end}}) — Dukasa Manager Portal.`;
const DEFAULT_OT_DECLINE_SMS_TEMPLATE_ = `Hey {{manager_first_name}}! {{staff_name}} declined the OT you requested for {{date}} ({{start}}–{{end}}) — Dukasa Manager Portal.`;

async function notifyManagerOfOTEvent_(kind, ot, staffName){
  try {
    const { data, error } = await supabase.from('settings').select('*').eq('id','settings').maybeSingle();
    if(error || !data || !data.value) return;
    const phone = data.value.managerNotifyPhone;
    if(!phone) return;

    const tmplKey = kind === 'request' ? 'ot_request_manager_notify' : 'ot_decline_manager_notify';
    const defaultTmpl = kind === 'request' ? DEFAULT_OT_REQUEST_SMS_TEMPLATE_ : DEFAULT_OT_DECLINE_SMS_TEMPLATE_;
    const tmpl = (data.value.smsTemplates && data.value.smsTemplates[tmplKey]) || defaultTmpl;

    const text = renderSmsTemplatePortal_(tmpl, {
      manager_first_name: 'Zoe',
      staff_name: staffName,
      date: (typeof FDS === 'function' ? FDS(ot.date) : ot.date) || ot.date || '',
      start: ot.start || '',
      end: ot.end || ''
    });
    await smsPost_(phone, text);
  } catch(e){ console.warn('Manager OT SMS notify failed:', e.message); }
}

// Same "text Zoe's mobile" pattern again — a staff member submitting a
// Running Late report is exactly the kind of thing easy to miss in email
// but needs to be seen immediately, so it gets an SMS with their name and
// ETA alongside the existing email notification.
const DEFAULT_RUNNING_LATE_SMS_TEMPLATE_ = `Hey {{manager_first_name}}! {{staff_name}} is running late today, ETA {{eta}}. Reason: {{reason}} — Dukasa Manager Portal.`;

async function notifyManagerOfRunningLate_(payload){
  try {
    const { data, error } = await supabase.from('settings').select('*').eq('id','settings').maybeSingle();
    if(error || !data || !data.value) return;
    const phone = data.value.managerNotifyPhone;
    if(!phone) return;

    const tmpl = (data.value.smsTemplates && data.value.smsTemplates.running_late_manager_notify) || DEFAULT_RUNNING_LATE_SMS_TEMPLATE_;
    const text = renderSmsTemplatePortal_(tmpl, {
      manager_first_name: 'Zoe',
      staff_name: payload.staffName || payload.empName || 'Staff member',
      eta: payload.eta || '',
      reason: payload.reason || ''
    });
    await smsPost_(phone, text);
  } catch(e){ console.warn('Manager running-late SMS notify failed:', e.message); }
}

// Manager Portal encodes a queried leave request as a small machine-readable
// reference at the start of the chat message body (no schema change needed
// on chat_messages) — decode it here so it renders as a card, not raw JSON.
const LEAVE_REF_PREFIX = '[[LEAVE_REF:';
const LEAVE_REF_SUFFIX = ']]';

function decodeLeaveRef(body){
  if(!body || !body.startsWith(LEAVE_REF_PREFIX)) return null;
  const end = body.indexOf(LEAVE_REF_SUFFIX);
  if(end < 0) return null;
  try{
    const ref = JSON.parse(body.slice(LEAVE_REF_PREFIX.length, end));
    const rest = body.slice(end + LEAVE_REF_SUFFIX.length).replace(/^\n+/, '');
    return { ref, message: rest };
  } catch(e){ return null; }
}

function leaveRefCardHTML(ref){
  const bc = {pending:'#8a6d00',approved:'#0a6b3f',declined:'#a3231c'}[ref.status] || '#8a6d00';
  const bg = {pending:'#fff6e0',approved:'#e4f7ee',declined:'#fdeceb'}[ref.status] || '#fff6e0';
  return `<div style="border:1px solid rgba(0,0,0,.08);border-radius:10px;padding:8px 10px;margin-bottom:5px;background:#fff;color:#181816">
    <div style="font-size:.68rem;font-weight:700;color:#534AB7;text-transform:uppercase;letter-spacing:.03em;margin-bottom:2px">📋 Leave request</div>
    <div style="font-size:.82rem">${esc(ref.type||'Leave')} <span style="color:#68685f">${FDS(ref.from)} – ${FDS(ref.to)}</span> <span style="font-size:.68rem;font-weight:700;color:${bc};background:${bg};border-radius:8px;padding:2px 7px;margin-left:2px">${esc(ref.status||'')}</span></div>
  </div>`;
}

async function sendChatMessage_(chat, body, mentions){
  const trimmed = (body||'').trim();
  if(!trimmed) return;

  // If this is Zoe's staff login and the chat is one of her admin chats
  // (a DM another staff member has with the manager, or a group admin is
  // in), send as "admin" so the recipient sees the same "Zoe - Dukasa"
  // sender they'd see replying from the Manager Portal — not her personal
  // staff identity, which would be a confusing second "sender" in the
  // same conversation.
  const sendAsAdmin = state.isManagerStaff && (chat.member_ids||[]).includes('admin');
  const myId = sendAsAdmin ? 'admin' : state.emp.id;
  const myName = sendAsAdmin ? (state.emp.first || 'Zoe') : (`${state.emp.first||''} ${state.emp.last||''}`.trim() || 'Staff');
  const now = new Date().toISOString();
  const msg = {
    id: 'msg' + Date.now() + Math.random().toString(36).slice(2,7),
    chat_id: chat.id,
    sender_id: myId,
    sender_name: myName,
    body: trimmed,
    mentions: mentions || [],
    created_at: now
  };
  const { error } = await supabase.from('chat_messages').insert(msg);
  if(error) throw error;

  const decodedForPreview = decodeLeaveRef(trimmed);
  const preview = decodedForPreview
    ? ('📋 Leave request query' + (decodedForPreview.message ? ': ' + decodedForPreview.message : '')).slice(0,140)
    : trimmed.slice(0,140);

  await supabase.from('chats').update({
    updated_at: now,
    last_message_preview: preview,
    last_sender_id: myId
  }).eq('id', chat.id);

  await markChatRead_(chat.id);
  notifyChatMessage_(chat, msg).catch(err => console.warn('Chat SMS notify failed:', err.message));
  // Never SMS the manager about her own message, whichever identity she sent it as.
  if(!state.isManagerStaff){
    notifyManagerOfChatMessage_(chat, msg).catch(err => console.warn('Manager chat SMS notify failed:', err.message));
  }
}

function chatIsUnread_(c){
  if(myIds_().includes(String(c.last_sender_id||''))) return false;
  if(!c.last_message_preview) return false;
  const lastRead = chatState.reads[c.id];
  if(!lastRead) return true;
  return new Date(c.updated_at) > new Date(lastRead);
}

function chatBadgeCount_(){
  return chatState.chats.filter(chatIsUnread_).length;
}

function updateChatNavBadge_(){
  const badge = qs('#chat-nav-badge');
  if(!badge) return;
  const count = chatBadgeCount_();
  badge.style.display = count ? 'flex' : 'none';
  badge.textContent = count;
}

function chatDisplayName_(c){
  if(c.type === 'crew') return 'Dukasa Crew';
  if(c.type === 'dm'){
    // Zoe viewing one of her admin chats from her staff login — show the
    // other staff member's name, not "Zoe - Dukasa" (that would be her
    // referring to herself).
    if(state.isManagerStaff && (c.member_ids||[]).includes('admin')){
      const otherId = (c.member_ids||[]).map(String).find(id => id!=='admin' && !myIds_().includes(id));
      const s = getList('staff').find(x=>String(x.id)===String(otherId));
      if(s) return `${s.first} ${s.last}`;
    }
    return 'Zoe - Dukasa';
  }
  return c.name || 'Group chat';
}
function chatIcon_(c){
  if(c.type === 'crew') return '👥';
  if(c.type === 'dm') return '💬';
  return c.icon || '🗂️';
}
// Real initials for a DM (not a generic icon), so who you're talking to
// stays visible in the list AND once the thread is open.
function chatAvatarHTML_(c,size){
  size = size || 34;
  const fs = Math.round(size*0.34);
  if(c.type === 'dm'){
    if(state.isManagerStaff && (c.member_ids||[]).includes('admin')){
      const otherId = (c.member_ids||[]).map(String).find(id => id!=='admin' && !myIds_().includes(id));
      const s = getList('staff').find(x=>String(x.id)===String(otherId));
      if(s){
        const initials = ((s.first[0]||'')+(s.last[0]||'')).toUpperCase();
        return `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${s.color||'#534AB7'}22;color:${s.color||'#534AB7'};display:flex;align-items:center;justify-content:center;font-size:${fs}px;font-weight:700;flex-shrink:0">${esc(initials)}</div>`;
      }
    }
    return `<div style="width:${size}px;height:${size}px;border-radius:50%;background:#534AB722;color:#534AB7;display:flex;align-items:center;justify-content:center;font-size:${fs}px;font-weight:700;flex-shrink:0">ZD</div>`;
  }
  return `<div style="width:${size}px;height:${size}px;border-radius:50%;background:#534AB722;display:flex;align-items:center;justify-content:center;font-size:${Math.round(size*0.5)}px;flex-shrink:0">${chatIcon_(c)}</div>`;
}

async function renderChat(){
  if(!state.emp) return;
  await loadChatData_().catch(e=>console.warn('loadChatData_ failed:', e.message));
  updateChatNavBadge_();
  if(chatState.activeChatId){
    await renderChatThread_();
  } else {
    renderChatList_();
  }
}

function renderChatList_(){
  const el = qs('#view-chat');
  if(!el) return;
  el.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Chat</h1>
        <div class="page-subtitle">Message the team or your manager.</div>
      </div>
    </div>
    <div class="info-grid">
      ${chatState.chats.length ? chatState.chats.map(c => {
        const unread = chatIsUnread_(c);
        return `<div class="card list-card" style="cursor:pointer;${unread?'background:#F4F2FF;border-color:#534AB7':''}" onclick="openChatThread('${c.id}')">
          ${chatAvatarHTML_(c,34)}
          <div style="flex:1;min-width:0">
            <div class="list-title" style="font-size:.95rem;font-weight:${unread?800:600}">${esc(chatDisplayName_(c))}</div>
            <div class="list-copy" style="margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:${unread?'#534AB7':'inherit'};font-weight:${unread?700:400}">${esc(c.last_message_preview || 'No messages yet.')}</div>
          </div>
          ${unread ? '<span style="font-size:.65rem;font-weight:800;letter-spacing:.04em;color:#fff;background:#D64545;border-radius:10px;padding:3px 8px;flex-shrink:0">NEW</span>' : ''}
        </div>`;
      }).join('') : ''}
      ${(!state.isManagerStaff && !chatState.chats.some(c=>c.type==='dm')) ? `<div class="card list-card" style="cursor:pointer;border:1px dashed var(--border)" onclick="openChatThread('dm-mine')">
        <div style="width:34px;height:34px;border-radius:50%;background:#534AB722;display:flex;align-items:center;justify-content:center;font-size:1rem;flex-shrink:0">💬</div>
        <div style="flex:1;min-width:0">
          <div class="list-title" style="font-size:.95rem">Message your manager</div>
          <div class="list-copy" style="margin-top:2px">Start a direct message with Zoe - Dukasa.</div>
        </div>
      </div>` : ''}
    </div>
  `;
}

function chatMessageBubble_(m){
  const mine = myIds_().includes(String(m.sender_id));
  const time = new Date(m.created_at).toLocaleTimeString('en-AU',{hour:'2-digit',minute:'2-digit'});
  const decoded = decodeLeaveRef(m.body);
  const bodyHTML = decoded
    ? leaveRefCardHTML(decoded.ref) + (decoded.message ? `<div>${esc(decoded.message)}</div>` : '')
    : esc(m.body);
  return `<div style="align-self:${mine?'flex-end':'flex-start'};max-width:80%">
    ${!mine ? `<div style="font-size:.72rem;font-weight:700;color:#534AB7;margin-bottom:2px">${esc(m.sender_name)}</div>` : ''}
    <div style="background:${mine?'#534AB7':'#f4f2ff'};color:${mine?'#fff':'#181816'};padding:9px 12px;border-radius:14px;${mine?'border-bottom-right-radius:4px':'border-bottom-left-radius:4px'};font-size:.88rem;white-space:pre-wrap;word-break:break-word">${bodyHTML}</div>
    <div style="font-size:.68rem;color:#98988f;margin-top:2px;text-align:${mine?'right':'left'}">${time}</div>
  </div>`;
}

function scrollChatToBottom_(){
  const box = qs('#chat-messages');
  if(box) box.scrollTop = box.scrollHeight;
}

async function renderChatThread_(){
  const el = qs('#view-chat');
  if(!el) return;

  let chat = chatState.chats.find(c => c.id === chatState.activeChatId);
  if(!chat && String(chatState.activeChatId).startsWith('dm-')){
    chat = await openDmWithAdmin_();
    chatState.chats.push(chat);
  }
  if(!chat){ closeChatThread(); return; }

  chatState.members = chatMembersForMention_(chat);
  chatState.pendingMentions = [];
  const messages = await fetchChatMessages_(chat.id);
  chatState.messages = messages;

  el.innerHTML = `
    <div class="page-header">
      <button class="btn btn-secondary btn-sm" type="button" onclick="closeChatThread()">‹ Back</button>
      <div style="display:flex;align-items:center;gap:10px;min-width:0">
        ${chatAvatarHTML_(chat,30)}
        <h1 class="page-title" style="font-size:1.3rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(chatDisplayName_(chat))}</h1>
      </div>
    </div>
    <div id="chat-messages" class="card" style="max-height:55vh;overflow-y:auto;display:flex;flex-direction:column;gap:10px;margin-bottom:12px">
      ${messages.length ? messages.map(chatMessageBubble_).join('') : '<div class="helper-note">No messages yet — say hi!</div>'}
    </div>
    <div style="position:relative">
      <div id="chat-mention-list" style="display:none;position:absolute;bottom:100%;left:0;right:0;background:#fff;border:1px solid #e5e3dd;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.1);max-height:180px;overflow-y:auto;margin-bottom:6px;z-index:20"></div>
      <div style="display:flex;gap:8px;align-items:flex-end">
        <textarea class="textarea" id="chat-input" rows="2" placeholder="${chat.type==='dm' ? 'Message your manager…' : 'Message the team… type @ to mention'}" oninput="onChatInput_()" onkeydown="onChatKeydown_(event)" style="flex:1"></textarea>
        <button class="btn btn-primary" type="button" onclick="submitChatMessage_()">Send</button>
      </div>
    </div>
  `;
  scrollChatToBottom_();
  startChatMessagesRealtime_(chat.id);
}

window.openChatThread = async function(chatId){
  chatState.activeChatId = chatId;
  await renderChatThread_();
  await markChatRead_(chatId);
  chatState.reads[chatId] = new Date().toISOString();
  updateChatNavBadge_();
};

window.closeChatThread = function(){
  chatState.activeChatId = null;
  stopChatMessagesRealtime_();
  renderChatList_();
  updateChatNavBadge_();
};

window.onChatInput_ = function(){
  const ta = qs('#chat-input');
  const list = qs('#chat-mention-list');
  if(!ta || !list) return;
  const cursor = ta.selectionStart;
  const textBefore = ta.value.slice(0, cursor);
  const match = textBefore.match(/(^|\s)@(\w*)$/);
  if(!match){ list.style.display = 'none'; return; }
  const chat = chatState.chats.find(c=>c.id===chatState.activeChatId);
  const prefix = match[2].toLowerCase();
  const options = [];
  if(chat && chat.type !== 'dm') options.push({id:'all', name:'dukasateam', hint:'Notify everyone in this chat'});
  chatState.members.forEach(m => options.push({id:m.id, name:m.name, hint:''}));
  const filtered = options.filter(o => o.name.toLowerCase().replace(/\s/g,'').startsWith(prefix));
  if(!filtered.length){ list.style.display = 'none'; return; }
  list.innerHTML = filtered.map(o => `<div style="padding:9px 12px;cursor:pointer;font-size:.85rem" onmousedown="selectMention_('${o.id}')">
    <strong>@${esc(o.name.replace(/\s/g,''))}</strong>${o.hint?` <span style="color:#98988f;font-size:.75rem">— ${esc(o.hint)}</span>`:''}
  </div>`).join('');
  list.style.display = 'block';
};

window.selectMention_ = function(id){
  const ta = qs('#chat-input');
  const list = qs('#chat-mention-list');
  if(!ta) return;
  const cursor = ta.selectionStart;
  const textBefore = ta.value.slice(0, cursor);
  const textAfter = ta.value.slice(cursor);
  const match = textBefore.match(/(^|\s)@(\w*)$/);
  if(!match) return;
  const option = (id === 'all')
    ? {id:'all', label:'dukasateam'}
    : (() => { const m = chatState.members.find(x=>String(x.id)===String(id)); return m ? {id:m.id, label:m.name.replace(/\s/g,'')} : null; })();
  if(!option) return;
  const insertion = `@${option.label} `;
  const newBefore = textBefore.slice(0, match.index) + (match[1]||'') + insertion;
  ta.value = newBefore + textAfter;
  const newCursor = newBefore.length;
  ta.setSelectionRange(newCursor, newCursor);
  ta.focus();
  if(!chatState.pendingMentions.includes(option.id)) chatState.pendingMentions.push(option.id);
  if(list) list.style.display = 'none';
};

window.onChatKeydown_ = function(e){
  if(e.key === 'Enter' && !e.shiftKey){
    e.preventDefault();
    submitChatMessage_();
  }
};

window.submitChatMessage_ = async function(){
  const ta = qs('#chat-input');
  if(!ta) return;
  const body = ta.value;
  if(!body.trim()) return;
  let chat = chatState.chats.find(c=>c.id===chatState.activeChatId);
  if(!chat) chat = await openDmWithAdmin_();
  const mentions = [...chatState.pendingMentions];
  ta.value = '';
  ta.disabled = true;
  try {
    await sendChatMessage_(chat, body, mentions);
    chatState.pendingMentions = [];
    const messages = await fetchChatMessages_(chat.id);
    chatState.messages = messages;
    const box = qs('#chat-messages');
    if(box){ box.innerHTML = messages.map(chatMessageBubble_).join(''); scrollChatToBottom_(); }
  } catch(e) {
    toast('Could not send message: ' + e.message, 'error');
  } finally {
    ta.disabled = false;
    ta.focus();
  }
};

function startChatMessagesRealtime_(chatId){
  stopChatMessagesRealtime_();
  chatState.channel = supabase
    .channel('chat-messages-' + chatId)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages', filter: `chat_id=eq.${chatId}` }, async () => {
      if(chatState.activeChatId !== chatId) return;
      const messages = await fetchChatMessages_(chatId);
      chatState.messages = messages;
      const box = qs('#chat-messages');
      if(box){ box.innerHTML = messages.map(chatMessageBubble_).join(''); scrollChatToBottom_(); }
      markChatRead_(chatId);
      chatState.reads[chatId] = new Date().toISOString();
      updateChatNavBadge_();
    })
    .subscribe();
}
function stopChatMessagesRealtime_(){
  if(chatState.channel){ supabase.removeChannel(chatState.channel); chatState.channel = null; }
}

function startChatListRealtime_(){
  supabase
    .channel('chat-list-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chats' }, async () => {
      if(!state.emp) return;
      await loadChatData_().catch(()=>{});
      updateChatNavBadge_();
      if(state.currentView === 'chat' && !chatState.activeChatId) renderChatList_();
    })
    .subscribe(status => console.log('Staff realtime chats:', status));
}

// ── LOADING ────────────────────────────────────────────────────
function showLoading() {
  document.body.innerHTML=`
    <div style="min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#f0efe9;gap:16px">
      <div style="font-size:36px">💊</div>
      <div style="font-family:'DM Serif Display',Georgia,serif;font-size:1.3rem;color:#534AB7">Loading your portal…</div>
      <div style="width:40px;height:3px;background:#e0dfd9;border-radius:2px;overflow:hidden">
        <div style="height:100%;background:#534AB7;border-radius:2px;animation:lb 1.2s ease-in-out infinite"></div>
      </div>
    </div>
    <style>@keyframes lb{0%{width:0%;margin-left:0}50%{width:70%;margin-left:15%}100%{width:0%;margin-left:100%}}</style>`;
}

// ── INIT ───────────────────────────────────────────────────────
async function init() {
  state.allData = {};
  const sx = trySession();
  if (sx) {
    showLoading();
    try {
      const r = await getAllData();
      if (!r.ok) throw new Error(r.error||'Failed');
      state.allData = r.data||{};
      // Always match by email — most reliable across id changes
      const email = (sx.email||'').toLowerCase();
      const emp = email ? getList('staff').find(s=>(s.email||'').toLowerCase()===email) : null;
      if (emp) {
        setEmployeeContext_(emp, sx.id);
        // Always update session with current id and email
        localStorage.setItem('dukasa_sx', JSON.stringify({
          id: emp.id, email: emp.email, ts: Date.now(), v: CONFIG.SESSION_VERSION
        }));
        buildApp();
        return;
      }
    } catch(e) { console.warn('Session restore failed:', e.message); }
    localStorage.removeItem('dukasa_sx');
  }
  showLogin();
}


// ── ERROR BOUNDARY ─────────────────────────────────────────────
window.onerror = function(msg, src, line, col, err) {
  document.body.innerHTML = '<div style="min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:24px;background:#f0efe9"><div style="max-width:360px;width:100%;background:#fff;border-radius:16px;padding:24px;text-align:center"><div style="font-size:32px;margin-bottom:12px">💊</div><div style="font-family:Georgia,serif;font-size:1.4rem;color:#534AB7;margin-bottom:8px">RosterRx</div><div style="font-size:13px;color:#A32D2D;background:rgba(163,45,45,.08);border:1px solid rgba(163,45,45,.2);border-radius:10px;padding:12px;margin-bottom:16px">App error: ' + (msg||'unknown') + ' (line ' + line + ')</div><button onclick="location.reload()" style="background:#534AB7;color:#fff;border:none;border-radius:10px;padding:12px 24px;font-size:14px;cursor:pointer">Reload</button></div></div>';
  return true;
};

window.doLogin = doLogin;
window.doSetPin = doSetPin;
window.signOut = signOut;

init();
