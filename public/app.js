'use strict';
/* ═══════════ CommissionOS live frontend — vanilla JS, same-origin API ═══════════ */

/* ---------- tiny helpers ---------- */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString('en-US');
const shortHash = h => (h && h.length > 10) ? h.slice(0, 4) + '…' + h.slice(-4) : (h || '—');
async function api(path, opts) {
  const r = await fetch(path, opts ? { headers: { 'Content-Type': 'application/json' }, ...opts } : undefined);
  if (!r.ok) throw new Error(path + ' → HTTP ' + r.status);
  return r.json();
}
function timeAgo(ts) {
  const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return Math.round(s) + 's';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}
function utcTime(ts) { try { return new Date(ts).toISOString().slice(11, 19) + ' UTC'; } catch { return ''; } }
function fmtDay(d) { try { return new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); } catch { return d || '—'; } }
function apiErr(where) { return e => { console.error(where, e); showToast('API error', where + ' · ' + e.message, true); }; }
function prettyName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? parts[0] + ' ' + parts[parts.length - 1][0] + '.' : (parts[0] || '—');
}
const ROLE_PRETTY = { cx_manager: 'Cx Manager', technician: 'Field Technician', integrator: 'Controls Integrator', owner_viewer: 'Owner · view only' };
function prettyRole(r) { return ROLE_PRETTY[r] || String(r || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()); }
const ROLE_CHIP = { cx_manager: ['proposed', 'Cx Manager · admin'], technician: ['intest', 'Field Technician'], integrator: ['suggested', 'Controls Integrator'], owner_viewer: ['verified', 'Owner · view only'] };
function fmtVal(v) {
  if (v == null) return '—';
  if (typeof v === 'number') return (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return esc(v);
}

/* ---------- state ---------- */
const S = {
  project: null, actor: 'field.tech', mgr: 'cx.manager',
  dash: null, gateways: [], ledger: [],
  equip: [], equipSel: null, committedOpen: false,
  dpDesc: {},            // design point name → description
  mappings: [], wbIdx: -1, lpMap: {},
  packages: [], curPkg: null, pkgItems: [], curItem: null,
  issues: [], issueSel: null,
  liveById: {},          // live_point_id → {value, quality, atMs}
  spark: [], lastLiveAt: 0, lastLiveQuality: '—',
  offline: false, donutDrawn: false, wbLiveLp: null,
};
const QKEY = 'cx_event_queue';
const getQueue = () => { try { return JSON.parse(localStorage.getItem(QKEY)) || []; } catch { return []; } };
const setQueue = q => localStorage.setItem(QKEY, JSON.stringify(q));

/* ---------- device / screens (kept from mock) ---------- */
function setDevice(d) {
  $('app-desktop').classList.toggle('visible', d === 'desktop');
  $('app-tablet').classList.toggle('visible', d === 'tablet');
  $('btn-desktop').classList.toggle('active', d === 'desktop');
  $('btn-tablet').classList.toggle('active', d === 'tablet');
}
const titles = { overview: 'Overview', design: 'Design Intent — Import Rev C', live: 'Live Points & Gateways', mapping: 'Mapping Workbench', field: 'Field Work', issues: 'Issues', records: 'Records & Ledger', settings: 'Team & Roles' };
function showScreen(id, el) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  $('screen-' + id).classList.add('active');
  document.querySelectorAll('.side-item').forEach(i => i.classList.remove('active'));
  (el || document.querySelector(`[data-screen=${id}]`)).classList.add('active');
  $('topbar-title').textContent = titles[id] || id;
  loadScreen(id);
}
function loadScreen(id) {
  ({ overview: loadOverview, design: loadDesignShell, live: loadLive, mapping: loadMapping,
     field: loadField, issues: loadIssues, records: loadRecords, settings: loadSettings }[id] || (() => {}))();
}
function tScreen(id) {
  document.querySelectorAll('.t-screen').forEach(s => { s.classList.remove('active'); s.style.display = 'none'; });
  const el = $('t-' + id);
  el.classList.add('active'); el.style.display = 'flex';
}
document.querySelectorAll('.t-screen').forEach(s => { if (!s.classList.contains('active')) s.style.display = 'none'; });

/* ---------- toast (kept from mock) ---------- */
let toastT;
function showToast(title, sub, danger) {
  const t = $('toast');
  $('toast-title').textContent = title;
  $('toast-sub').textContent = sub || '';
  const ic = $('toast-icon');
  ic.style.background = danger ? 'var(--danger-muted)' : 'var(--success-muted)';
  ic.style.color = danger ? 'var(--danger-text)' : 'var(--success-text)';
  t.classList.remove('show'); void t.offsetWidth; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 3400);
}

/* ---------- project / shell ---------- */
async function loadProject() {
  const p = await api('/api/project');
  S.project = p;
  const users = p.users || [];
  const tech = users.find(u => /tech/i.test(u.role)) || users[0];
  const mgr = users.find(u => /manager/i.test(u.role)) || users[0];
  if (tech) S.actor = tech.full_name;
  if (mgr) S.mgr = mgr.full_name;
  $('proj-name').innerHTML = esc(p.name) + ' <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 9l4-4 4 4M8 15l4 4 4-4"/></svg>';
  $('proj-meta').textContent = [p.site, p.org_name].filter(Boolean).join(' · ');
  $('topbar-crumb').textContent = p.name || 'project';
  $('device-info').textContent = [p.name, p.site, 'live'].filter(Boolean).join(' · ');
  if (mgr) {
    const ini = mgr.full_name.split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
    $('role-avatar').textContent = ini;
    $('role-label').textContent = prettyName(mgr.full_name) + ' — ' + prettyRole(mgr.role);
  }
  if (tech) $('t-user').textContent = tech.full_name + ' · ' + (tech.org || p.org_name || '');
}

/* ---------- overview / dashboard ---------- */
async function loadOverview() { await Promise.all([loadDashboard(), loadFeed()]); }

async function loadDashboard() {
  try {
    const d = await api('/api/dashboard');
    S.dash = d;
    renderStatCards(d); renderBurnup(d); renderDonut(d); renderSysbar(d); renderTech(d); renderFunnel(d);
    $('cnt-mapping').textContent = fmt((d.counts.suggested || 0) + (d.counts.proposed || 0));
    $('cnt-issues').textContent = fmt(d.counts.open_issues);
    const sh = $('sched-head'); if (sh && !S.filePicked) sh.textContent = `points_schedule_revC.xlsx — sheet “Mech Points” · ${fmt(d.counts.design_points)} rows`;
    const ct = $('committed-title'); if (ct) ct.textContent = `Committed schedule — Rev C · ${fmt(d.counts.design_points)} points${S.equip.length ? ' · ' + fmt(S.equip.length) + ' equipment' : ''}`;
  } catch (e) { apiErr('dashboard')(e); }
}

function renderStatCards(d) {
  const c = d.counts, total = c.design_points || 0;
  const pct = total ? Math.round(100 * c.verified / total) : 0;
  const mapped = total - (c.unmapped || 0);
  const rate = mapped ? Math.round(100 * (c.verified + c.proposed) / mapped) : 0;
  const a = S.statsDrawn ? '' : ' anim-in';  // animate first paint only, not every poll
  $('stat-grid').innerHTML = `
    <div class="stat-card${a}"><div class="stat-label">Design points</div><div class="stat-value tnum">${fmt(total)}</div><div class="stat-sub">Point schedule Rev C</div></div>
    <div class="stat-card${a && a + ' d1'}" style="--tile:var(--chart-verified)"><div class="stat-label">Verified</div><div class="stat-value tnum" style="color:var(--success-text)">${fmt(c.verified)}</div><div class="stat-sub">${pct}% of schedule</div></div>
    <div class="stat-card${a && a + ' d2'}" style="--tile:var(--chart-proposed)"><div class="stat-label">Awaiting test</div><div class="stat-value tnum">${fmt(c.proposed)}</div><div class="stat-sub">proposed &amp; assigned</div></div>
    <div class="stat-card${a && a + ' d3'}" style="--tile:var(--chart-failed)"><div class="stat-label">Failed / open</div><div class="stat-value tnum" style="color:var(--danger-text)">${fmt(c.open_issues)}</div><div class="stat-sub">${fmt(c.failed)} failed points</div></div>
    <div class="stat-card${a && a + ' d4'}" style="--tile:var(--chart-suggested)"><div class="stat-label">Auto-match rate</div><div class="stat-value tnum">${rate}<small style="font-size:14px;color:var(--text-muted)">%</small></div><div class="stat-sub">accepted of mapped · ${fmt(c.suggested)} pending review</div></div>`;
  S.statsDrawn = true;
}

