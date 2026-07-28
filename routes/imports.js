'use strict';
/**
 * Workstream A — schedule ingestion & revisioning (spec §4).
 * Mounted at /api/v1/projects/:projectId behind requireAuth + requireProject
 * (see server.js), so req.project and req.user.effectiveRole are always set.
 * Every endpoint requires 'imports.manage' (cx_manager only, spec C2).
 *
 * Status machine on import: parsing → mapped → validated → committed | failed.
 *   parsing   upload received, not yet parsed (multi-sheet picker pending)
 *   mapped    parsed + auto-detect ran; validation report stored
 *   validated mapping confirmed via PUT with no blocking errors
 *   committed revision created
 *   failed    unparseable file
 *
 * Storage: the raw file is persisted to the local uploads/ dir (MVP stand-in
 * for object storage) as `<import_id>-<sanitized original name>`; parsed rows
 * live durably in import.raw_rows_json so validation and commit never re-read
 * the file.
 */
const path = require('path');
const fs = require('fs');
const express = require('express');
const multer = require('multer');
const Papa = require('papaparse');
const ExcelJS = require('exceljs');

const { query, withTransaction } = require('../db');
const { appendLedger } = require('../ledger');
const { problem, requirePerm } = require('../auth/middleware');
const { rateLimit } = require('../lib/ratelimit');
const { suggestForProject } = require('../engine/suggest');
const { detectMapping, FIELDS } = require('../lib/columns');
const { validateRows, identityKey } = require('../lib/validate');

const router = express.Router({ mergeParams: true });

const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
const MAX_FILE_BYTES = 25 * 1024 * 1024;
// Legacy binary .xls is deliberately NOT accepted: exceljs cannot read BIFF,
// so allowing the extension only produced an upload that always failed to
// parse (and left an orphaned file on disk). Rejected up front with a message
// that says what to do instead.
const ALLOWED_EXT = new Set(['.csv', '.xlsx']);
const DISPOSITIONS = ['keep_verification', 'reset_unmapped'];

class HttpError extends Error {
  constructor(status, detail, extra) {
    super(detail);
    this.status = status;
    this.extra = extra || null;
  }
}

/** problem+json with optional extension members (e.g. needs_dispositions). */
function problemEx(res, status, title, detail, extra) {
  res
    .status(status)
    .set('Content-Type', 'application/problem+json')
    .json({ type: 'about:blank', title, status, detail, ...(extra || {}) });
}

// ------------------------------------------------------------------- upload
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES },
});

/** multer errors must also come back as problem+json. */
function uploadSingle(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return problem(res, 413, 'Payload Too Large', 'File exceeds the 25 MB limit.');
    }
    return problem(res, 400, 'Bad Request', err.message || 'Upload failed.');
  });
}

function sanitizeFilename(name) {
  return path.basename(String(name || 'file')).replace(/[^A-Za-z0-9._-]/g, '_');
}

// ------------------------------------------------------------------ parsing
function parseCsv(buffer) {
  const out = Papa.parse(buffer.toString('utf8'), { header: true, skipEmptyLines: true });
  const headers = (out.meta.fields || []).map((h) => String(h));
  if (!headers.length) throw new HttpError(422, 'CSV file has no header row.');
  if (!out.data.length) throw new HttpError(422, 'CSV file has no data rows.');
  return { headers, rows: out.data, sheet: null };
}

/**
 * Render an exceljs cell value as plain text.
 * A formula with no cached result (workbooks written without a calc chain) or
 * an error result has no value we can honestly import — it must fail loudly
 * rather than stringify to "[object Object]" and commit as a point name.
 */
function cellText(v, addr) {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if (v.error) {
      throw new HttpError(422, `Cell ${addr || '?'} contains the error value ${v.error}; fix it and re-upload.`);
    }
    if (v.formula !== undefined || v.sharedFormula !== undefined) {
      if (v.result === undefined || v.result === null) {
        throw new HttpError(422, `Cell ${addr || '?'} holds a formula with no cached value; open the file in Excel, recalculate, save and re-upload.`);
      }
      return cellText(v.result, addr);
    }
    if (v.result !== undefined) return cellText(v.result, addr);
    if (v.text !== undefined) return String(v.text);
    if (v.hyperlink !== undefined) return String(v.text || v.hyperlink);
    throw new HttpError(422, `Cell ${addr || '?'} has an unsupported value type.`);
  }
  return String(v).trim();
}

