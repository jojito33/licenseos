'use strict';
// ══════════════════════════════════════════════════════════════════
// license.js — Módulo de validación para TECNITEC (Electron)
// Colocar junto a main.js del proyecto
//
// Flujo:
//  1. Al arrancar → llama al servidor Render
//  2. Respuesta válida → verifica HMAC, guarda cache cifrado
//  3. Sin internet (Render dormido) → cache local hasta GRACE_DAYS
//  4. Venció o sin cache → retorna error con mensaje
// ══════════════════════════════════════════════════════════════════

const crypto  = require('crypto');
const https   = require('https');
const http    = require('http');
const fs      = require('fs');
const path    = require('path');
const os      = require('os');

// ── CONFIGURACIÓN ────────────────────────────────────────────────
// Estos valores se inyectan en el build de Electron via variables de entorno
// o se pueden hardcodear acá (menos seguro pero funciona para nivel medio)

const SERVER_URL = process.env.LICENSE_SERVER
  || 'https://licenseos.onrender.com';   // ← cambiá por tu URL de Render

const LICENSE_KEY = process.env.LICENSE_KEY
  || '6c11894c7cbf276c53dc098c7b44373a';           // ← la key de este cliente

// Mismo secret que LICENSE_SECRET en el servidor Render
// Para ofuscación: poner esto en un archivo separado que se genera en el build
// y no se comitea al repo
const HMAC_SECRET = process.env.LICENSE_SIGNING_SECRET
  || 'cambia_esto_por_64_hex_chars_aleatorios_ahora_mismo_ok';

const GRACE_DAYS  = 5;    // días de gracia sin internet
const TIMEOUT_MS  = 9000; // ms antes de dar timeout al servidor

// Cache cifrado (en home del usuario — persiste entre sesiones)
const CACHE_PATH  = path.join(os.homedir(), '.tecnitec_license_cache');

// ── MACHINE ID ───────────────────────────────────────────────────
// ID único de la máquina — derivado de hardware, estable entre reinicios
function getMachineId() {
  try {
    const nets = os.networkInterfaces();
    let mac = '';
    for (const ifaces of Object.values(nets)) {
      const live = (ifaces||[]).find(i => !i.internal && i.mac && i.mac !== '00:00:00:00:00:00');
      if (live) { mac = live.mac; break; }
    }
    const seed = `${os.hostname()}::${mac}::${os.platform()}::${os.arch()}`;
    return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32);
  } catch(e) {
    return crypto.createHash('sha256').update(os.hostname()).digest('hex').slice(0, 32);
  }
}

// ── CACHE CIFRADO ────────────────────────────────────────────────
const CACHE_ENC_KEY = crypto.createHash('sha256')
  .update(HMAC_SECRET.slice(0, 20) + os.hostname())
  .digest(); // 32 bytes para AES-256

function writeCache(data) {
  try {
    const iv  = crypto.randomBytes(16);
    const cip = crypto.createCipheriv('aes-256-cbc', CACHE_ENC_KEY, iv);
    const txt = JSON.stringify({ ...data, _cachedAt: Date.now(), _machineId: getMachineId() });
    const enc = Buffer.concat([cip.update(txt, 'utf8'), cip.final()]);
    fs.writeFileSync(CACHE_PATH, JSON.stringify({
      v: 1,
      iv:  iv.toString('hex'),
      enc: enc.toString('hex')
    }), 'utf8');
  } catch(e) { /* no crítico */ }
}

function readCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    if (raw.v !== 1) return null;
    const iv  = Buffer.from(raw.iv, 'hex');
    const enc = Buffer.from(raw.enc, 'hex');
    const dec = crypto.createDecipheriv('aes-256-cbc', CACHE_ENC_KEY, iv);
    const txt = Buffer.concat([dec.update(enc), dec.final()]).toString('utf8');
    return JSON.parse(txt);
  } catch(e) { return null; }
}

// ── VERIFICAR FIRMA HMAC ─────────────────────────────────────────
function checkSig(payload, sig) {
  try {
    const expected = crypto.createHmac('sha256', HMAC_SECRET)
      .update(JSON.stringify(payload)).digest('hex');
    // timingSafeEqual previene timing attacks
    return crypto.timingSafeEqual(
      Buffer.from(expected, 'hex'),
      Buffer.from(sig.padEnd(expected.length, '0').slice(0, expected.length), 'hex')
    );
  } catch(e) { return false; }
}