function renderBurnup(d) {
  const svg = $('burnup');
  const data = (d.burnup || []).slice();
  const X0 = 40, X1 = 552, Y0 = 140, Y1 = 10;
  const maxV = Math.max(d.counts.design_points || 0, ...data.map(p => Math.max(p.verified || 0, p.proposed || 0)), 1);
  const niceMax = Math.ceil(maxV / 100) * 100 || 1;
  const x = i => data.length > 1 ? X0 + (X1 - X0) * i / (data.length - 1) : X1;
  const y = v => Y0 - (Y0 - Y1) * Math.min(v, niceMax) / niceMax;
  const grid = `<g stroke="var(--border-default)" stroke-width="1">
    <line x1="${X0}" y1="${Y1}" x2="${X0}" y2="${Y0}"/><line x1="${X0}" y1="${Y0}" x2="${X1}" y2="${Y0}"/>
    <line x1="${X0}" y1="${(Y0 + Y1) / 2}" x2="${X1}" y2="${(Y0 + Y1) / 2}" stroke-dasharray="2 4" opacity=".5"/>
    <line x1="${X0}" y1="${Y1}" x2="${X1}" y2="${Y1}" stroke-dasharray="2 4" opacity=".5"/></g>`;
  const kfmt = v => v >= 1000 ? (v / 1000).toFixed(v % 1000 ? 1 : 0) + 'k' : String(v);
  let labels = `<g fill="var(--text-faint)" font-size="8.5" font-family="IBM Plex Mono">
    <text x="34" y="143" text-anchor="end">0</text><text x="34" y="78" text-anchor="end">${kfmt(Math.round(niceMax / 2))}</text><text x="34" y="14" text-anchor="end">${kfmt(niceMax)}</text>`;
  const dl = i => {
    const raw = data[i].date;
    const dt = new Date(raw);
    return isNaN(dt) ? String(raw) : dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  };
  if (data.length) {
    const li = data.length - 1;
    labels += `<text x="${x(0)}" y="154" text-anchor="middle">${dl(0)}</text>`;
    if (li > 1) labels += `<text x="${x(Math.floor(li / 2))}" y="154" text-anchor="middle">${dl(Math.floor(li / 2))}</text>`;
    if (li > 0) labels += `<text x="${X1}" y="154" text-anchor="end">${dl(li)}</text>`;
  }
  labels += '</g>';
  let target = '';
  if (d.target_per_day && data.length) {
    target = `<path d="M${X0} ${Y0} L${X1} ${y(d.target_per_day * data.length)}" stroke="var(--text-faint)" stroke-width="1.2" stroke-dasharray="4 4" fill="none"/>`;
  }
  let proposed = '', line = '', endDot = '';
  if (data.length) {
    if (data.some(p => p.proposed != null)) {
      proposed = `<polyline points="${data.map((p, i) => `${x(i).toFixed(1)},${y(p.proposed || 0).toFixed(1)}`).join(' ')}" stroke="var(--chart-proposed)" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    const pts = data.map((p, i) => `${x(i).toFixed(1)},${y(p.verified).toFixed(1)}`).join(' ');
    line = `<polyline points="${pts}" stroke="var(--chart-verified)" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
    const li = data.length - 1, last = data[li].verified;
    endDot = `<circle cx="${x(li)}" cy="${y(last)}" r="3.5" fill="var(--chart-verified)" stroke="var(--bg-elevated)" stroke-width="2"/>
      <g font-family="IBM Plex Mono" font-size="9" font-weight="600"><text x="${Math.min(x(li) + 8, X1 - 26)}" y="${y(last) + 3}" fill="var(--text-secondary)">${fmt(last)}</text></g>`;
  }
  svg.innerHTML = grid + labels + target + proposed + line + endDot;
}

function renderDonut(d) {
  const c = d.counts;
  const C = 2 * Math.PI * 50; // 314.159
  const segs = [
    ['Verified', c.verified, 'var(--chart-verified)'],
    ['Suggested', c.suggested, 'var(--chart-suggested)'],
    ['Proposed', c.proposed, 'var(--chart-proposed)'],
    ['Failed', c.failed, 'var(--chart-failed)'],
    ['Unmapped', c.unmapped, 'var(--chart-track)'],
  ];
  const total = segs.reduce((a, s) => a + (s[1] || 0), 0) || 1;
  let off = 0, circles = `<circle cx="64" cy="64" r="50" fill="none" stroke="var(--chart-track)" stroke-width="13"/>`;
  segs.forEach((s, i) => {
    const arc = C * (s[1] || 0) / total;
    if (arc <= 0) return;
    const len = Math.max(arc - 2, 0.5); // 2px inter-segment gap, like the mock
    const anim = (i === 0 && !S.donutDrawn) ? ' style="animation:ringDraw 1s var(--ease-out)"' : '';
    circles += `<circle cx="64" cy="64" r="50" fill="none" stroke="${s[2]}" stroke-width="13" stroke-dasharray="${len.toFixed(1)} ${C.toFixed(1)}" stroke-dashoffset="${(-off).toFixed(1)}"${i === 0 ? ' stroke-linecap="butt"' + anim : ''} transform="rotate(-90 64 64)"/>`;
    off += arc;
  });
  S.donutDrawn = true;
  const pct = Math.round(100 * (c.verified || 0) / total);
  const svg = `<svg width="128" height="128" viewBox="0 0 128 128">${circles}
    <text x="64" y="60" text-anchor="middle" fill="var(--text-primary)" font-size="21" font-weight="700" font-family="Barlow Semi Condensed">${pct}%</text>
    <text x="64" y="75" text-anchor="middle" fill="var(--text-muted)" font-size="8.5" font-family="IBM Plex Sans" letter-spacing=".5">VERIFIED</text></svg>`;
  const legend = `<div class="donut-legend">` + segs.map(s =>
    `<div class="dl-row"><i style="background:${s[2]}"></i><span class="lbl">${s[0]}</span><span class="val tnum">${fmt(s[1])}</span><span class="pct">${(100 * (s[1] || 0) / total).toFixed(1)}%</span></div>`
  ).join('') + `</div>`;
  $('donut-row').innerHTML = svg + legend;
}

function renderSysbar(d) {
  $('sysbar').innerHTML = (d.by_system || []).map(s => {
    const pctv = s.total ? 100 * (s.verified || 0) / s.total : 0;
    const pctp = s.total ? 100 * (s.proposed || 0) / s.total : 0;
    return `<div class="row"><span class="lbl">${esc(s.system)}</span><div class="track"><span class="seg" style="width:${pctv.toFixed(1)}%;background:var(--chart-verified)"></span><span class="seg" style="width:${pctp.toFixed(1)}%;background:var(--chart-proposed)"></span></div><span class="val tnum">${fmt(s.verified)} / ${fmt(s.total)}</span></div>`;
  }).join('') || '<div style="font-size:11px;color:var(--text-faint)">no systems yet</div>';
}

function renderTech(d) {
  const ts = d.technicians || [];
  const max = Math.max(...ts.map(t => t.verified_count), 1);
  $('techbar').innerHTML = ts.map(t =>
    `<div class="row"><span class="lbl">${esc(prettyName(t.name))}</span><div class="track" style="height:10px"><span class="seg" style="width:${(100 * t.verified_count / max).toFixed(1)}%;background:var(--chart-verified)"></span></div><span class="val tnum">${fmt(t.verified_count)} pts</span></div>`
  ).join('') || '<div style="font-size:11px;color:var(--text-faint)">no field activity yet</div>';
}

async function loadFeed() {
  try {
    const L = await api('/api/ledger');
    S.ledger = L.slice().sort((a, b) => b.ledger_seq - a.ledger_seq);
    $('activity-feed').innerHTML = S.ledger.slice(0, 6).map(feedItem).join('') ||
      '<div style="font-size:11px;color:var(--text-faint)">ledger empty</div>';
  } catch (e) { apiErr('ledger')(e); }
}
const FEED_STYLE = {
  pass: ['var(--success-muted)', 'var(--success-text)', '<path d="M20 6L9 17l-5-5"/>'],
  fail: ['var(--danger-muted)', 'var(--danger-text)', '<path d="M18 6L6 18M6 6l12 12"/>'],
  mapping: ['var(--accent-muted)', 'var(--accent-hover)', '<path d="M7 12h10M13 6l6 6-6 6"/>'],
  issue: ['var(--info-muted)', 'var(--info-text)', '<path d="M21 12a9 9 0 11-6.2-8.56"/><path d="M21 3v6h-6"/>'],
  _default: ['var(--bg-active)', 'var(--text-secondary)', '<path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/>'],
};
function feedStyle(e) {
  const k = e.event_kind || '', s = (e.summary || '').toLowerCase();
  if (k === 'verify_pass' || (k === 'verification' && !/fail/.test(s))) return FEED_STYLE.pass;
  if (k === 'verify_fail' || (k === 'verification' && /fail/.test(s))) return FEED_STYLE.fail;
  if (k.indexOf('mapping_approved') === 0 || /approv/.test(s)) return FEED_STYLE.mapping;
  if (k === 'issue_transition' || k === 'issue_opened' || /retest/.test(s)) return FEED_STYLE.issue;
  return FEED_STYLE._default;
}
function feedItem(e) {
  const st = feedStyle(e);
  return `<div class="feed-item"><div class="feed-ico" style="background:${st[0]};color:${st[1]}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">${st[2]}</svg></div><div class="feed-body">${esc(e.summary)}<div class="hash-line">#${fmt(e.ledger_seq)} · chain ${shortHash(e.chain_sha256)} · ${utcTime(e.created_at)}</div></div><span class="feed-time">${timeAgo(e.created_at)}</span></div>`;
}

/* ---------- design screen (import wizard + committed schedule browser) ---------- */
function loadDesignShell() {
  if (S.dash) {
    $('sched-head').textContent && (S.filePicked || ($('sched-head').textContent = `points_schedule_revC.xlsx — sheet “Mech Points” · ${fmt(S.dash.counts.design_points)} rows`));
    loadDashboard();
  } else loadDashboard();
  if (S.committedOpen) loadDesign();
}
function toggleCommitted() {
  S.committedOpen = !S.committedOpen;
  $('committed-body').style.display = S.committedOpen ? 'block' : 'none';
  $('committed-action').textContent = S.committedOpen ? 'Collapse' : 'Expand';
  if (S.committedOpen && !S.equip.length) loadDesign();
}
function revalidate() { showToast('Validation re-run complete', '2 errors remaining — commit still blocked'); }
document.addEventListener('change', e => {
  if (e.target.id !== 'sched-file' || !e.target.files.length) return;
  const f = e.target.files[0];
  S.filePicked = true;
  const setHead = rows => { $('sched-head').textContent = `${f.name} — sheet “Mech Points” · ${rows}`; };
  if (/\.csv$/i.test(f.name)) {
    const rd = new FileReader();
    rd.onload = () => {
      const lines = String(rd.result).split(/\r?\n/).filter(l => l.trim()).length;
      setHead(fmt(Math.max(0, lines - 1)) + ' rows');
      showToast('File loaded', `${f.name} · ${fmt(Math.max(0, lines - 1))} data rows · columns auto-detected`);
    };
    rd.readAsText(f);
  } else {
    setHead('… rows');
    showToast('File loaded', `${f.name} · parsed server-side in the full product`);
  }
  e.target.value = '';
});

async function loadDesign() {
  try {
    const eq = await api('/api/equipment');
    S.equip = eq;
    $('equip-count').textContent = fmt(eq.length) + ' equip';
    if (S.dash) $('committed-title').textContent = `Committed schedule — Rev C · ${fmt(S.dash.counts.design_points)} points · ${fmt(eq.length)} equipment`;
    $('equip-list').innerHTML = eq.map(e => {
      const c = e.counts || {};
      return `<div class="wb-item${S.equipSel === e.equipment_id ? ' sel' : ''}" onclick="selectEquip(${e.equipment_id})">
        <div class="l1"><span class="nm">${esc(e.tag)}</span><span class="tag verified">${fmt(c.verified)}/${fmt(c.total)}</span></div>
        <div class="l2">${esc(e.equipment_type || '')} · ${esc(e.system || '')} · ${esc(e.location_path || '')}</div></div>`;
    }).join('') || '<div style="padding:12px;font-size:11px;color:var(--text-faint)">no equipment</div>';
    if (eq.length && S.equipSel == null) selectEquip(eq[0].equipment_id);
    else if (S.equipSel != null) loadDesignPoints(S.equipSel);
  } catch (e) { apiErr('equipment')(e); }
}
function selectEquip(id) {
  S.equipSel = id;
  document.querySelectorAll('#equip-list .wb-item').forEach(i => i.classList.remove('sel'));
  const idx = S.equip.findIndex(e => e.equipment_id === id);
  const el = document.querySelectorAll('#equip-list .wb-item')[idx];
  if (el) el.classList.add('sel');
  loadDesignPoints(id);
}
const STATE_TAG = s => ['verified', 'suggested', 'proposed', 'failed', 'unmapped'].includes(s) ? s : 'neutral';
async function loadDesignPoints(equipId) {
  try {
    const eq = S.equip.find(e => e.equipment_id === equipId);
    const pts = await api('/api/design-points?equipment_id=' + equipId);
    pts.forEach(p => { S.dpDesc[p.name] = p.description; });
    $('dp-head').textContent = (eq ? eq.tag : '') + ' · design points';
    $('dp-count').textContent = fmt(pts.length) + ' points';
    $('dp-tbody').innerHTML = pts.map(p =>
      `<tr><td class="pt-name">${esc(p.name)}</td>
       <td style="color:var(--text-secondary)">${esc(p.description || '—')}</td>
       <td>${esc(p.expected_type || '—')}</td><td>${esc(p.expected_units || '—')}</td>
       <td class="mono" style="font-size:11px">${p.live_point ? esc(p.live_point.raw_name) : '<span style="color:var(--text-faint)">—</span>'}</td>
       <td><span class="tag ${STATE_TAG(p.state)}">${esc(p.state)}</span>${p.state === 'suggested' && p.confidence != null ? ` <span class="pt-name" style="font-size:9.5px">${Number(p.confidence).toFixed(2)}</span>` : ''}</td></tr>`
    ).join('') || '<tr><td colspan="6" style="color:var(--text-faint)">no design points</td></tr>';
  } catch (e) { apiErr('design-points')(e); }
}

/* ---------- live / gateway screen ---------- */
async function loadLive() {
  try {
    const [gw, pts] = await Promise.all([api('/api/gateways'), api('/api/live-points')]);
    S.gateways = gw;
    renderGateways(gw);
    renderLiveRows(pts);
    const totalPts = gw.reduce((a, g) => a + (g.point_count || 0), 0);
    $('cnt-live').textContent = fmt(totalPts || pts.length);
    $('live-count-tag').textContent = fmt(pts.length) + ' of ' + fmt(totalPts || pts.length);
    const g0 = gw.find(g => g.status === 'online') || gw[0];
    $('live-head').textContent = g0 ? 'Discovered points — ' + g0.label : 'Discovered points';
    if (g0) {
      $('gw-pill-row').innerHTML = `<span class="dot" style="${g0.status !== 'online' ? 'background:var(--warning);animation:none' : ''}"></span>${esc(g0.label)} · ${esc(g0.status)}`;
      $('gw-pill-sub').textContent = `${fmt(g0.point_count)} pts · hb ${timeAgo(g0.last_heartbeat)} ago · q:${g0.queue_depth ?? 0}`;
    }
  } catch (e) { apiErr('live')(e); }
}
function renderGateways(gw) {
  $('gw-grid').innerHTML = gw.map((g, i) => {
    const dCls = i ? ' d' + Math.min(i, 6) : '';
    if (g.status === 'online') {
      return `<div class="card card-pad gw-card anim-in${dCls}">
        <div class="top"><span class="nm"><span style="width:7px;height:7px;border-radius:50%;background:var(--success);display:inline-block;animation:pulse 2s infinite"></span>${esc(g.label)}</span><span class="tag verified">online</span></div>
        <div class="gw-stat"><span>OT segment</span><b>${esc(g.ot_segment || '—')}</b></div>
        <div class="gw-stat"><span>Devices / points</span><b>${fmt(g.device_count)} / ${fmt(g.point_count)}</b></div>
        <div class="gw-stat"><span>Uplink</span><b>MQTT·TLS1.3 out-only</b></div>
        <div class="gw-stat"><span>NTP · clock</span><b>${esc(g.ntp_status || '—')}</b></div>
        <div class="gw-stat"><span>Store-and-fwd queue</span><b>${fmt(g.queue_depth)} msgs</b></div>
        <div class="gw-stat"><span>Version</span><b>${esc(g.sw_version || '—')}</b></div>
      </div>`;
    }
    if (g.status === 'discovering') {
      return `<div class="card card-pad gw-card anim-in${dCls}">
        <div class="top"><span class="nm"><span style="width:7px;height:7px;border-radius:50%;background:var(--warning);display:inline-block"></span>${esc(g.label)}</span><span class="tag suggested">discovering</span></div>
        <div style="font-size:11px;color:var(--text-secondary)">Sweep in progress · ${esc(g.ot_segment || 'OT segment')}</div>
        <div class="disc-bar"><div class="disc-fill"></div><div class="disc-scan"></div><div class="disc-txt">Who-Is sweep · ${fmt(g.device_count)} devices · ${fmt(g.point_count)} objects</div></div>
        <div style="font-size:10.5px;color:var(--text-faint);line-height:1.5">Rate-limited · operator-initiated · reads only</div>
        <div style="margin-top:10px"><button class="btn ghost sm" onclick="showToast('Discovery paused','${esc(g.label)} · sweep checkpointed')">Pause sweep</button></div>
      </div>`;
    }
    return `<div class="card card-pad gw-card anim-in${dCls}">
      <div class="top"><span class="nm"><span style="width:7px;height:7px;border-radius:50%;background:var(--text-faint);display:inline-block"></span>${esc(g.label)}</span><span class="tag unmapped">${esc(g.status || 'unclaimed')}</span></div>
      <div style="font-size:11.5px;color:var(--text-secondary);line-height:1.5;margin-bottom:10px">Appliance shipped · awaiting claim on site.<br>One-time claim code:</div>
      <div style="font-family:var(--font-mono);font-size:16px;font-weight:600;letter-spacing:3px;background:var(--bg-overlay);border:1px dashed var(--border-strong);border-radius:8px;padding:10px;text-align:center">${esc(g.label)}</div>
      <div style="font-size:10px;color:var(--text-faint);margin-top:8px">Cert issued on claim · revocable</div>
    </div>`;
  }).join('') || '<div style="font-size:11px;color:var(--text-faint)">no gateways claimed</div>';
}
function qualityTag(q) {
  if (q === 'good') return '<span class="tag verified">good</span>';
  if (!q) return '<span class="tag unmapped">—</span>';
  return `<span class="tag ${q === 'missing' ? 'unmapped' : 'suggested'}">${esc(q)}</span>`;
}
function renderLiveRows(pts) {
  $('live-tbody').innerHTML = pts.map(p => {
    const lv = p.last_value || {};
    S.liveById[p.live_point_id] = { value: lv.value, quality: lv.quality, atMs: lv.at ? new Date(lv.at).getTime() : Date.now() };
    return `<tr>
      <td class="mono" style="font-size:11px">${esc(p.device_instance)} · ${esc([p.vendor, p.model].filter(Boolean).join(' ') || 'device')}</td>
      <td class="mono" style="font-size:11px">${esc(p.object_ref)}</td>
      <td class="pt-name">${esc(p.raw_name)}</td>
      <td style="color:${p.raw_description ? 'var(--text-secondary)' : 'var(--text-faint)'}">${esc(p.raw_description || '—')}</td>
      <td>${esc(p.normalized_units || '—')}</td>
      <td class="tnum mono" style="font-size:11px" data-lp="${p.live_point_id}">${fmtVal(lv.value)}</td>
      <td data-lq="${p.live_point_id}">${qualityTag(lv.quality)}</td>
      <td>${p.mapped_to ? `<span class="tag verified">✓ ${esc(p.mapped_to)}</span>` : '<span class="tag unmapped">unmapped</span>'}</td></tr>`;
  }).join('') || '<tr><td colspan="8" style="color:var(--text-faint)">no points match</td></tr>';
}
let liveSearchT;
document.addEventListener('input', e => {
  if (e.target.id !== 'live-search') return;
  clearTimeout(liveSearchT);
  liveSearchT = setTimeout(async () => {
    try { renderLiveRows(await api('/api/live-points?query=' + encodeURIComponent(e.target.value.trim()))); }
    catch (err) { apiErr('live-search')(err); }
  }, 250);
});

/* ---------- mapping workbench ---------- */
function renderFunnel(d) {
  const c = (d || S.dash || { counts: {} }).counts;
  $('funnel-tags').innerHTML =
    `<span class="tag unmapped">${fmt(c.unmapped)} unmapped</span><span class="tag suggested">${fmt(c.suggested)} suggested</span><span class="tag proposed">${fmt(c.proposed)} proposed</span><span class="tag verified">${fmt(c.verified)} verified</span>`;
}
const tierOf = c => c >= 0.85 ? 'high' : c >= 0.6 ? 'med' : 'low';
const TIER_TAG = { high: 'proposed', med: 'suggested', low: 'unmapped' };
const TIER_LBL = { high: 'high tier', med: 'medium tier', low: 'low tier' };
const TIER_RING = { high: 'var(--chart-verified)', med: 'var(--chart-suggested)', low: 'var(--text-faint)' };
const OBJ_TYPE = { AI: 'analog-input', AO: 'analog-output', AV: 'analog-value', BI: 'binary-input', BO: 'binary-output', BV: 'binary-value', MSV: 'multi-state-value' };
const objTypeOf = ref => OBJ_TYPE[String(ref || '').split('-')[0].toUpperCase()] || String(ref || '—');

async function loadMapping() {
  try {
    const [m, pts] = await Promise.all([api('/api/mappings?state=suggested'), api('/api/live-points')]);
    S.mappings = m;
    S.lpMap = {};
    pts.forEach(p => S.lpMap[p.live_point_id] = p);
    if (S.dash) renderFunnel(S.dash);
    $('wb-open-count').textContent = fmt(m.length) + ' open';
    renderWbList();
    if (m.length) selectWb(Math.min(Math.max(S.wbIdx, 0), m.length - 1));
    else { S.wbIdx = -1; S.wbLiveLp = null; $('wb-detail').innerHTML = '<div style="font-size:11.5px;color:var(--text-faint)">Queue clear — no suggestions awaiting review.</div>'; $('cand-list').innerHTML = ''; $('cand-count').textContent = ''; $('wb-tier-tag').textContent = ''; $('wb-detail-head').textContent = 'Match review'; }
  } catch (e) { apiErr('mappings')(e); }
}
function renderWbList() {
  $('design-list').innerHTML = S.mappings.map((m, i) => {
    const dp = m.design_point || {};
    const conf = m.confidence ?? 0, tier = tierOf(conf);
    return `<div class="wb-item${i === S.wbIdx ? ' sel' : ''}" onclick="selectWb(${i})">
      <div class="l1"><span class="nm">${esc(dp.name || '—')}</span><span class="tag ${TIER_TAG[tier]}">${tier === 'low' ? 'low' : conf.toFixed(2)}</span></div>
      <div class="l2">${esc([dp.description, dp.expected_type, dp.expected_units].filter(Boolean).join(' · '))}</div></div>`;
  }).join('');
}
function selectWb(i) {
  if (!S.mappings.length) return;
  S.wbIdx = Math.min(Math.max(i, 0), S.mappings.length - 1);
  renderWbList();
  renderWbDetail(S.mappings[S.wbIdx], S.wbIdx);
}
function factorRow(lbl, v) {
  const pct = Math.round(100 * (v ?? 0));
  return `<div class="factor"><span class="f-lbl">${lbl}</span><div class="track"><i style="width:${pct}%"></i></div><span class="f-val">${(v ?? 0).toFixed(2)}</span></div>`;
}
function renderWbDetail(m, idx) {
  const dp = m.design_point || {}, lp = m.live_point || {};
  const conf = m.confidence ?? 0, tier = tierOf(conf);
  const C = 2 * Math.PI * 26; // 163.36
  const lv = lp.last_value || (S.liveById[lp.live_point_id] || {});
  const lvAt = lv.at ? new Date(lv.at).getTime() : (S.liveById[lp.live_point_id] || {}).atMs;
  S.wbLiveLp = lp.live_point_id || null;
  $('wb-detail-head').textContent = `Match review — ${idx + 1} of ${S.mappings.length}`;
  const tt = $('wb-tier-tag'); tt.className = 'tag ' + TIER_TAG[tier]; tt.textContent = TIER_LBL[tier];
  const sb = m.score_breakdown || {};
  const devTxt = [`Dev ${lp.device_instance ?? '—'}`, lp.vendor ? `(${[lp.vendor, lp.model].filter(Boolean).join(' ')})` : '', `· ${lp.object_ref || '—'}`, lv.value != null ? `· last ${fmtVal(lv.value)} ${lp.normalized_units || dp.expected_units || ''}` : '', lv.quality ? `· quality ${lv.quality}` : ''].filter(Boolean).join(' ');
  $('wb-detail').innerHTML = `
    <div class="match-vs">
      <div class="match-side">
        <div class="cap">Design intent</div>
        <div class="big">${esc(dp.name || '—')}</div>
        <div class="desc">${esc(dp.description || '')}</div>
        <div class="meta"><span class="tag neutral">${esc(dp.expected_type || '—')}</span><span class="tag neutral">${esc(dp.expected_units || '—')}</span><span class="tag neutral">${esc(dp.equipment_tag || '')}</span></div>
      </div>
      <div class="match-mid">
        <div class="conf-ring">
          <svg width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="26" fill="none" stroke="var(--bg-hover)" stroke-width="5"/><circle cx="32" cy="32" r="26" fill="none" stroke="${TIER_RING[tier]}" stroke-width="5" stroke-dasharray="${(conf * C).toFixed(1)} ${C.toFixed(1)}" stroke-linecap="round" transform="rotate(-90 32 32)"/></svg>
          <span class="num">${conf.toFixed(2)}</span>
        </div>
        <span style="font-size:9px;color:var(--text-faint);text-transform:uppercase;letter-spacing:.8px;font-weight:600">${esc(m.suggested_by || 'engine')}</span>
      </div>
      <div class="match-side" style="border-color:rgba(31,182,206,.35)">
        <div class="cap">Live point${S.gateways[0] ? ' · ' + esc(S.gateways[0].label) : ''}</div>
        <div class="big">${esc(lp.raw_name || '—')}</div>
        <div class="desc">${esc(devTxt)}</div>
        <div class="meta"><span class="tag neutral">${esc(objTypeOf(lp.object_ref))}</span><span class="tag neutral">${esc(lp.normalized_units || '—')}</span><span class="tag verified" id="wb-live-chip" data-at="${lvAt || ''}">live ${lvAt ? timeAgo(lvAt) + ' ago' : 'now'}</span></div>
      </div>
    </div>
    <div style="margin-bottom:4px">
      <div class="cap" style="font-size:9.5px;text-transform:uppercase;letter-spacing:.8px;color:var(--text-faint);font-weight:600;margin-bottom:8px">Why this match — factor breakdown</div>
      ${factorRow('Token similarity', sb.token_sim)}
      ${factorRow(`Units agree${dp.expected_units && lp.normalized_units ? ` · ${esc(dp.expected_units)} = ${esc(lp.normalized_units)}` : ''}`, sb.unit_match)}
      ${factorRow(`Type agree${dp.expected_type ? ` · ${esc(dp.expected_type)} = ${esc(objTypeOf(lp.object_ref))}` : ''}`, sb.type_match)}
      ${factorRow('Device locality', sb.device_locality)}
    </div>
    <div class="wb-actions">
      <button class="btn success" onclick="approveMapping()">✓ Approve <span class="kbd" style="background:rgba(0,0,0,.25);border-color:rgba(0,0,0,.3);color:#dcfce7">A</span></button>
      <button class="btn ghost" onclick="rejectMapping()">Reject <span class="kbd">R</span></button>
      <span class="device-spacer"></span>
      <span style="font-size:10.5px;color:var(--text-faint)">approving as <b style="color:var(--text-secondary)">${esc(prettyName(S.mgr))}</b> · recorded to ledger</span>
    </div>`;
  const cands = (m.candidates || []).slice(0, 3);
  $('cand-count').textContent = 'top ' + cands.length;
  $('cand-list').innerHTML = cands.map((c, i) => {
    const p = S.lpMap[c.live_point_id] || {};
    const plv = p.last_value || {};
    const sub = [p.device_instance != null ? `Dev ${p.device_instance}` : '', p.object_ref || '', p.normalized_units || '', plv.value != null ? fmtVal(plv.value) : ''].filter(Boolean).join(' · ');
    return `<div class="cand${i === 0 ? ' top' : ''}" onclick="assignCandidate(${c.live_point_id})">
      <div class="l1"><span class="nm pt-name">${esc(c.raw_name)}</span><span class="score" style="color:${i === 0 ? 'var(--warning-text)' : 'var(--text-muted)'}">${(c.confidence ?? 0).toFixed(2)}</span></div>
      <div class="l2" style="font-size:10px;color:var(--text-muted);margin-top:2px">${esc(sub || 'click to map this point instead')}</div></div>`;
  }).join('') || '<div style="font-size:11px;color:var(--text-faint);padding:4px 2px">no candidates</div>';
}
async function wbPost(path, body, okTitle, okSub, danger) {
  const m = S.mappings[S.wbIdx];
  if (!m) return;
  try {
    await api('/api/mappings/' + m.mapping_id + path, { method: 'POST', body: JSON.stringify(body || {}) });
    showToast(okTitle, okSub, danger);
    S.mappings.splice(S.wbIdx, 1);
    $('wb-open-count').textContent = fmt(S.mappings.length) + ' open';
    if (S.mappings.length) selectWb(S.wbIdx);
    else { S.wbIdx = -1; S.wbLiveLp = null; renderWbList(); $('wb-detail').innerHTML = '<div style="font-size:11.5px;color:var(--text-faint)">Queue clear — no suggestions awaiting review.</div>'; $('cand-list').innerHTML = ''; $('cand-count').textContent = ''; }
    loadDashboard(); loadFeed();
  } catch (e) { apiErr('mapping action')(e); }
}
function approveMapping() {
  const m = S.mappings[S.wbIdx]; if (!m) return;
  wbPost('/approve', {}, 'Mapping approved → proposed', `${(m.design_point || {}).name} ↔ ${(m.live_point || {}).raw_name}`);
}
function rejectMapping() {
  const m = S.mappings[S.wbIdx]; if (!m) return;
  wbPost('/reject', { reason: 'rejected by Cx manager' }, 'Suggestion rejected', 'captured as training label · next candidate shown', true);
}
function assignCandidate(livePointId) {
  const m = S.mappings[S.wbIdx]; if (!m) return;
  wbPost('/assign', { live_point_id: livePointId }, 'Manual override mapped → proposed', `${(m.design_point || {}).name} · ledger-logged override`);
}
async function bulkApprove() {
  try {
    const hi = await api('/api/mappings?state=suggested&tier=high');
    if (!hi.length) return showToast('Nothing to bulk-approve', 'no high-confidence (≥.85) suggestions');
    let ok = 0;
    for (const m of hi) {
      try { await api('/api/mappings/' + m.mapping_id + '/approve', { method: 'POST', body: '{}' }); ok++; }
      catch (e) { console.error('bulk approve', e); }
    }
    showToast(`${ok} high-confidence matches approved`, 'logged to ledger');
    loadMapping(); loadDashboard(); loadFeed();
  } catch (e) { apiErr('bulk approve')(e); }
}
/* fuzzy search all live points → manual override */
let candSearchT;
document.addEventListener('input', e => {
  if (e.target.id !== 'cand-search') return;
  clearTimeout(candSearchT);
  candSearchT = setTimeout(async () => {
    const q = e.target.value.trim(), box = $('cand-search-results');
    if (!q) { box.innerHTML = ''; return; }
    try {
      const pts = await api('/api/live-points?query=' + encodeURIComponent(q));
      box.innerHTML = pts.slice(0, 5).map(p =>
        `<div class="cand" onclick="assignCandidate(${p.live_point_id})" style="margin-top:5px">
          <div class="l1"><span class="nm pt-name">${esc(p.raw_name)}</span></div>
          <div class="l2" style="font-size:10px;color:var(--text-muted);margin-top:2px">Dev ${esc(p.device_instance)} · ${esc(p.object_ref)} · ${esc(p.normalized_units || '—')}</div></div>`
      ).join('') || '<div style="font-size:10px;color:var(--text-faint);margin-top:6px">no live points match</div>';
    } catch (err) { apiErr('cand search')(err); }
  }, 300);
});
/* keyboard shortcuts on workbench */
document.addEventListener('keydown', e => {
  if (!$('screen-mapping').classList.contains('active')) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.key === 'j' || e.key === 'J') selectWb(S.wbIdx + 1);
  if (e.key === 'k' || e.key === 'K') selectWb(S.wbIdx - 1);
  if (e.key === 'a' || e.key === 'A') approveMapping();
  if (e.key === 'r' || e.key === 'R') rejectMapping();
});