/** A1-style address for error messages. */
function cellAddr(col, row) {
  let n = col;
  let s = '';
  while (n > 0) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    n = Math.floor((n - 1) / 26);
  }
  return `${s}${row}`;
}

/**
 * Parse an .xlsx workbook. sheetName null + multiple sheets -> caller shows
 * the sheet picker ({ needsSheetPicker, sheets }). Legacy binary .xls is not
 * supported by exceljs and fails here with a 422.
 */
async function parseXlsx(buffer, sheetName) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw new HttpError(422, 'Could not parse workbook (legacy .xls is not supported; save as .xlsx).');
  }
  const sheets = wb.worksheets.map((ws) => ws.name);
  if (!sheets.length) throw new HttpError(422, 'Workbook contains no sheets.');
  let ws;
  if (sheetName != null) {
    ws = wb.worksheets.find((w) => w.name === sheetName);
    if (!ws) {
      throw new HttpError(400, `Sheet '${sheetName}' not found in workbook.`, { sheets });
    }
  } else if (sheets.length > 1) {
    return { needsSheetPicker: true, sheets };
  } else {
    ws = wb.worksheets[0];
  }

  // Header row = row 1; columns with an empty header cell are skipped.
  const headerVals = ws.getRow(1).values || [];
  const cols = []; // [{ col, header }]
  for (let c = 1; c < headerVals.length; c++) {
    const h = cellText(headerVals[c], cellAddr(c, 1));
    if (h) cols.push({ col: c, header: h });
  }
  if (!cols.length) throw new HttpError(422, `Sheet '${ws.name}' has no header row.`);

  const rows = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const vals = ws.getRow(r).values || [];
    const row = {};
    let empty = true;
    for (const { col, header } of cols) {
      const v = cellText(vals[col], cellAddr(col, r));
      row[header] = v;
      if (v) empty = false;
    }
    if (!empty) rows.push(row);
  }
  if (!rows.length) throw new HttpError(422, `Sheet '${ws.name}' has no data rows.`);
  return { headers: cols.map((c) => c.header), rows, sheet: ws.name };
}

// ------------------------------------------------------------------ helpers
/** Context the pure validation rules need: known tags + prior row count. */
async function validationContext(client, pid) {
  const run = client ? client.query.bind(client) : query;
  const { rows: tags } = await run('SELECT upper(tag) AS tag FROM equipment WHERE project_id = $1', [pid]);
  const { rows: prev } = await run(
    `SELECT i.row_count FROM schedule_revision sr
       JOIN import i ON i.import_id = sr.import_id
      WHERE sr.project_id = $1 ORDER BY sr.revision_id DESC LIMIT 1`,
    [pid]
  );
  return {
    knownEquipment: new Set(tags.map((t) => t.tag)),
    previousRowCount: prev.length && prev[0].row_count != null ? prev[0].row_count : null,
  };
}

/**
 * Auto-detect the column mapping (spec A2). If one of the org's import
 * profiles fully matches the file's headers (every referenced header present)
 * it wins as the starting point — most mapped fields breaks ties — and fuzzy
 * detection only fills the fields the profile leaves unmapped.
 */
function autoDetect(headers, profiles) {
  const detected = detectMapping(headers);
  let best = null;
  for (const p of profiles || []) {
    const m = p.mapping_json || {};
    const refs = FIELDS.map((f) => m[f]).filter(Boolean);
    if (refs.length && refs.every((h) => headers.includes(h))) {
      if (!best || refs.length > best.refs) best = { name: p.name, mapping: m, refs: refs.length };
    }
  }
  const detectedMapping = {};
  const flat = {};
  for (const f of FIELDS) {
    const fromProfile = best && best.mapping[f];
    detectedMapping[f] = fromProfile
      ? { source_header: best.mapping[f], confidence: 1.0 }
      : detected[f] || null;
    flat[f] = detectedMapping[f] ? detectedMapping[f].source_header : null;
  }
  return { detectedMapping, flat, appliedProfile: best ? best.name : null };
}

