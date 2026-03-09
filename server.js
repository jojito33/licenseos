'use strict';
// ═══════════════════════════════════════════════════════════════
//  LicenseOS · server.js
//  Express + sql.js  (SQLite WASM — sin compilación, cualquier Node)
//  Deploy en Render.com  o  embebido en Electron
// ═══════════════════════════════════════════════════════════════
const express   = require('express');
const cors      = require('cors');
const crypto    = require('crypto');
const path      = require('path');
const fs        = require('fs');
const rateLimit = require('express-rate-limit');

const expressApp = express();
const PORT = Number(process.env.PORT) || 3747;

// ── Config ───────────────────────────────────────────────────────
const CFG = {
  SECRET : process.env.LICENSE_SECRET  || 'dev_secret_reemplazar_en_render',
  PASS   : process.env.ADMIN_PASSWORD  || 'admin1234',
  GRACE  : parseInt(process.env.GRACE_DAYS || '5'),
};

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'licenses.db');

// ── Capa de DB compatible con better-sqlite3 ─────────────────────
// Usa sql.js (WebAssembly puro) — sin compilar, funciona en cualquier Node
class SqliteDB {
  constructor() { this._db = null; }

  async init() {
    const initSqlJs = require('sql.js');
    const SQL = await initSqlJs();

    if (fs.existsSync(DB_PATH)) {
      this._db = new SQL.Database(fs.readFileSync(DB_PATH));
    } else {
      this._db = new SQL.Database();
    }

    // Ejecutar esquema inicial
    this._exec(`
      CREATE TABLE IF NOT EXISTS licenses (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        key            TEXT    NOT NULL UNIQUE,
        client_name    TEXT    NOT NULL,
        client_email   TEXT    DEFAULT '',
        client_company TEXT    DEFAULT '',
        client_phone   TEXT    DEFAULT '',
        notes          TEXT    DEFAULT '',
        plan           TEXT    NOT NULL DEFAULT 'mensual',
        dias           INTEGER NOT NULL DEFAULT 30,
        starts_at      TEXT    NOT NULL,
        expires_at     TEXT    NOT NULL,
        price          REAL    DEFAULT 0,
        status         TEXT    NOT NULL DEFAULT 'active',
        machine_id     TEXT    DEFAULT NULL,
        validations    INTEGER DEFAULT 0,
        last_seen      TEXT    DEFAULT NULL,
        last_ip        TEXT    DEFAULT NULL,
        created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
        updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS renewals (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        license_id INTEGER NOT NULL,
        days_added INTEGER NOT NULL,
        old_expiry TEXT    NOT NULL,
        new_expiry TEXT    NOT NULL,
        amount     REAL    DEFAULT 0,
        note       TEXT    DEFAULT '',
        created_at TEXT    NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        type       TEXT NOT NULL,
        license_id INTEGER,
        lic_key    TEXT,
        client     TEXT,
        detail     TEXT,
        ip         TEXT,
        ts         TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_lic_key ON licenses(key);
      CREATE INDEX IF NOT EXISTS idx_lic_exp ON licenses(expires_at);
      CREATE INDEX IF NOT EXISTS idx_ev_ts   ON events(ts);
    `);

    this._save();
    console.log('[DB] sql.js listo →', DB_PATH);
  }

  // ── Internos ──────────────────────────────────────────────────
  _exec(sql) { this._db.run(sql); }

  _save() {
    try { fs.writeFileSync(DB_PATH, Buffer.from(this._db.export())); }
    catch(e) { console.error('[DB] Error al guardar:', e.message); }
  }

  // Convierte resultado de sql.js a array de objetos
  _toRows(results) {
    if (!results || !results.length) return [];
    const { columns, values } = results[0];
    return values.map(row => Object.fromEntries(columns.map((c, i) => [c, row[i]])));
  }

  // ── API pública (idéntica a better-sqlite3) ───────────────────

  // Ejecutar INSERT/UPDATE/DELETE — devuelve { lastInsertRowid }
  run(sql, params = []) {
    this._db.run(sql, params);
    const r = this._toRows(this._db.exec('SELECT last_insert_rowid() AS id'));
    this._save();
    return { lastInsertRowid: r[0]?.id ?? null };
  }

  // SELECT una fila
  get(sql, params = []) {
    return this._toRows(this._db.exec(sql, params))[0];
  }

  // SELECT todas las filas
  all(sql, params = []) {
    return this._toRows(this._db.exec(sql, params));
  }