/* ---------- field work ---------- */
const PKG_TAG = s => ({ in_progress: ['intest', 'in progress'], queued: ['neutral', 'queued'], complete: ['verified', 'complete'], signed: ['verified', '✓ signed'] }[s] || ['neutral', s || '—']);
async function loadField() {
  try {
    const pkgs = await api('/api/work-packages');
    S.packages = pkgs;
    $('pkg-tbody').innerHTML = pkgs.map(p => {
      const [cls, lbl] = PKG_TAG(p.status);
      const pct = p.total ? 100 * p.done / p.total : 0;
      const done = p.status === 'complete' || p.status === 'signed';
      return `<tr><td><b>${esc(p.name)}</b><div style="font-size:10px;color:var(--text-faint)">${esc(p.scope_line || 'package #' + p.package_id)}</div></td>
        <td>${esc(p.assignee || '—')}</td><td class="tnum">${fmt(p.total)} pts</td>
        <td style="min-width:130px"><div class="progress"><i style="width:${pct.toFixed(1)}%;background:var(--chart-verified)"></i></div><div style="font-size:10px;color:${done ? 'var(--success-text)' : 'var(--text-muted)'};margin-top:3px" class="tnum">${done ? 'complete · signed off' : fmt(p.done) + ' / ' + fmt(p.total) + (p.failed ? ' · ' + fmt(p.failed) + ' failed' : '')}</div></td>
        <td>${p.due_date ? fmtDay(p.due_date) : '—'}</td>
        <td><span class="tag ${cls}">${lbl}</span></td></tr>`;
    }).join('') || '<tr><td colspan="6" style="color:var(--text-faint)">no work packages</td></tr>';
    const q = getQueue().length;
    $('offline-count').textContent = fmt(q);
    $('offline-sub').textContent = q ? 'queued locally · syncs when online' : 'all synced · 0 lost / 0 dupes';
    $('queue-count-inline').textContent = fmt(q);
  } catch (e) { apiErr('work-packages')(e); }
}