/**
 * Shared tail of "file parsed" (initial upload and sheet selection): persist
 * raw rows + headers, run auto-detect + validation, set status 'mapped'.
 */
async function finishParse({ importId, pid, orgId, filename, parsed, storagePath, res }) {
  const { rows: profiles } = await query(
    'SELECT name, mapping_json FROM import_profile WHERE org_id = $1 ORDER BY name',
    [orgId]
  );
  const { detectedMapping, flat, appliedProfile } = autoDetect(parsed.headers, profiles);
  const validation = validateRows(parsed.rows, flat, await validationContext(null, pid));
  await query(
    `UPDATE import
        SET storage_path = $1, sheet = $2, headers_json = $3, raw_rows_json = $4,
            row_count = $5, mapping_json = $6, validation_json = $7, status = 'mapped'
      WHERE import_id = $8`,
    [
      storagePath,
      parsed.sheet,
      JSON.stringify(parsed.headers),
      JSON.stringify(parsed.rows),
      parsed.rows.length,
      JSON.stringify(flat),
      JSON.stringify(validation),
      importId,
    ]
  );
  res.json({
    import_id: importId,
    filename,
    row_count: parsed.rows.length,
    status: 'mapped',
    detected_mapping: detectedMapping,
    headers: parsed.headers,
    applied_profile: appliedProfile,
  });
}

async function loadImport(req, res) {
  const id = Number(req.params.importId);
  if (!Number.isInteger(id) || id <= 0) {
    problem(res, 404, 'Not Found', `Import ${req.params.importId} not found.`);
    return null;
  }
  const { rows } = await query(
    'SELECT * FROM import WHERE import_id = $1 AND project_id = $2',
    [id, req.project.project_id]
  );
  if (!rows.length) {
    problem(res, 404, 'Not Found', `Import ${id} not found.`);
    return null;
  }
  return rows[0];
}

// Parsing a 25 MB workbook is CPU- and memory-heavy on a single-threaded
// server; uploads and commits are throttled per user (spec H4).
const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: 'Too many schedule uploads. Try again in a minute.',
});
const commitLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: 'Too many commit attempts. Try again in a minute.',
});

/** Revision labels: Rev A … Rev Z, Rev AA … (spreadsheet letters). */
function revLabel(index) {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    n = Math.floor((n - 1) / 26);
  }
  return `Rev ${s}`;
}

// ------------------------------------------------------------------- routes
/**
 * POST /imports — multipart upload. ?sheet=<name> pre-selects a worksheet for
 * multi-sheet workbooks; without it a multi-sheet upload answers 200 with
 * needs_sheet_picker and stays in 'parsing' (choose via PUT .../sheet).
 */
router.post('/imports', requirePerm('imports.manage'), uploadLimiter, uploadSingle, ah(async (req, res) => {
  const pid = req.project.project_id;
  if (!req.file) {
    return problem(res, 400, 'Bad Request', 'A multipart file field named "file" is required.');
  }
  const ext = path.extname(req.file.originalname || '').toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    const hint = ext === '.xls' ? " Legacy .xls is not supported — open it in Excel and 'Save As' .xlsx." : '';
    return problem(res, 415, 'Unsupported Media Type', `Only .csv and .xlsx files are accepted (got '${ext || 'no extension'}').${hint}`);
  }
  const sheetParam = req.query.sheet != null ? String(req.query.sheet) : null;

  // Import row first: its id names the persisted raw file.
  const { rows: ins } = await query(
    `INSERT INTO import (project_id, filename, content_type, status, created_by)
     VALUES ($1, $2, $3, 'parsing', $4) RETURNING import_id`,
    [pid, req.file.originalname, req.file.mimetype || null, req.user.user_id]
  );
  const importId = ins[0].import_id;
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const storagePath = path.join(UPLOAD_DIR, `${importId}-${sanitizeFilename(req.file.originalname)}`);
  fs.writeFileSync(storagePath, req.file.buffer);

  let parsed;
  try {
    parsed = ext === '.csv' ? parseCsv(req.file.buffer) : await parseXlsx(req.file.buffer, sheetParam);
  } catch (err) {
    await query("UPDATE import SET status = 'failed', storage_path = $1 WHERE import_id = $2", [storagePath, importId]);
    if (err instanceof HttpError) {
      return problemEx(res, err.status, err.status === 400 ? 'Bad Request' : 'Unprocessable Entity', err.message, err.extra);
    }
    throw err;
  }
  if (parsed.needsSheetPicker) {
    await query('UPDATE import SET storage_path = $1 WHERE import_id = $2', [storagePath, importId]);
    return res.json({
      import_id: importId,
      filename: req.file.originalname,
      status: 'parsing',
      needs_sheet_picker: true,
      sheets: parsed.sheets,
    });
  }
  await finishParse({
    importId, pid, orgId: req.project.org_id, filename: req.file.originalname, parsed, storagePath, res,
  });
}));