  // prepare() — devuelve objeto con .get/.all/.run idéntico a better-sqlite3
  prepare(sql) {
    const self = this;
    return {
      get:  (...args) => self.get(sql, args.flat()),
      all:  (...args) => self.all(sql, args.flat()),
      run:  (...args) => self.run(sql, args.flat()),
    };
  }
}

// Instancia global — se usa igual que `db` de better-sqlite3
let db;

// ── Utils ─────────────────────────────────────────────────────────
const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().split('T')[0]; };
const daysLeft = (e) => Math.ceil((new Date(e + 'T23:59:59Z') - Date.now()) / 86400000);
const today    = () => new Date().toISOString().split('T')[0];
const nowSQL   = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const sign     = (payload) => ({ payload, sig: crypto.createHmac('sha256', CFG.SECRET).update(JSON.stringify(payload)).digest('hex') });
const getIP    = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '';

const logEv = (type, d = {}) => {
  try { db.prepare('INSERT INTO events(type,license_id,lic_key,client,detail,ip) VALUES(?,?,?,?,?,?)').run(type, d.id || null, d.key || null, d.client || null, d.detail || null, d.ip || null); }
  catch (_) {}
};

const genKey = () => {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const s = () => Array.from({ length: 4 }, () => c[Math.random() * c.length | 0]).join('');
  return `TECT-${s()}-${s()}-${s()}`;
};

// Busca key ignorando mayúsculas (sql.js no tiene COLLATE NOCASE en UNIQUE)
const findByKey = (key) => db.get('SELECT * FROM licenses WHERE UPPER(key)=UPPER(?)', [key.trim()]);

// ── Middleware ─────────────────────────────────────────────────────
expressApp.use(cors({ origin: '*' }));
expressApp.use(express.json());
expressApp.set('trust proxy', 1);

const sessions = new Map();
const apiLim   = rateLimit({ windowMs: 60000, max: 60, standardHeaders: true, legacyHeaders: false });

function auth(req, res, next) {
  const t = req.headers['x-token'] || req.query._t;
  if (!t || !sessions.has(t) || Date.now() > sessions.get(t)) {
    sessions.delete(t);
    return res.status(401).json({ error: 'Sesión expirada' });
  }
  next();
}

// ════════════════════════════════════════════════════════════════
//  RUTAS — API PÚBLICA
// ════════════════════════════════════════════════════════════════

expressApp.post('/api/validate', apiLim, (req, res) => {
  const { key, machineId, hostname, platform } = req.body;
  const ip = getIP(req);
  if (!key || !machineId) return res.json(sign({ valid: false, code: 'BAD_REQUEST', error: 'Parámetros faltantes.' }));

  const lic = findByKey(key);
  if (!lic) { logEv('not_found', { key, ip }); return res.json(sign({ valid: false, code: 'NOT_FOUND', error: 'Licencia no encontrada.' })); }
  if (lic.status === 'suspended') { logEv('suspended', { id: lic.id, key: lic.key, client: lic.client_name, ip }); return res.json(sign({ valid: false, code: 'SUSPENDED', error: 'Licencia suspendida.' })); }
  if (lic.status === 'revoked') return res.json(sign({ valid: false, code: 'REVOKED', error: 'Licencia revocada.' }));

  const dl = lic.plan === 'permanente' ? 9999 : daysLeft(lic.expires_at);
  if (lic.plan !== 'permanente' && dl < 0) { logEv('expired', { id: lic.id, key: lic.key, client: lic.client_name, ip }); return res.json(sign({ valid: false, code: 'EXPIRED', error: `Licencia vencida el ${lic.expires_at}.`, expiresAt: lic.expires_at, daysLeft: dl, graceDays: CFG.GRACE })); }

  if (lic.machine_id && lic.machine_id !== machineId) { logEv('machine_mismatch', { id: lic.id, key: lic.key, client: lic.client_name, ip }); return res.json(sign({ valid: false, code: 'MACHINE_MISMATCH', error: 'Licencia asociada a otra máquina.' })); }
  if (!lic.machine_id) { db.prepare('UPDATE licenses SET machine_id=?,updated_at=? WHERE id=?').run(machineId, nowSQL(), lic.id); logEv('machine_bound', { id: lic.id, key: lic.key, client: lic.client_name, ip, detail: `${hostname || '?'} (${platform || '?'})` }); }

  db.prepare('UPDATE licenses SET validations=validations+1,last_seen=?,last_ip=?,updated_at=? WHERE id=?').run(nowSQL(), ip, nowSQL(), lic.id);
  logEv('ok', { id: lic.id, key: lic.key, client: lic.client_name, ip, detail: `${dl === 9999 ? '∞' : dl}d` });
  return res.json(sign({ valid: true, code: 'OK', clientName: lic.client_name, clientCompany: lic.client_company, plan: lic.plan, daysLeft: dl === 9999 ? null : dl, expiresAt: lic.plan === 'permanente' ? null : lic.expires_at, graceDays: CFG.GRACE, serverTime: new Date().toISOString() }));
});