/* ---------- issues ---------- */
const ISS_TAG = s => ({ open: 'failed', acknowledged: 'suggested', ready_for_retest: 'proposed', closed: 'verified' }[s] || 'neutral');
const issueNum = i => typeof i.issue_number === 'number' ? i.issue_number : (parseInt(String(i.issue_number).replace(/\D/g, ''), 10) || i.issue_number);
async function loadIssues() {
  try {
    const [iss, eq] = await Promise.all([api('/api/issues'), S.equip.length ? Promise.resolve(S.equip) : api('/api/equipment')]);
    S.equip = eq;
    const locByTag = {};
    eq.forEach(e => locByTag[e.tag] = e.location_path);
    if (!Object.keys(S.dpDesc).length) {
      try { (await api('/api/design-points')).forEach(p => { S.dpDesc[p.name] = p.description; }); } catch { /* optional */ }
    }
    S.issues = iss;
    $('issues-head').textContent = 'Open issues — ' + fmt(iss.length);
    const by = {};
    iss.forEach(i => by[i.state] = (by[i.state] || 0) + 1);
    $('issues-state-tags').innerHTML = Object.entries(by).map(([k, v]) => `<span class="tag ${ISS_TAG(k)}">${v} ${esc(k.replace(/_/g, ' '))}</span>`).join('');
    const csvMeta = $('issues-csv-meta'); if (csvMeta) csvMeta.textContent = fmt(iss.length) + ' rows · live from /api/issues';
    $('issues-tbody').innerHTML = iss.map(i => {
      const desc = S.dpDesc[i.point_name] || i.point_name;
      return `<tr onclick="selectIssue(${i.issue_id})"${S.issueSel === i.issue_id ? ' style="background:var(--accent-subtle)"' : ''}>
        <td class="tnum">${esc(issueNum(i))}</td>
        <td><span class="pt-name">${esc(i.equipment_tag)} · ${esc(desc)}</span><div style="font-size:10px;color:var(--text-faint)">${esc(locByTag[i.equipment_tag] || '')}</div></td>
        <td style="color:var(--text-secondary)">${esc(i.failure_reason || '—')}</td>
        <td>${esc(prettyName(i.assignee))}</td>
        <td class="tnum"${(i.age_hours || 0) > 48 ? ' style="color:var(--danger-text)"' : ''}>${i.age_hours < 1 ? Math.round((i.age_hours || 0) * 60) + 'm' : Math.round(i.age_hours) + 'h'}</td>
        <td><span class="tag ${ISS_TAG(i.state)}">${esc(i.state.replace(/_/g, ' '))}</span></td></tr>`;
    }).join('') || '<tr><td colspan="6" style="color:var(--text-faint)">no open issues</td></tr>';
    if (iss.length && S.issueSel == null) selectIssue(iss[0].issue_id);
    else if (S.issueSel != null) renderIssueDetail(S.issues.find(i => i.issue_id === S.issueSel));
    else $('issue-detail').innerHTML = '<div style="font-size:11.5px;color:var(--text-faint)">Select an issue.</div>';
  } catch (e) { apiErr('issues')(e); }
}
function selectIssue(id) {
  S.issueSel = id;
  document.querySelectorAll('#issues-tbody tr').forEach(r => r.style.background = '');
  loadIssues();
}
function renderIssueDetail(i) {
  if (!i) { $('issue-detail').innerHTML = '<div style="font-size:11.5px;color:var(--text-faint)">Select an issue.</div>'; return; }
  const desc = S.dpDesc[i.point_name] || i.point_name;
  const ev = i.evidence || {};
  const units = ev.units || '';
  let hint = '';
  if (typeof ev.bms_value === 'number' && typeof ev.reference_value === 'number' && ev.reference_value !== 0 && ev.bms_value !== 0) {
    const ratio = Math.max(ev.bms_value, ev.reference_value) / Math.min(Math.abs(ev.bms_value), Math.abs(ev.reference_value));
    if (ratio >= 8 && ratio <= 12) hint = '×10 scale factor';
    else if (ratio >= 80 && ratio <= 120) hint = '×100 scale factor';
    else if (ratio >= 800 && ratio <= 1200) hint = '×1000 scale factor';
  }
  const next = { open: ['acknowledged', 'Acknowledge'], acknowledged: ['ready_for_retest', 'Ready for retest'], ready_for_retest: ['closed', 'Close'] }[i.state];
  $('issue-detail').innerHTML = `
    <div class="section-h"><h2>Issue #${esc(issueNum(i))}</h2><span class="tag ${ISS_TAG(i.state)}">${esc(i.state.replace(/_/g, ' '))}</span></div>
    <div style="font-size:12px;font-weight:600;margin-bottom:2px"><span class="pt-name" style="font-size:12px">${esc(i.equipment_tag)} · ${esc(desc)}</span></div>
    <div style="font-size:10.5px;color:var(--text-muted);margin-bottom:12px">Failed by ${esc(i.opened_by || '—')} · ${utcTime(i.opened_at)} · age ${Math.round(i.age_hours || 0)}h</div>
    <div class="ev-card"><div class="ev-cap">Evidence at failure</div>
      <div style="display:flex;justify-content:space-between;font-size:11.5px;padding:2px 0"><span style="color:var(--text-muted)">BMS reported</span><b class="mono" style="font-size:11px">${ev.bms_value != null ? fmtVal(ev.bms_value) + ' ' + esc(units) : '—'}</b></div>
      <div style="display:flex;justify-content:space-between;font-size:11.5px;padding:2px 0"><span style="color:var(--text-muted)">Meter reference</span><b class="mono" style="font-size:11px">${ev.reference_value != null ? fmtVal(ev.reference_value) + ' ' + esc(units) : '—'}</b></div>
      ${hint ? `<div style="display:flex;justify-content:space-between;font-size:11.5px;padding:2px 0"><span style="color:var(--text-muted)">Diagnosis hint</span><b style="font-size:11px;color:var(--warning-text)">${hint}</b></div>` : ''}
    </div>
    ${i.note ? `<div class="ev-card"><div class="ev-cap">Technician note</div><div style="font-size:11.5px;color:var(--text-secondary);line-height:1.45">${esc(i.note)}</div></div>` : ''}
    <div style="display:flex;gap:8px;margin-top:12px">
      ${next ? `<button class="btn sm" onclick="transitionIssue(${i.issue_id},'${next[0]}')">${next[1]}</button>` : '<span class="tag verified">closed</span>'}
    </div>`;
}
async function transitionIssue(id, to) {
  try {
    await api('/api/issues/' + id + '/transition', { method: 'POST', body: JSON.stringify({ to, actor_name: S.mgr }) });
    showToast('Issue updated', `#${id} → ${to.replace(/_/g, ' ')} · ledger-logged`);
    loadIssues(); loadDashboard(); loadFeed();
  } catch (e) { apiErr('issue transition')(e); }
}