/** PUT /imports/:importId/sheet — choose a worksheet after the picker. */
router.put('/imports/:importId/sheet', requirePerm('imports.manage'), ah(async (req, res) => {
  const imp = await loadImport(req, res);
  if (!imp) return;
  if (imp.status === 'committed') return problem(res, 409, 'Conflict', 'Import has already been committed.');
  const sheet = req.body && req.body.sheet;
  if (!sheet) return problem(res, 400, 'Bad Request', 'sheet is required.');
  if (!imp.storage_path || !fs.existsSync(imp.storage_path)) {
    return problem(res, 409, 'Conflict', 'The uploaded file is no longer available; re-upload it.');
  }
  let parsed;
  try {
    parsed = await parseXlsx(fs.readFileSync(imp.storage_path), String(sheet));
  } catch (err) {
    if (err instanceof HttpError) {
      return problemEx(res, err.status, err.status === 400 ? 'Bad Request' : 'Unprocessable Entity', err.message, err.extra);
    }
    throw err;
  }
  await finishParse({
    importId: imp.import_id, pid: req.project.project_id, orgId: req.project.org_id,
    filename: imp.filename, parsed, storagePath: imp.storage_path, res,
  });
}));

/** GET /imports — list for the project (revision label once committed). */
router.get('/imports', requirePerm('imports.manage'), ah(async (req, res) => {
  const { rows } = await query(
    `SELECT i.import_id, i.filename, i.status, i.row_count, i.sheet, i.created_at,
            sr.label AS revision_label
       FROM import i
       LEFT JOIN schedule_revision sr ON sr.import_id = i.import_id
      WHERE i.project_id = $1 ORDER BY i.import_id`,
    [req.project.project_id]
  );
  res.json(rows.map((r) => ({
    import_id: r.import_id,
    filename: r.filename,
    status: r.status,
    row_count: r.row_count,
    sheet: r.sheet,
    revision_label: r.revision_label || null,
    created_at: iso(r.created_at),
  })));
}));

/** GET /imports/:importId — full detail incl. the stored validation report. */
router.get('/imports/:importId', requirePerm('imports.manage'), ah(async (req, res) => {
  const imp = await loadImport(req, res);
  if (!imp) return;
  res.json({
    import_id: imp.import_id,
    filename: imp.filename,
    status: imp.status,
    row_count: imp.row_count,
    sheet: imp.sheet,
    headers: imp.headers_json || [],
    mapping: imp.mapping_json || null,
    validation: imp.validation_json || null,
    created_at: iso(imp.created_at),
  });
}));

/**
 * PUT /imports/:importId/mapping — save (a subset of) the field→header
 * mapping, re-run validation, and optionally persist the merged mapping as a
 * named org import profile ({ save_profile: "Meridian-MEP v2" }).
 */