expressApp.get('/api/ping', (req, res) => res.json({ ok: true, ts: Date.now() }));

// ════════════════════════════════════════════════════════════════
//  RUTAS — API ADMIN
// ════════════════════════════════════════════════════════════════

expressApp.post('/admin/login', (req, res) => {
  if (req.body.password !== CFG.PASS) return res.status(401).json({ error: 'Contraseña incorrecta' });
  const token = crypto.randomBytes(28).toString('hex');
  sessions.set(token, Date.now() + 8 * 3600_000);
  res.json({ token });
});

expressApp.get('/admin/dashboard', auth, (req, res) => {
  const t = today();
  res.json({
    stats: {
      total:    (db.get('SELECT COUNT(*) n FROM licenses') || {}).n || 0,
      active:   (db.get(`SELECT COUNT(*) n FROM licenses WHERE status='active' AND (plan='permanente' OR expires_at>=?)`, [t]) || {}).n || 0,
      expired:  (db.get(`SELECT COUNT(*) n FROM licenses WHERE status='active' AND plan!='permanente' AND expires_at<?`, [t]) || {}).n || 0,
      suspended:(db.get(`SELECT COUNT(*) n FROM licenses WHERE status='suspended'`) || {}).n || 0,
      warning:  (db.get(`SELECT COUNT(*) n FROM licenses WHERE status='active' AND plan!='permanente' AND expires_at BETWEEN ? AND ?`, [t, addDays(t, 7)]) || {}).n || 0,
      valToday: (db.get(`SELECT COUNT(*) n FROM events WHERE type='ok' AND ts>=date('now')`) || {}).n || 0,
    },
    expiring: db.all(`SELECT * FROM licenses WHERE status='active' AND plan!='permanente' AND expires_at BETWEEN ? AND ? ORDER BY expires_at`, [t, addDays(t, 14)]),
    recent:   db.all(`SELECT * FROM events ORDER BY ts DESC LIMIT 25`),
  });
});

expressApp.get('/admin/licenses', auth, (req, res) => {
  const { q = '', status = '' } = req.query;
  const t = today();
  let all = db.all('SELECT * FROM licenses ORDER BY created_at DESC');
  if (q) { const w = q.toLowerCase(); all = all.filter(l => (l.key + l.client_name + (l.client_company || '') + (l.client_email || '')).toLowerCase().includes(w)); }
  if (status === 'active')    all = all.filter(l => l.status === 'active' && (l.plan === 'permanente' || l.expires_at >= t));
  if (status === 'expired')   all = all.filter(l => l.status === 'active' && l.plan !== 'permanente' && l.expires_at < t);
  if (status === 'warning')   all = all.filter(l => l.status === 'active' && l.plan !== 'permanente' && l.expires_at >= t && l.expires_at <= addDays(t, 7));
  if (status === 'suspended') all = all.filter(l => l.status === 'suspended');
  res.json(all);
});