/* ---------- records ---------- */
async function loadRecords() {
  try {
    const [L, V] = await Promise.all([api('/api/ledger'), api('/api/ledger/verify')]);
    S.ledger = L.slice().sort((a, b) => b.ledger_seq - a.ledger_seq);
    $('chain-banner').innerHTML = V.valid ? `
      <div class="chain-ok anim-in">
        <div class="ico"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 12l2 2 4-4"/><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg></div>
        <div style="flex:1"><div style="font-size:12.5px;font-weight:600;color:var(--success-text)">Ledger chain verified — ${fmt(V.entries)} events intact</div>
        <div style="font-size:10.5px;color:var(--text-secondary);margin-top:1px">Head <span class="mono" style="font-size:10px">sha256: ${shortHash(V.head)}</span> · anchored daily to write-once store</div></div>
        <button class="btn ghost sm" onclick="reverify()">Re-verify</button>
      </div>` : `
      <div class="chain-ok anim-in" style="background:var(--danger-muted);border-color:rgba(228,87,76,.3)">
        <div class="ico" style="background:var(--danger-muted);color:var(--danger-text)"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 6L6 18M6 6l12 12"/></svg></div>
        <div style="flex:1"><div style="font-size:12.5px;font-weight:600;color:var(--danger-text)">Ledger chain BROKEN — ${fmt(V.entries)} events checked</div>
        <div style="font-size:10.5px;color:var(--text-secondary);margin-top:1px">Head <span class="mono" style="font-size:10px">sha256: ${shortHash(V.head)}</span></div></div>
        <button class="btn ghost sm" onclick="reverify()">Re-verify</button>
      </div>`;
    const pts = (S.dash || { counts: {} }).counts.design_points;
    const cover = $('pdf-cover-meta'); if (cover) cover.textContent = `${pts ? fmt(pts) : '…'} pts · sha256 ${shortHash(V.head)} printed on cover`;
    const gen = $('pdf-gen-meta'); if (gen) gen.textContent = `generating · ${pts ? fmt(pts) : '…'} points · est. 6 min`;
    $('ledger-list').innerHTML = S.ledger.slice(0, 40).map(e =>
      `<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis"><span style="color:var(--text-faint)">#${e.ledger_seq}</span> ${esc(e.event_kind)} <span style="color:var(--accent-hover)">${esc(e.summary)}</span> <span style="color:var(--text-faint)">chain=${shortHash(e.chain_sha256)}</span></div>`
    ).join('') || '<div style="color:var(--text-faint)">ledger empty</div>';
  } catch (e) { apiErr('records')(e); }
}
async function reverify() {
  try {
    const V = await api('/api/ledger/verify');
    showToast('Chain re-verification complete', `${fmt(V.entries)} events · ${V.valid ? '0 breaks' : 'BREAK DETECTED'}`, !V.valid);
    loadRecords();
  } catch (e) { apiErr('verify')(e); }
}
function blobDownload(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function downloadJSON() {
  try {
    const [L, V] = await Promise.all([api('/api/ledger'), api('/api/ledger/verify')]);
    blobDownload('commissionos-ledger.json', JSON.stringify({ verify: V, ledger: L }, null, 2), 'application/json');
    showToast('Export downloaded', 'commissionos-ledger.json · independently verifiable');
  } catch (e) { apiErr('export')(e); }
}
async function downloadIssuesCSV() {
  try {
    const iss = await api('/api/issues');
    const rows = [['issue_number', 'state', 'equipment_tag', 'point_name', 'failure_reason', 'assignee', 'opened_at', 'age_hours']];
    iss.forEach(i => rows.push([issueNum(i), i.state, i.equipment_tag, i.point_name, i.failure_reason || '', i.assignee || '', i.opened_at, i.age_hours]));
    const csv = rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    blobDownload('commissionos-issues.csv', csv, 'text/csv');
    showToast('Export downloaded', `commissionos-issues.csv · ${iss.length} rows`);
  } catch (e) { apiErr('export')(e); }
}

/* ---------- settings / roles ---------- */
async function loadSettings() {
  try {
    const p = S.project || await api('/api/project');
    const users = p.users || [];
    $('members-head').textContent = 'Project members — ' + fmt(users.length);
    $('members-tbody').innerHTML = users.map(u => {
      const [cls, lbl] = ROLE_CHIP[u.role] || ['neutral', prettyRole(u.role)];
      return `<tr><td><b>${esc(u.full_name)}</b></td><td style="color:var(--text-secondary)">${esc(u.org || p.org_name || '')}</td><td><span class="tag ${cls}">${esc(lbl)}</span></td><td><span class="tag verified">on</span></td><td>—</td></tr>`;
    }).join('') || '<tr><td colspan="5" style="color:var(--text-faint)">no members</td></tr>';
  } catch (e) { apiErr('settings')(e); }
}

/* ---------- tablet: my work ---------- */
async function tLoadMyWork() {
  try {
    const pkgs = await api('/api/work-packages');
    S.packages = pkgs;
    const C = 2 * Math.PI * 16; // 100.53
    $('t-pkg-list').innerHTML = pkgs.map(p => {
      const pct = p.total ? p.done / p.total : 0;
      const todo = Math.max(0, (p.total || 0) - (p.done || 0) - (p.failed || 0));
      const done = p.status === 'complete' || p.status === 'signed';
      const loc = [p.scope_line, p.due_date ? 'due ' + fmtDay(p.due_date) : ''].filter(Boolean).join(' · ') || (p.assignee || '');
      return `<div class="pkg-card"${done ? ' style="opacity:.6"' : ` onclick="openPackage(${p.package_id})"`}>
        <div class="l1"><div><div class="nm">${esc(p.name)}</div><div class="loc">${esc(loc)}</div></div>
          ${done ? '<span class="tag verified" style="align-self:center">✓ signed</span>' : `
          <div class="pkg-ring"><svg width="40" height="40" viewBox="0 0 40 40"><circle cx="20" cy="20" r="16" fill="none" stroke="var(--bg-hover)" stroke-width="4"/><circle cx="20" cy="20" r="16" fill="none" stroke="var(--chart-verified)" stroke-width="4" stroke-dasharray="${(pct * C).toFixed(1)} ${C.toFixed(1)}" stroke-linecap="round" transform="rotate(-90 20 20)"/></svg><span class="num tnum">${Math.round(pct * 100)}%</span></div>`}
        </div>
        <div style="display:flex;gap:6px;margin-top:9px"><span class="tag verified">${fmt(p.done)} done</span>${todo ? `<span class="tag proposed">${fmt(todo)} to do</span>` : ''}${p.failed ? `<span class="tag failed">${fmt(p.failed)} failed</span>` : ''}</div>
      </div>`;
    }).join('') || '<div style="font-size:11px;color:var(--text-faint)">no packages assigned</div>';
  } catch (e) { apiErr('my work')(e); }
}
function refreshBundle() { tLoadMyWork().then(() => showToast('Bundle refreshed', 'work packages re-fetched from server')); }

/* ---------- tablet: equipment ---------- */
async function openPackage(pkgId) {
  try {
    const items = await api('/api/work-packages/' + pkgId + '/items');
    S.curPkg = S.packages.find(p => p.package_id === pkgId) || { package_id: pkgId, name: 'WP-' + pkgId };
    S.pkgItems = items;
    renderEquipList();
    tScreen('equipment');
  } catch (e) { apiErr('package items')(e); }
}
function renderEquipList() {
  const items = S.pkgItems, pkg = S.curPkg;
  const done = items.filter(i => i.state === 'verified').length;
  $('t-eq-title').textContent = pkg.name;
  $('t-eq-sub').textContent = `${items.length} points · ${done} verified`;
  const groups = {};
  items.forEach(i => (groups[i.equipment_tag] = groups[i.equipment_tag] || []).push(i));
  let upNext = items.find(i => i.state !== 'verified' && i.state !== 'failed');
  let html = `<div class="progress" style="height:6px;margin-bottom:12px"><i style="width:${items.length ? (100 * done / items.length).toFixed(1) : 0}%;background:var(--chart-verified)"></i></div>`;
  Object.entries(groups).forEach(([tag, arr], gi) => {
    html += `<div style="font-size:9.5px;text-transform:uppercase;letter-spacing:1px;color:var(--text-faint);font-weight:600;margin:${gi ? '12px' : '0'} 0 7px">${esc(tag)}</div>`;
    arr.forEach(i => {
      let st, ds, tagHtml = '';
      if (i.state === 'verified') {
        st = '<div class="st" style="background:var(--success-muted);color:var(--success-text)"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 6L9 17l-5-5"/></svg></div>';
        ds = '✓ verified';
      } else if (i.state === 'failed') {
        st = '<div class="st" style="background:var(--danger-muted);color:var(--danger-text)"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 6L6 18M6 6l12 12"/></svg></div>';
        ds = '✗ failed · integrator';
        tagHtml = '<span class="tag failed" style="margin-left:auto">integrator</span>';
      } else {
        st = '<div class="st" style="background:var(--bg-active);color:var(--text-muted)"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/></svg></div>';
        ds = `${esc(i.expected_type || '')} · ${esc(i.expected_units || 'to do')}`;
        if (upNext === i) tagHtml = '<span class="tag intest" style="margin-left:auto">up next</span>';
      }
      html += `<div class="tp-row" onclick="openVerify(${i.mapping_id})">${st}<div><div class="nm">${esc(i.description || i.point_name)}</div><div class="ds">${ds}</div></div>${tagHtml}<span class="chev">›</span></div>`;
    });
  });
  $('t-eq-list').innerHTML = html;
}
function signOff() {
  const q = getQueue().length;
  if (q) return showToast('Sign-off blocked', q + ' events still queued — restore signal to sync', true);
  const items = S.pkgItems, done = items.filter(i => i.state === 'verified').length;
  showToast('Sign-off requires full completion', `${done}/${items.length} verified on ${(S.curPkg || {}).name || 'package'}`, done !== items.length);
}

/* ---------- tablet: verify (money screen) ---------- */
async function openVerify(mappingId) {
  const item = S.pkgItems.find(i => i.mapping_id === mappingId);
  if (!item) return;
  S.curItem = item;
  S.spark = []; S.lastLiveAt = 0;
  /* seed the current reading so the card never opens blank */
  if (item.live_point_id != null && !S.liveById[item.live_point_id]) {
    try {
      const pts = await api('/api/live-points');
      pts.forEach(p => { const lv = p.last_value || {}; S.liveById[p.live_point_id] = { value: lv.value, quality: lv.quality, atMs: lv.at ? new Date(lv.at).getTime() : Date.now() }; });
    } catch { /* WS will fill in */ }
  }
  const seed = S.liveById[item.live_point_id] || {};
  if (seed.value != null) { S.lastLiveAt = seed.atMs || Date.now(); S.lastLiveQuality = seed.quality || '—'; if (typeof seed.value === 'number') S.spark.push(seed.value); }
  $('t-v-title').textContent = `${item.equipment_tag} · ${item.description || item.point_name}`;
  $('t-v-sub').textContent = `Point ${item.sequence} of ${S.pkgItems.length} · ${(S.curPkg || {}).name || ''}`;
  $('v-design').innerHTML = `
    <div class="row"><span class="k">Design intent · Rev C</span><span class="v">${esc(item.point_name)}</span></div>
    <div class="row"><span class="k">Expected</span><span class="v">${esc(item.expected_type || '—')} · ${esc(item.expected_units || '—')} · ${esc(item.description || '')}</span></div>
    <div class="row"><span class="k">Mapped live point</span><span class="v">Dev ${esc(item.device_instance ?? '—')} · ${esc(item.object_ref || '—')} · ${esc(item.live_raw_name || '—')}</span></div>
    <div class="row"><span class="k">Mapping</span><span class="v">#${esc(item.mapping_id)} · ${esc(item.state)}</span></div>`;
  $('ref-unit').textContent = (item.expected_units || '') + ' ref';
  $('ref-input').value = typeof seed.value === 'number' ? seed.value.toFixed(1) : '';
  $('live-value').innerHTML = seed.value != null ? fmtVal(seed.value) + `<small> ${esc(item.expected_units || '')}</small>` : '—<small></small>';
  $('live-meta').textContent = seed.value != null ? `updated 0s ago · quality ${seed.quality || '—'}` : 'waiting for live feed…';
  $('sparkline').setAttribute('points', '');
  applyOfflineUI();
  tScreen('verify');
}
/* deep-link helper: open the verify screen for any mapping id (finds its package first) */
async function openItem(mappingId) {
  if (!S.packages.length) await tLoadMyWork();
  for (const p of S.packages) {
    try {
      const items = await api('/api/work-packages/' + p.package_id + '/items');
      if (items.some(i => i.mapping_id === mappingId)) {
        S.curPkg = p; S.pkgItems = items;
        renderEquipList();
        openVerify(mappingId);
        return;
      }
    } catch (e) { apiErr('openItem')(e); }
  }
  showToast('Point not found', 'mapping #' + mappingId + ' is not in any work package', true);
}
function renderSpark() {
  const h = S.spark;
  if (h.length < 2) return;
  const min = Math.min(...h), max = Math.max(...h), rng = Math.max(max - min, 0.001);
  const pts = h.map((v, i) => `${(i / (h.length - 1)) * 360},${40 - ((v - min) / rng) * 34 + 2}`).join(' ');
  $('sparkline').setAttribute('points', pts);
}
function currentReading(item) {
  const lv = S.liveById[item.live_point_id] || {};
  return { value: lv.value ?? null, units: item.expected_units || null, quality: lv.quality || 'unknown' };
}
async function postEvent(ev) {
  if (S.offline) {
    const q = getQueue(); q.push({ ...ev, offline_captured: true }); setQueue(q);
    updateSyncUI();
    return { queued: true };
  }
  return api('/api/events', { method: 'POST', body: JSON.stringify(ev) });
}
async function doVerify() {
  const item = S.curItem; if (!item) return;
  const card = $('live-card');
  card.style.animation = 'verifyPop .45s var(--ease-bounce)';
  setTimeout(() => card.style.animation = '', 500);
  const refRaw = $('ref-input').value.trim();
  const ev = {
    mapping_id: item.mapping_id, event_type: 'verify_pass', actor_name: S.actor,
    recorded_value: currentReading(item),
    reference_value: refRaw ? { value: Number(refRaw), units: item.expected_units || null } : undefined,
    client_event_uuid: crypto.randomUUID(),
  };
  try {
    const res = await postEvent(ev);
    item.state = 'verified';
    if (res.queued) showToast('Verify queued offline', `${item.point_name} · syncs when signal returns`);
    else showToast('Point verified ✓', `${item.point_name} · event #${res.event_id ?? '—'}${res.duplicate ? ' · duplicate ignored' : ''}`);
    setTimeout(() => { renderEquipList(); tLoadMyWork(); tScreen('equipment'); }, 1200);
  } catch (e) { apiErr('verify')(e); }
}
function openSheet() { $('fail-sheet').classList.add('open'); }
function closeSheet() { $('fail-sheet').classList.remove('open'); }
function selReason(el) { document.querySelectorAll('.reason').forEach(r => r.classList.remove('sel')); el.classList.add('sel'); }
async function doFail() {
  const item = S.curItem; if (!item) return;
  closeSheet();
  const reason = (document.querySelector('.reason.sel') || {}).textContent || 'Wiring / other';
  const ev = {
    mapping_id: item.mapping_id, event_type: 'verify_fail', actor_name: S.actor,
    recorded_value: currentReading(item), failure_reason: reason,
    client_event_uuid: crypto.randomUUID(),
  };
  try {
    const res = await postEvent(ev);
    item.state = 'failed';
    if (res.queued) showToast('Fail queued offline', `${item.point_name} · issue created at sync`, true);
    else showToast(`Failed — Issue #${res.issue_number ?? '—'} created`, 'routed to the Controls Integrator with evidence', true);
    setTimeout(() => { renderEquipList(); tLoadMyWork(); tScreen('equipment'); }, 1400);
  } catch (e) { apiErr('fail')(e); }
}

/* ---------- offline simulation / sync queue ---------- */
function updateSyncUI() {
  const q = getQueue().length;
  const badges = [$('sync-badge'), $('sync-badge2'), $('sync-badge3')].filter(Boolean);
  badges.forEach((b, i) => {
    if (S.offline || q) { b.className = 'sync-badge queued'; b.innerHTML = `<span class="dot"></span>${i === 2 ? 'queued' : '↑ ' + q + ' queued'}`; }
    else { b.className = 'sync-badge ok'; b.innerHTML = `<span class="dot"></span>${i === 1 ? 'live' : i === 2 ? 'synced' : 'All synced'}`; }
  });
  const oc = $('offline-count'); if (oc) { oc.textContent = fmt(q); $('offline-sub').textContent = q ? 'queued locally · syncs when online' : 'all synced · 0 lost / 0 dupes'; }
  const qi = $('queue-count-inline'); if (qi) qi.textContent = fmt(q);
}
function applyOfflineUI() {
  const card = $('live-card'), body = $('verify-body'), tag = $('live-tag'), meta = $('live-meta');
  if (S.offline) {
    card.classList.add('offline'); body.classList.add('offline-mode');
    tag.innerHTML = '◌ Offline — two-phase mode'; tag.style.color = 'var(--warning-text)';
    const lv = S.curItem ? S.liveById[S.curItem.live_point_id] : null;
    meta.textContent = lv && lv.value != null ? `last known ${fmtVal(lv.value)} · gateway still recording` : 'no reading cached · gateway still recording';
    $('sparkline').setAttribute('stroke', 'var(--warning)');
  } else {
    card.classList.remove('offline'); body.classList.remove('offline-mode');
    tag.innerHTML = '<span class="dot"></span>Live from BMS · via gateway'; tag.style.color = 'var(--success-text)';
    $('sparkline').setAttribute('stroke', 'var(--success)');
  }
}
function toggleOffline() {
  S.offline = !S.offline;
  const net = $('net-ind'), btn = $('offline-toggle');
  if (S.offline) {
    net.textContent = '⏻ no signal'; net.style.color = 'var(--warning-text)';
    btn.textContent = 'Restore signal';
    applyOfflineUI(); updateSyncUI();
    showToast('Entered dead zone', 'evidence queues locally · idempotency keys attached', true);
  } else {
    net.textContent = '⏻ online'; net.style.color = 'var(--success-text)';
    btn.textContent = 'Simulate dead zone';
    applyOfflineUI();
    flushQueue();
  }
}
async function flushQueue() {
  const q = getQueue();
  if (!q.length) { updateSyncUI(); return; }
  let ok = 0, dup = 0, failed = 0;
  const remaining = [];
  for (const ev of q) {
    try {
      const res = await api('/api/events', { method: 'POST', body: JSON.stringify(ev) });
      if (res.duplicate) dup++; else ok++;
    } catch (e) { console.error('sync', e); failed++; remaining.push(ev); }
  }
  setQueue(remaining);
  updateSyncUI();
  showToast('Back online — queue synced', `${ok} accepted · ${dup} duplicates · ${failed} still queued`, failed > 0);
  if (!failed) { tLoadMyWork(); if (S.curPkg) openPackageRefresh(); loadDashboard(); loadFeed(); }
}
async function openPackageRefresh() {
  try { S.pkgItems = await api('/api/work-packages/' + S.curPkg.package_id + '/items'); renderEquipList(); }
  catch (e) { apiErr('package refresh')(e); }
}

/* ---------- websocket live feed ---------- */
function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  let ws;
  try { ws = new WebSocket(`${proto}://${location.host}/ws/live`); } catch { setTimeout(connectWS, 3000); return; }
  ws.onmessage = e => {
    let ticks; try { ticks = JSON.parse(e.data); } catch { return; }
    if (!Array.isArray(ticks)) ticks = [ticks];
    ticks.forEach(handleTick);
  };
  ws.onclose = () => setTimeout(connectWS, 3000);
  ws.onerror = () => { try { ws.close(); } catch { } };
}
function handleTick(t) {
  S.liveById[t.live_point_id] = { value: t.value, quality: t.quality, atMs: t.at ? new Date(t.at).getTime() : Date.now() };
  /* live points table — update in place */
  document.querySelectorAll(`[data-lp="${t.live_point_id}"]`).forEach(td => { td.textContent = fmtVal(t.value); });
  if (t.quality) document.querySelectorAll(`[data-lq="${t.live_point_id}"]`).forEach(td => { td.innerHTML = qualityTag(t.quality); });
  /* workbench live chip */
  if (t.live_point_id === S.wbLiveLp) {
    const chip = $('wb-live-chip');
    if (chip) { chip.dataset.at = Date.now(); chip.textContent = 'live 0s ago'; }
  }
  /* verify screen */
  const item = S.curItem;
  if (!item || t.live_point_id !== item.live_point_id || S.offline) return;
  if (!$('t-verify').classList.contains('active')) return;
  S.lastLiveAt = Date.now(); S.lastLiveQuality = t.quality || '—';
  $('live-value').innerHTML = fmtVal(t.value) + `<small> ${esc(item.expected_units || '')}</small>`;
  if (typeof t.value === 'number') { S.spark.push(t.value); if (S.spark.length > 40) S.spark.shift(); renderSpark(); }
}