// ── HTTP POST ────────────────────────────────────────────────────
function post(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = JSON.stringify(body);
    const opts = {
      hostname: u.hostname,
      port:     u.port || (u.protocol === 'https:' ? 443 : 80),
      path:     u.pathname,
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout:  TIMEOUT_MS,
    };
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(opts, res => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch(e) { reject(new Error('Respuesta inválida del servidor')); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// ══════════════════════════════════════════════════════════════════
// validate() — función principal
// Llamar desde main.js de Electron antes de crear la ventana
//
// Retorna:
// {
//   valid: true/false,
//   source: 'server' | 'cache' | 'error',
//   code: 'OK' | 'EXPIRED' | 'SUSPENDED' | 'NOT_FOUND' | 'MACHINE_MISMATCH' | ...
//   daysLeft: número | null (permanente),
//   expiresAt: 'YYYY-MM-DD' | null,
//   clientName: string,
//   plan: string,
//   offline: bool,
//   daysOffline: número,
//   error: string (mensaje para mostrar al usuario)
// }
// ══════════════════════════════════════════════════════════════════
async function validate() {
  const machineId = getMachineId();

  // 1. Intentar servidor
  try {
    const res = await post(`${SERVER_URL}/api/validate`, {
      key:      LICENSE_KEY,
      machineId,
      hostname: os.hostname(),
      platform: `${os.platform()}/${os.arch()}`,
    });

    // Verificar firma HMAC
    if (!res || !res.payload || !res.sig)
      throw new Error('Respuesta sin estructura correcta');
    if (!checkSig(res.payload, res.sig))
      throw new Error('Firma inválida');

    const p = res.payload;

    if (!p.valid) {
      // Servidor confirmó que es inválida — NO usar cache, respetar decisión
      return {
        valid:  false,
        source: 'server',
        code:   p.code,
        error:  p.error || 'Licencia no válida.',
        daysLeft:  p.daysLeft,
        expiresAt: p.expiresAt,
      };
    }

    // Válida — guardar en cache para uso offline
    writeCache(p);
    return { ...p, valid: true, source: 'server', offline: false };

  } catch(networkErr) {
    // 2. Sin conexión (o Render dormido) → usar cache
    const cache = readCache();

    if (!cache) {
      return {
        valid:  false,
        source: 'error',
        code:   'NO_CACHE',
        error:  'No se pudo conectar al servidor de licencias\ny no hay datos de validación local.\n\nVerificá tu conexión a internet.',
      };
    }

    // Verificar que el cache es de esta máquina
    if (cache._machineId && cache._machineId !== machineId) {
      return {
        valid:  false,
        source: 'error',
        code:   'CACHE_MACHINE_MISMATCH',
        error:  'El cache de licencia no corresponde a esta máquina.',
      };
    }

    const daysSince = Math.floor((Date.now() - (cache._cachedAt || 0)) / 86400000);
    const grace     = cache.graceDays || GRACE_DAYS;

    // Superó el grace period
    if (daysSince > grace) {
      return {
        valid:       false,
        source:      'cache',
        code:        'GRACE_EXPIRED',
        error:       `Sin conexión al servidor de licencias\npor más de ${grace} días.\n\nConectate a internet y reiniciá la aplicación.`,
        graceDays:   grace,
        daysOffline: daysSince,
      };
    }

    // Verificar vencimiento según cache
    if (cache.expiresAt && cache.plan !== 'permanente') {
      const dl = Math.ceil((new Date(cache.expiresAt + 'T23:59:59Z') - Date.now()) / 86400000);
      if (dl < 0) {
        return {
          valid:     false,
          source:    'cache',
          code:      'EXPIRED_OFFLINE',
          error:     `Licencia vencida el ${cache.expiresAt}.\n\nContactá a tu proveedor para renovarla.`,
          expiresAt: cache.expiresAt,
        };
      }
    }

    // Cache válido — puede funcionar offline
    return {
      ...cache,
      valid:       true,
      source:      'cache',
      offline:     true,
      daysOffline: daysSince,
      graceDays:   grace,
      // Restar días offline al daysLeft del cache
      daysLeft:    cache.daysLeft != null ? Math.max(0, cache.daysLeft - daysSince) : cache.daysLeft,
    };
  }
}

module.exports = { validate, getMachineId };