router.put('/imports/:importId/mapping', requirePerm('imports.manage'), ah(async (req, res) => {
  const imp = await loadImport(req, res);
  if (!imp) return;
  if (imp.status === 'committed') return problem(res, 409, 'Conflict', 'Import has already been committed.');
  if (!imp.raw_rows_json) return problem(res, 409, 'Conflict', 'Import has not been parsed yet (sheet selection pending?).');

  const body = req.body || {};
  const mappingIn = body.mapping || {};
  for (const k of Object.keys(mappingIn)) {
    if (!FIELDS.includes(k)) {
      return problem(res, 400, 'Bad Request', `Unknown mapping field '${k}' (allowed: ${FIELDS.join(', ')}).`);
    }
  }
  const headers = imp.headers_json || [];
  const merged = { ...(imp.mapping_json || {}) };
  for (const f of FIELDS) {
    if (Object.prototype.hasOwnProperty.call(mappingIn, f)) merged[f] = mappingIn[f];
  }
  for (const f of FIELDS) {
    if (merged[f] != null && !headers.includes(merged[f])) {
      return problem(res, 400, 'Bad Request', `Mapped header '${merged[f]}' for field '${f}' is not a column of this file.`);
    }
  }

  let savedProfile = null;
  if (body.save_profile != null) {
    if (typeof body.save_profile !== 'string' || !body.save_profile.trim() || body.save_profile.length > 120) {
      return problem(res, 400, 'Bad Request', 'save_profile must be a non-empty string (max 120 chars).');
    }
    savedProfile = body.save_profile.trim();
    // Import profiles are ORG-level data that auto-applies to every project in
    // the org, but project membership is deliberately cross-org. Writing one
    // therefore requires belonging to the owning org, not merely to this
    // project — otherwise a guest cx_manager could overwrite the host org's
    // profile and change how its other projects parse schedules.
    if (req.user.org_id !== req.project.org_id) {
      return problem(res, 403, 'Forbidden',
        'Saving an import profile requires membership of the project\'s organization.');
    }
    await query(
      `INSERT INTO import_profile (org_id, name, mapping_json) VALUES ($1, $2, $3)
       ON CONFLICT (org_id, name) DO UPDATE SET mapping_json = EXCLUDED.mapping_json`,
      [req.project.org_id, savedProfile, JSON.stringify(merged)]
    );
  }

  const validation = validateRows(imp.raw_rows_json, merged, await validationContext(null, req.project.project_id));
  const status = validation.errors.length ? 'mapped' : 'validated';
  await query(
    'UPDATE import SET mapping_json = $1, validation_json = $2, status = $3 WHERE import_id = $4',
    [JSON.stringify(merged), JSON.stringify(validation), status, imp.import_id]
  );
  res.json({ import_id: imp.import_id, status, mapping: merged, validation, saved_profile: savedProfile });
}));

/**
 * POST /imports/:importId/commit — create the schedule revision, upsert
 * equipment + design points, compute the diff, apply dispositions, and
 * trigger engine scoring on unmapped points. Everything happens in ONE
 * transaction (spec A4). Validation is re-run fresh inside the transaction so
 * outstanding ERRORS refuse the commit at the API level (spec A5).
 *
 * Body: { dispositions: { design_point_id: "keep_verification"|"reset_unmapped" } }
 * — required for every changed point whose mapping is currently verified;
 * missing ones fail 409 with needs_dispositions.
 */