expressApp.post('/admin/licenses', auth, (req, res) => {
  const { client_name, client_email = '', client_company = '', client_phone = '', notes = '', plan = 'mensual', dias = 30, starts_at, price = 0, key: ck } = req.body;
  if (!client_name) return res.status(400).json({ error: 'client_name requerido' });
  const k   = (ck || genKey()).toUpperCase().trim();
  const st  = starts_at || today();
  const exp = plan === 'permanente' ? '2099-12-31' : addDays(st, parseInt(dias));
  try {
    const r = db.prepare('INSERT INTO licenses(key,client_name,client_email,client_company,client_phone,notes,plan,dias,starts_at,expires_at,price) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(k, client_name, client_email, client_company, client_phone, notes, plan, parseInt(dias), st, exp, parseFloat(price) || 0);
    logEv('created', { id: r.lastInsertRowid, key: k, client: client_name });
    res.json({ ok: true, id: r.lastInsertRowid, key: k, expires_at: exp });
  } catch (e) {
    if (e.message.includes('UNIQUE')) return res.status(409).json({ error: 'Key duplicada' });
    res.status(500).json({ error: e.message });
  }
});

expressApp.patch('/admin/licenses/:id', auth, (req, res) => {
  const l = db.get('SELECT * FROM licenses WHERE id=?', [req.params.id]);
  if (!l) return res.status(404).json({ error: 'No encontrada' });
  const b = req.body, plan = b.plan || l.plan, dias = parseInt(b.dias) || l.dias, st = b.starts_at || l.starts_at;
  const exp = plan === 'permanente' ? '2099-12-31' : (b.expires_at || addDays(st, dias));
  db.prepare('UPDATE licenses SET client_name=?,client_email=?,client_company=?,client_phone=?,notes=?,plan=?,dias=?,starts_at=?,expires_at=?,price=?,status=?,updated_at=? WHERE id=?').run(b.client_name || l.client_name, b.client_email ?? l.client_email, b.client_company ?? l.client_company, b.client_phone ?? l.client_phone, b.notes ?? l.notes, plan, dias, st, exp, parseFloat(b.price) ?? l.price, b.status || l.status, nowSQL(), l.id);
  logEv('edited', { id: l.id, key: l.key, client: l.client_name });
  res.json({ ok: true });
});

expressApp.post('/admin/licenses/:id/renew', auth, (req, res) => {
  const l = db.get('SELECT * FROM licenses WHERE id=?', [req.params.id]);
  if (!l) return res.status(404).json({ error: 'No encontrada' });
  const n = parseInt(req.body.days) || 30;
  const base = daysLeft(l.expires_at) < 0 ? today() : l.expires_at;
  const newExp = addDays(base, n);
  db.prepare("UPDATE licenses SET expires_at=?,status='active',updated_at=? WHERE id=?").run(newExp, nowSQL(), l.id);
  db.prepare('INSERT INTO renewals(license_id,days_added,old_expiry,new_expiry,amount,note) VALUES(?,?,?,?,?,?)').run(l.id, n, l.expires_at, newExp, parseFloat(req.body.amount) || 0, req.body.note || '');
  logEv('renewed', { id: l.id, key: l.key, client: l.client_name, detail: `+${n}d → ${newExp}` });
  res.json({ ok: true, new_expiry: newExp });
});

expressApp.post('/admin/licenses/:id/suspend', auth, (req, res) => {
  const l = db.get('SELECT * FROM licenses WHERE id=?', [req.params.id]);
  if (!l) return res.status(404).json({ error: 'No encontrada' });
  const ns = l.status === 'suspended' ? 'active' : 'suspended';
  db.prepare('UPDATE licenses SET status=?,updated_at=? WHERE id=?').run(ns, nowSQL(), l.id);
  logEv(ns === 'suspended' ? 'suspended' : 'reactivated', { id: l.id, key: l.key, client: l.client_name });
  res.json({ ok: true, status: ns });
});

expressApp.post('/admin/licenses/:id/reset-machine', auth, (req, res) => {
  const l = db.get('SELECT * FROM licenses WHERE id=?', [req.params.id]);
  if (!l) return res.status(404).json({ error: 'No encontrada' });
  db.prepare('UPDATE licenses SET machine_id=NULL,updated_at=? WHERE id=?').run(nowSQL(), l.id);
  logEv('machine_reset', { id: l.id, key: l.key, client: l.client_name });
  res.json({ ok: true });
});

expressApp.delete('/admin/licenses/:id', auth, (req, res) => {
  const l = db.get('SELECT * FROM licenses WHERE id=?', [req.params.id]);
  if (!l) return res.status(404).json({ error: 'No encontrada' });
  db.prepare('DELETE FROM licenses WHERE id=?').run(l.id);
  logEv('deleted', { key: l.key, client: l.client_name });
  res.json({ ok: true });
});

expressApp.get('/admin/renewals/:id', auth, (req, res) =>
  res.json(db.all('SELECT * FROM renewals WHERE license_id=? ORDER BY created_at DESC', [req.params.id]))
);

expressApp.get('/admin/events', auth, (req, res) =>
  res.json(db.all('SELECT * FROM events ORDER BY ts DESC LIMIT 300'))
);

// ── Serve panel HTML ──────────────────────────────────────────────
const rendererPath = path.join(__dirname, 'renderer', 'index.html');
expressApp.get('/', (req, res) => {
  if (fs.existsSync(rendererPath)) return res.sendFile(rendererPath);
  res.send('<h1>renderer/index.html not found</h1>');
});

// ── Arranque async (sql.js necesita await) ────────────────────────
async function start() {
  db = new SqliteDB();
  await db.init();
  expressApp.listen(PORT, '127.0.0.1', () => {
    console.log(`[LicenseOS] http://127.0.0.1:${PORT}`);
  });
}

start().catch(e => { console.error('[LicenseOS] Error fatal:', e); process.exit(1); });