/* ---------- clock + live-meta ticker ---------- */
setInterval(() => {
  const d = new Date();
  $('t-clock').textContent = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const item = S.curItem;
  if (item && !S.offline && $('t-verify').classList.contains('active')) {
    $('live-meta').textContent = S.lastLiveAt
      ? `updated ${Math.max(0, Math.round((Date.now() - S.lastLiveAt) / 1000))}s ago · quality ${S.lastLiveQuality}`
      : 'waiting for live feed…';
  }
  const chip = $('wb-live-chip');
  if (chip && chip.dataset.at && $('screen-mapping').classList.contains('active')) {
    chip.textContent = 'live ' + Math.max(0, Math.round((Date.now() - Number(chip.dataset.at)) / 1000)) + 's ago';
  }
}, 1000);

/* ---------- dashboard polling (reflect tablet actions on desktop) ---------- */
setInterval(() => {
  if ($('app-desktop').classList.contains('visible') && $('screen-overview').classList.contains('active')) loadOverview();
}, 5000);

/* ---------- deep links (#screen=mapping, #device=tablet) ---------- */
function applyHash() {
  const h = new URLSearchParams(location.hash.replace(/^#/, ''));
  if (h.get('device') === 'tablet' || h.get('device') === 'desktop') setDevice(h.get('device'));
  const scr = h.get('screen');
  if (scr && $('screen-' + scr)) showScreen(scr, document.querySelector(`[data-screen=${scr}]`));
}
window.addEventListener('hashchange', applyHash);
window.openPackage = openPackage;
window.openItem = openItem;

/* ---------- init ---------- */
(async function init() {
  updateSyncUI();
  connectWS();
  try { await loadProject(); } catch (e) { apiErr('project')(e); }
  await loadOverview();
  loadLive().catch(() => { });   // fills sidebar gateway pill + live count
  await tLoadMyWork();
  applyHash();
})();