router.post('/imports/:importId/commit', requirePerm('imports.manage'), commitLimiter, ah(async (req, res) => {
  const pid = req.project.project_id;
  const imp = await loadImport(req, res);
  if (!imp) return;
  if (imp.status === 'committed') return problem(res, 409, 'Conflict', 'Import has already been committed.');
  if (!imp.raw_rows_json) return problem(res, 409, 'Conflict', 'Import has not been parsed yet (sheet selection pending?).');
  const mapping = imp.mapping_json || {};
  if (!mapping.equipment || !mapping.point_name) {
    return problem(res, 409, 'Conflict', 'Mapping is incomplete: equipment and point_name must be mapped before commit.');
  }
  const dispositions = (req.body && req.body.dispositions) || {};
  for (const [dpId, d] of Object.entries(dispositions)) {
    if (!DISPOSITIONS.includes(d)) {
      return problem(res, 400, 'Bad Request', `Invalid disposition '${d}' for design point ${dpId} (allowed: ${DISPOSITIONS.join(', ')}).`);
    }
  }

  const cellOf = (row, header) => {
    if (header == null) return '';
    const v = row[header];
    return v == null ? '' : String(v).trim();
  };

  try {
    const result = await withTransaction(async (client) => {
      // Re-read the import FOR UPDATE inside the transaction: the status check
      // above ran on a pooled connection, so two concurrent commits of the same
      // import both passed it and the second died on the revision-label unique
      // constraint as a 500. Serializing here makes the loser a clean 409.
      const { rows: locked } = await client.query(
        'SELECT status FROM import WHERE import_id = $1 AND project_id = $2 FOR UPDATE',
        [imp.import_id, pid]
      );
      if (!locked.length) throw new HttpError(404, `Import ${imp.import_id} not found.`);
      if (locked[0].status === 'committed') throw new HttpError(409, 'Import has already been committed.');
      // Revision labels are allocated per project; hold the same advisory lock
      // the ledger uses so two different imports cannot claim one label.
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [0x1ed6e2, pid]);

      // Fresh validation (spec A5) — the stored report may be stale.
      const validation = validateRows(imp.raw_rows_json, mapping, await validationContext(client, pid));
      if (validation.errors.length) {
        await client.query('UPDATE import SET validation_json = $1 WHERE import_id = $2', [JSON.stringify(validation), imp.import_id]);
        throw new HttpError(409, `Import has ${validation.errors.length} blocking validation error(s); commit refused.`, { validation });
      }

      const rows = imp.raw_rows_json;
      const entries = rows.map((row) => ({
        tag: cellOf(row, mapping.equipment),
        name: cellOf(row, mapping.point_name),
        description: cellOf(row, mapping.description),
        type: cellOf(row, mapping.type),
        units: cellOf(row, mapping.units),
        system: cellOf(row, mapping.system),
        location: cellOf(row, mapping.location),
      }));

      // The diff is computed against the PREVIOUS REVISION (spec A4), so the
      // points eligible for removal are the ones that revision covered.
      const { rows: prevRev } = await client.query(
        'SELECT revision_id FROM schedule_revision WHERE project_id = $1 ORDER BY revision_id DESC LIMIT 1',
        [pid]
      );
      const prevRevisionId = prevRev.length ? prevRev[0].revision_id : null;

      // Revision first — design points reference it.
      const { rows: cnt } = await client.query(
        'SELECT COUNT(*)::int AS c FROM schedule_revision WHERE project_id = $1', [pid]
      );
      const label = revLabel(cnt[0].c);
      const { rows: revRows } = await client.query(
        'INSERT INTO schedule_revision (project_id, label, import_id, committed_by) VALUES ($1, $2, $3, $4) RETURNING revision_id',
        [pid, label, imp.import_id, req.user.user_id]
      );
      const revisionId = revRows[0].revision_id;

      // Equipment by (project, tag); unknown tags auto-create (validation warned).
      const { rows: eqRows } = await client.query(
        'SELECT equipment_id, tag FROM equipment WHERE project_id = $1', [pid]
      );
      // Tags are matched case-insensitively so `AHU-01` and `ahu-01` in one
      // schedule resolve to a single equipment row rather than two.
      const equipByTag = new Map(eqRows.map((r) => [r.tag.trim().toUpperCase(), r.equipment_id]));
      const equipmentIdFor = async (e) => {
        const k = e.tag.trim().toUpperCase();
        if (equipByTag.has(k)) return equipByTag.get(k);
        const { rows: created } = await client.query(
          `INSERT INTO equipment (project_id, tag, equipment_type, system, location_path)
           VALUES ($1, $2, 'unknown', $3, $4) RETURNING equipment_id`,
          [pid, e.tag, e.system || 'unspecified', e.location || 'unspecified']
        );
        equipByTag.set(k, created[0].equipment_id);
        return created[0].equipment_id;
      };

      const { rows: dpRows } = await client.query(
        `SELECT dp.design_point_id, dp.equipment_id, dp.name, dp.description,
                dp.expected_type, dp.expected_units, dp.archived, dp.revision_id, e.tag AS equipment_tag
           FROM design_point dp JOIN equipment e ON e.equipment_id = dp.equipment_id
          WHERE dp.project_id = $1`,
        [pid]
      );
      const dpByKey = new Map(dpRows.map((r) => [`${r.equipment_id}|${identityKey('', r.name)}`, r]));
      const { rows: mapRows } = await client.query(
        'SELECT mapping_id, design_point_id, state FROM mapping WHERE project_id = $1', [pid]
      );
      const mappingByDp = new Map(mapRows.map((r) => [r.design_point_id, r]));

      const diff = { added: [], changed: [], removed: [] };
      const seenKeys = new Set();
      for (const e of entries) {
        const equipmentId = await equipmentIdFor(e);
        const key = `${equipmentId}|${identityKey('', e.name)}`;
        seenKeys.add(key);
        const existing = dpByKey.get(key);
        if (!existing) {
          const { rows: created } = await client.query(
            `INSERT INTO design_point (project_id, equipment_id, revision_id, name, description, expected_type, expected_units, archived)
             VALUES ($1, $2, $3, $4, $5, $6, $7, false) RETURNING design_point_id`,
            [pid, equipmentId, revisionId, e.name, e.description, e.type, e.units]
          );
          diff.added.push({ design_point_id: created[0].design_point_id, equipment_tag: e.tag, name: e.name });
          continue;
        }
        const changes = {};
        if (existing.description !== e.description) changes.description = { from: existing.description, to: e.description };
        if (existing.expected_type !== e.type) changes.expected_type = { from: existing.expected_type, to: e.type };
        if (existing.expected_units !== e.units) changes.expected_units = { from: existing.expected_units, to: e.units };
        await client.query(
          'UPDATE design_point SET revision_id = $1, archived = false, description = $2, expected_type = $3, expected_units = $4 WHERE design_point_id = $5',
          [revisionId, e.description, e.type, e.units, existing.design_point_id]
        );
        if (Object.keys(changes).length) {
          diff.changed.push({ design_point_id: existing.design_point_id, equipment_tag: e.tag, name: e.name, changes });
        } else if (existing.archived) {
          // Back in the schedule with identical values: counts as re-added.
          diff.added.push({ design_point_id: existing.design_point_id, equipment_tag: e.tag, name: e.name });
        }
      }

      // Removed: points the PREVIOUS revision covered that this file drops.
      // Scoping to the previous revision's lineage is what spec A4 asks for
      // and is the difference between "this schedule dropped CH-03" and
      // "someone imported the chiller schedule into a project that also holds
      // AHU and CRAH points" — the latter previously archived the entire rest
      // of the job. Points that predate any import (revision_id NULL) are
      // never removable this way. Archive, never delete: the ledger and
      // mappings keep referencing them.
      for (const r of dpRows) {
        if (r.archived) continue;
        if (prevRevisionId == null || r.revision_id !== prevRevisionId) continue;
        if (!seenKeys.has(`${r.equipment_id}|${identityKey('', r.name)}`)) {
          await client.query('UPDATE design_point SET archived = true WHERE design_point_id = $1', [r.design_point_id]);
          diff.removed.push({ design_point_id: r.design_point_id, equipment_tag: r.equipment_tag, name: r.name });
        }
      }

      // Disposition queue: changed points whose mapping is verified need an
      // explicit CxM call (spec A4). Missing any → refuse the whole commit.
      const changedVerified = diff.changed
        .filter((c) => { const m = mappingByDp.get(c.design_point_id); return m && m.state === 'verified'; })
        .map((c) => c.design_point_id);
      const missing = changedVerified.filter((id) => dispositions[String(id)] == null);
      if (missing.length) {
        throw new HttpError(
          409,
          'Changed points with verified mappings require an explicit disposition (keep_verification | reset_unmapped).',
          { needs_dispositions: missing }
        );
      }
      for (const dpId of changedVerified) {
        const d = dispositions[String(dpId)];
        if (d === 'keep_verification') {
          // Cosmetic change: mapping (and its verification) stands.
          await client.query("UPDATE design_point SET disposition = 'keep_verification' WHERE design_point_id = $1", [dpId]);
        } else {
          // Material change: back to unmapped so the engine re-scores it.
          const m = mappingByDp.get(dpId);
          await client.query(
            `UPDATE mapping SET state = 'unmapped', live_point_id = NULL, confidence = NULL,
                    score_breakdown_json = NULL, suggested_by = NULL, approved_by = NULL, approved_at = NULL
              WHERE mapping_id = $1`,
            [m.mapping_id]
          );
          await client.query("UPDATE design_point SET disposition = 'reset_unmapped' WHERE design_point_id = $1", [dpId]);
          m.state = 'unmapped';
        }
        await appendLedger(client, pid, 'revision_disposition',
          { revision_id: revisionId, label, design_point_id: dpId, disposition: d, actor: req.user.full_name },
          `${req.user.full_name} set disposition '${d}' on design point ${dpId} (${label})`);
      }

      // New/changed points without a mapping row get one (unmapped).
      for (const item of [...diff.added, ...diff.changed]) {
        if (!mappingByDp.has(item.design_point_id)) {
          const { rows: created } = await client.query(
            "INSERT INTO mapping (project_id, design_point_id, state) VALUES ($1, $2, 'unmapped') RETURNING mapping_id",
            [pid, item.design_point_id]
          );
          mappingByDp.set(item.design_point_id, { mapping_id: created[0].mapping_id, state: 'unmapped' });
        }
      }

      await appendLedger(client, pid, 'revision_committed',
        {
          revision_id: revisionId,
          label,
          counts: { rows: rows.length, added: diff.added.length, changed: diff.changed.length, removed: diff.removed.length },
        },
        `${label} committed: +${diff.added.length} added, ~${diff.changed.length} changed, -${diff.removed.length} removed`);
      await client.query('UPDATE schedule_revision SET diff_json = $1 WHERE revision_id = $2', [JSON.stringify(diff), revisionId]);

      // Commit triggers engine scoring on unmapped points (spec A4) — same tx.
      const engine = await suggestForProject(client, pid, {});

      await client.query(
        "UPDATE import SET status = 'committed', validation_json = $1 WHERE import_id = $2",
        [JSON.stringify(validation), imp.import_id]
      );
      return { revision_id: revisionId, label, diff, engine };
    });
    res.json(result);
  } catch (err) {
    if (err instanceof HttpError) {
      const title = err.status === 400 ? 'Bad Request' : err.status === 404 ? 'Not Found' : 'Conflict';
      return problemEx(res, err.status, title, err.message, err.extra);
    }
    throw err;
  }
}));

/** GET /revisions — revision list with diff counts. */
router.get('/revisions', requirePerm('imports.manage'), ah(async (req, res) => {
  const { rows } = await query(
    `SELECT revision_id, label, committed_at, diff_json FROM schedule_revision
      WHERE project_id = $1 ORDER BY revision_id`,
    [req.project.project_id]
  );
  res.json(rows.map((r) => {
    const d = r.diff_json || {};
    return {
      revision_id: r.revision_id,
      label: r.label,
      committed_at: iso(r.committed_at),
      counts: {
        added: (d.added || []).length,
        changed: (d.changed || []).length,
        removed: (d.removed || []).length,
      },
    };
  }));
}));

/** GET /revisions/:id — full diff. */
router.get('/revisions/:id', requirePerm('imports.manage'), ah(async (req, res) => {
  const { rows } = await query(
    'SELECT * FROM schedule_revision WHERE revision_id = $1 AND project_id = $2',
    [Number(req.params.id), req.project.project_id]
  );
  if (!rows.length) return problem(res, 404, 'Not Found', `Revision ${req.params.id} not found.`);
  const r = rows[0];
  res.json({
    revision_id: r.revision_id,
    label: r.label,
    import_id: r.import_id,
    committed_at: iso(r.committed_at),
    diff: r.diff_json || { added: [], changed: [], removed: [] },
  });
}));

module.exports = router;
