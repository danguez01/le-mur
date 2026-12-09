'use strict';
/**
 * Le Mur — livre d'or vivant pour soirées.
 * Serveur autonome : Express + stockage fichiers (aucune base de données).
 *
 * Une soirée « principale » (réglée par les variables ci-dessous, à la racine /) et, en option,
 * d'autres soirées isolées créées à la volée depuis /creer (adresse /s/<nom>/), chacune avec son
 * code, sa clé admin, son logo, ses photos et son export.
 *
 * Variables d'environnement :
 *   PORT         port d'écoute (défaut 3100)
 *   EVENT_NAME   nom affiché (défaut "La soirée")
 *   ADMIN_KEY    clé d'accès à /admin (OBLIGATOIRE en production)
 *   BASE_URL     URL publique, utilisée pour le QR code (ex. https://mur.exemple.com)
 *   DATA_DIR     dossier des données (défaut ./data) ; les autres soirées sont dans DATA_DIR/events/<nom>/
 *   PURGE_DAYS   suppression automatique après N jours (défaut 30, 0 = jamais)
 *   EVENT_GENDER pour qui est la soirée : m (un homme), f (une femme), p (plusieurs personnes). Défaut m.
 *                Les textes qui parlent de la ou des personnes fêtées s'accordent avec ce réglage.
 *   EVENT_CODE   code de soirée (24+ caractères aléatoires). S'il est défini, rien n'est
 *                visible sans lui : il est caché dans le QR code (/?c=<code>).
 *   HOST         interface d'écoute (défaut 127.0.0.1 : seul le reverse proxy y accède)
 *   ALLOW_OPEN   =1 pour autoriser un mur public (sans code) avec une BASE_URL https.
 *   SUPER_KEY    clé du propriétaire (16 caractères minimum) : active la page /creer pour créer, lister
 *                et supprimer des soirées. Sans elle, une seule soirée (comme avant). Elle ouvre aussi
 *                l'admin de chaque soirée.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const archiver = require('archiver');
const QRCode = require('qrcode');

const PORT = parseInt(process.env.PORT || '3100', 10);
const EVENT_NAME = (process.env.EVENT_NAME || 'La soirée').slice(0, 60);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const EVENTS_DIR = path.join(DATA_DIR, 'events');
const PURGE_DAYS = parseInt(process.env.PURGE_DAYS || '30', 10);
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const EVENT_CODE = process.env.EVENT_CODE || '';
const SUPER_KEY = process.env.SUPER_KEY || '';
const MAX_EVENTS = 50;
const MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024; // sous 5 Go libres, on refuse les nouvelles photos : le disque est partagé par toutes les soirées
const diskLow = () => { try { const f = fs.statfsSync(DATA_DIR); return f.bavail * f.bsize < MIN_FREE_BYTES; } catch (_) { return false; } };
const normGender = (g) => (['m', 'f', 'p'].includes(g) ? g : 'm');
const EVENT_GENDER = normGender(process.env.EVENT_GENDER);
if (process.env.EVENT_GENDER && process.env.EVENT_GENDER !== EVENT_GENDER) console.warn('[le-mur] EVENT_GENDER invalide (m, f ou p attendu) : "m" utilisé.');
// Mode "en ligne" (BASE_URL https) : refus de démarrer sans clé admin ni code de soirée.
if (/^https:\/\//.test(BASE_URL) && process.env.ALLOW_OPEN !== '1') {
  if (!EVENT_CODE) { console.error('[le-mur] EVENT_CODE manquant : refus de démarrer (ALLOW_OPEN=1 pour un mur public).'); process.exit(1); }
  if (!process.env.ADMIN_KEY) { console.error('[le-mur] ADMIN_KEY manquante : refus de démarrer.'); process.exit(1); }
}
if (EVENT_CODE && EVENT_CODE.length < 16) { console.error('[le-mur] EVENT_CODE trop court (16 caractères minimum).'); process.exit(1); }
if (SUPER_KEY && SUPER_KEY.length < 16) { console.error('[le-mur] SUPER_KEY trop courte (16 caractères minimum).'); process.exit(1); }
let ADMIN_KEY = process.env.ADMIN_KEY || '';
if (!ADMIN_KEY) {
  ADMIN_KEY = crypto.randomBytes(6).toString('hex');
  console.warn('[le-mur] ADMIN_KEY absente : clé temporaire générée -> ' + ADMIN_KEY);
}

const REACTIONS = ['❤️', '😂', '🔥', '👏', '😮'];
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

/* ---------- Logo de l'événement : un seul fichier <dossier>/logo.<ext> ---------- */
const LOGO_MAX = 1024 * 1024; // 1 Mo
const LOGO_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }; // pas de SVG : il peut contenir du code
// Type réel d'après le contenu du fichier, jamais d'après ce que le client annonce.
const logoSniff = (b) => {
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
};
// Valide une image data:URL de logo ; renvoie { buf, kind } ou { status, error }.
const parseLogo = (dataUrl) => {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return { status: 400, error: 'Format refusé : PNG, JPEG ou WebP uniquement.' };
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > LOGO_MAX) return { status: 413, error: 'Logo trop lourd : 1 Mo maximum.' };
  const kind = logoSniff(buf);
  if (!kind || kind !== (m[1] === 'jpeg' ? 'jpg' : m[1])) return { status: 400, error: "Le contenu du fichier n'est pas un PNG, un JPEG ou un WebP valide." };
  return { buf, kind };
};

/* ---------- Utilitaires communs ---------- */
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const cookieOf = (req, name) => {
  const c = String(req.headers.cookie || '').split(';').map((x) => x.trim()).find((x) => x.startsWith(name + '='));
  return c ? decodeURIComponent(c.slice(name.length + 1)) : '';
};
const keyOf = (req) => String(req.get('x-admin-key') || req.query.key || '');
const isSuper = (req) => !!SUPER_KEY && safeEq(keyOf(req), SUPER_KEY);

/* ---------- Limitation de débit (par IP) ---------- */
const hits = new Map();
function limiter(max, windowMs, name) {
  return (req, res, next) => {
    const key = req.ip + '|' + (name || req.baseUrl + '|' + req.path);
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Doucement ! Réessaie dans un instant.' });
    arr.push(now); hits.set(key, arr); next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 120000)) hits.delete(k); }, 60000);

/* ---------- Pages HTML : on y insère <base> pour que les adresses relatives suivent la soirée ---------- */
const PUBLIC_DIR = path.join(__dirname, 'public');
const PAGES = { '/': 'index.html', '/index.html': 'index.html', '/mur': 'mur.html', '/mur.html': 'mur.html', '/admin': 'admin.html', '/admin.html': 'admin.html', '/projection': 'projection.html', '/projection.html': 'projection.html' };
const pageKey = (p) => { const k = String(p).toLowerCase().replace(/\/+$/, ''); return k || '/'; };

/* ---------- Une soirée = un routeur isolé (état, code, clé admin, dossier, logo, SSE) ---------- */
// cfg : { slug ('' = soirée principale), name, gender, code, adminKey, dataDir, purgeDays }
function createEvent(cfg) {
  const slug = cfg.slug || '';
  const mount = slug ? '/s/' + slug : '';
  const ev = { slug, mount, cfg };
  const DIR = cfg.dataDir;
  const UPLOADS = path.join(DIR, 'uploads');
  const DB_FILE = path.join(DIR, 'posts.json');
  fs.mkdirSync(UPLOADS, { recursive: true });

  const logoFile = () => {
    for (const ext of Object.keys(LOGO_TYPES)) {
      const file = path.join(DIR, 'logo.' + ext);
      try { return { file, ext, mtime: fs.statSync(file).mtimeMs }; } catch (_) {}
    }
    return null;
  };
  const removeLogos = () => { for (const ext of Object.keys(LOGO_TYPES)) { try { fs.unlinkSync(path.join(DIR, 'logo.' + ext)); } catch (_) {} } };
  ev.setLogo = (buf, kind) => {
    const tmp = path.join(DIR, 'logo.tmp');
    try { fs.writeFileSync(tmp, buf); removeLogos(); fs.renameSync(tmp, path.join(DIR, 'logo.' + kind)); }
    catch (e) { try { fs.unlinkSync(tmp); } catch (_) {} return false; }
    return true;
  };

  /* Stockage */
  let posts = [];
  try {
    posts = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!Array.isArray(posts)) posts = [];
  } catch (_) { posts = []; }
  ev.count = () => posts.length;

  let saveTimer = null;
  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const tmp = DB_FILE + '.tmp';
      try {
        fs.writeFileSync(tmp, JSON.stringify(posts));
        fs.renameSync(tmp, DB_FILE);
      } catch (e) { console.error('[le-mur] écriture impossible', e.message); }
    }, 150);
  }
  ev.flushNow = () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(posts));
    fs.renameSync(tmp, DB_FILE);
  };
  ev.stopSaving = () => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } };

  // Adresses relatives (« uploads/… ») : elles suivent la balise <base> de la page, donc la soirée.
  const pub = (p) => ({
    id: p.id, name: p.name, text: p.text, image: p.image ? 'uploads/' + p.image : null,
    createdAt: p.createdAt, reactions: p.reactions || {}
  });

  function removePost(id) {
    const i = posts.findIndex((p) => p.id === id);
    if (i < 0) return false;
    const [p] = posts.splice(i, 1);
    if (p.image) fs.unlink(path.join(UPLOADS, p.image), () => {});
    saveSoon();
    broadcast('delete', { id });
    return true;
  }

  /* Temps réel (SSE) */
  const clients = new Set();
  function broadcast(type, data) {
    const msg = 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
    for (const res of clients) { try { res.write(msg); } catch (_) { clients.delete(res); } }
  }
  ev.ping = () => { for (const res of clients) { try { res.write(': ping\n\n'); } catch (_) { clients.delete(res); } } };
  ev.closeClients = () => { for (const res of clients) { try { res.end(); } catch (_) {} } clients.clear(); };

  ev.autoPurge = () => {
    if (!cfg.purgeDays || cfg.purgeDays < 1) return;
    const limit = Date.now() - cfg.purgeDays * 86400000;
    for (const p of [...posts]) if (p.createdAt < limit) removePost(p.id);
  };

  /* Accès */
  const isAdmin = (req) => { const k = keyOf(req); return !!k && !!cfg.adminKey && (safeEq(k, cfg.adminKey) || isSuper(req)); };
  const COOKIE = slug ? 'mur_code_' + slug : 'mur_code';
  const GATE_TOKEN = cfg.code ? crypto.createHmac('sha256', cfg.code).update('le-mur-gate').digest('hex') : '';
  const hasAccess = (req) => !cfg.code || safeEq(cookieOf(req, COOKIE), GATE_TOKEN);
  const grant = (req, res) => { if (cfg.code) res.append('Set-Cookie', COOKIE + '=' + GATE_TOKEN + '; Path=' + (mount || '/') + '; Max-Age=604800; HttpOnly; SameSite=Lax' + (req.secure ? '; Secure' : '')); };
  /* Télé appairée par code (voir /tv) : cookie signé sans état, lecture seule.
     Valeur exp.qr.HMAC(code de soirée, 'le-mur-tv|exp|qr') : survit à un redémarrage, invalide si le code change. */
  const TV_COOKIE = slug ? 'mur_tv_' + slug : 'mur_tv';
  const TV_MS = 24 * 3600 * 1000;
  const tvSig = (exp, qr) => crypto.createHmac('sha256', cfg.code || cfg.adminKey).update('le-mur-tv|' + exp + '|' + qr).digest('hex');
  ev.grantTv = (req, res, qr) => {
    const exp = Date.now() + TV_MS, q = qr ? '1' : '0';
    res.append('Set-Cookie', TV_COOKIE + '=' + exp + '.' + q + '.' + tvSig(exp, q) + '; Path=' + (mount || '/') + '; Max-Age=' + TV_MS / 1000 + '; HttpOnly; SameSite=Lax' + (req.secure ? '; Secure' : ''));
  };
  // Renvoie null (pas de télé valide) ou { qr: true|false }
  const tvOf = (req) => {
    const m = /^(\d{10,16})\.([01])\.([0-9a-f]{64})$/.exec(cookieOf(req, TV_COOKIE));
    if (!m || Number(m[1]) < Date.now() || Number(m[1]) > Date.now() + TV_MS + 60000) return null;
    return safeEq(m[3], tvSig(m[1], m[2])) ? { qr: m[2] === '1' } : null;
  };
  // Ce qu'une télé peut ouvrir, en GET seulement (forme normalisée, comme PUBLIC_EXACT)
  const TV_EXACT = new Set(['/projection', '/projection.html', '/api/config', '/api/posts', '/api/stream', '/logo', '/style.css', '/common.js', '/qr-tv.svg']);
  const tvAllowed = (p) => TV_EXACT.has(p) || p.startsWith('/uploads/') || p.startsWith('/fonts/');
  const gateHtml = () => GATE_HTML_A + (logoFile() ? '<img src="' + mount + '/logo" alt="" onerror="this.remove()" style="display:block;margin:0 auto 14px;height:72px;max-width:60vw;object-fit:contain">' : '') + GATE_HTML_B;
  const GATE_HTML_A = '<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Soirée privée</title></head><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#15101f;color:#fff;font-family:system-ui,sans-serif;text-align:center;padding:24px"><div>';
  const GATE_HTML_B = '<div style="font-size:56px">🔒</div><h1 style="font-size:24px">Soirée privée</h1><p style="color:#b9aed2;max-width:320px;margin:8px auto 0">Scanne le QR code affiché sur place pour participer.</p></div></body></html>';
  // Liste blanche : tout est protégé SAUF ce qui est explicitement public. La garde compare une forme
  // normalisée (décodée, en minuscules, sans // ni /../ ni / final) : Express ignore la casse (/API),
  // express.static décode l'adresse (/%6Dur) et accepte les // (//mur).
  const PUBLIC_EXACT = new Set(['/api/config', '/healthz', '/admin', '/admin.html', '/admin/export.zip', '/style.css', '/common.js', '/logo']);
  const normPath = (raw) => {
    let p = decodeURIComponent(raw).toLowerCase().replace(/\\/g, '/');
    p = path.posix.normalize('/' + p);
    return p.length > 1 ? p.replace(/\/+$/, '') : p;
  };
  // /api/admin/* et /admin/export.zip vérifient eux-mêmes la clé admin dans leur route.
  const isPublicPath = (p) => PUBLIC_EXACT.has(p) || p.startsWith('/api/admin/');
  const codeLimiter = limiter(30, 60000);

  const r = express.Router();
  r.use((req, res, next) => {
    if (!cfg.code) return next();
    if (req.method === 'GET' && req.query.c !== undefined) {
      return codeLimiter(req, res, () => {
        if (safeEq(req.query.c, cfg.code)) {
          grant(req, res);
          const u = new URL(req.originalUrl, 'http://x'); u.searchParams.delete('c');
          return res.redirect(302, u.pathname + u.search);
        }
        res.status(403).type('html').send(gateHtml());
      });
    }
    let p;
    try { p = normPath(req.path); } catch (_) { return res.status(400).end(); }
    if (hasAccess(req) || isAdmin(req)) return next();
    // Une télé appairée ne voit que la projection et ce qu'elle charge : ni page invité, ni admin, ni écriture.
    if (tvOf(req)) {
      if ((req.method === 'GET' || req.method === 'HEAD') && tvAllowed(p)) return next();
      res.set('Cache-Control', 'no-store');
      return res.status(403).json({ error: 'Écran de projection : lecture seule.' });
    }
    if (isPublicPath(p)) return next();
    res.set('Cache-Control', 'no-store');
    if (p.startsWith('/api/') || p.startsWith('/uploads/')) return res.status(401).json({ error: 'Code de soirée requis.' });
    res.status(403).type('html').send(gateHtml());
  });

  r.get('/api/config', (req, res) => {
    const l = logoFile();
    res.set('Cache-Control', 'no-store').json({ eventName: cfg.name, eventGender: cfg.gender, reactions: REACTIONS, purgeDays: cfg.purgeDays, logo: l ? 'logo?v=' + Math.round(l.mtime) : null });
  });

  r.get('/api/posts', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(posts.map(pub));
  });

  r.get('/api/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write('retry: 2000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });

  r.post('/api/posts', limiter(12, 60000), (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 30) || 'Anonyme';
    const text = clean(b.text, 280);
    const owner = clean(b.owner, 64);
    // Consentement obligatoire (case de la page invité) : refusé sans lui, même en appelant l'API directement.
    if (b.consent !== true) return res.status(400).json({ error: 'Coche la case de la page d\'accueil pour partager tes photos (recharge la page si besoin).' });
    let file = null;
    if (b.image) {
      if (diskLow()) return res.status(507).json({ error: 'Plus assez de place sur le serveur pour les photos.' });
      const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image));
      if (!m) return res.status(400).json({ error: 'Image invalide.' });
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > MAX_IMAGE_BYTES || buf.length < 100) return res.status(400).json({ error: 'Image trop lourde.' });
      const okMagic = (m[1] === 'jpeg' && buf[0] === 0xff && buf[1] === 0xd8) ||
        (m[1] === 'png' && buf[0] === 0x89 && buf[1] === 0x50) ||
        (m[1] === 'webp' && buf.slice(0, 4).toString() === 'RIFF');
      if (!okMagic) return res.status(400).json({ error: 'Image invalide.' });
      file = crypto.randomBytes(9).toString('hex') + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
      fs.writeFileSync(path.join(UPLOADS, file), buf);
    }
    if (!file && !text) return res.status(400).json({ error: 'Rien à poster.' });
    if (posts.length >= 3000) return res.status(507).json({ error: 'Le mur est plein.' });
    const post = {
      id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
      name, text, image: file, createdAt: Date.now(), reactions: {},
      ownerHash: owner ? crypto.createHash('sha256').update(owner).digest('hex') : null,
      consentAt: Date.now() // heure de l'accord, gardée avec la publication (export admin), jamais publiée
    };
    posts.push(post);
    saveSoon();
    broadcast('post', pub(post));
    res.json({ ok: true, post: pub(post) });
  });

  r.post('/api/posts/:id/react', limiter(60, 60000), (req, res) => {
    const emoji = String((req.body || {}).emoji || '');
    if (!REACTIONS.includes(emoji)) return res.status(400).json({ error: 'Réaction inconnue.' });
    const p = posts.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: 'Introuvable.' });
    p.reactions = p.reactions || {};
    p.reactions[emoji] = (p.reactions[emoji] || 0) + 1;
    saveSoon();
    broadcast('react', { id: p.id, reactions: p.reactions });
    res.json({ ok: true });
  });

  r.delete('/api/posts/:id', limiter(30, 60000), (req, res) => {
    const p = posts.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: 'Introuvable.' });
    const owner = clean(req.get('x-owner-token'), 64);
    const mine = owner && p.ownerHash && crypto.createHash('sha256').update(owner).digest('hex') === p.ownerHash;
    if (!mine && !isAdmin(req)) return res.status(403).json({ error: 'Interdit.' });
    removePost(p.id);
    res.json({ ok: true });
  });

  /* Admin */
  r.get('/api/admin/check', (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ ok: false });
    grant(req, res); // l'admin voit le mur dans son navigateur sans scanner
    res.json({ ok: true, count: posts.length });
  });
  ev.inviteUrl = (req) => (BASE_URL || (req.protocol + '://' + req.get('host'))) + mount + '/' + (cfg.code ? '?c=' + encodeURIComponent(cfg.code) : '');
  r.get('/api/admin/link', (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Interdit.' });
    res.set('Cache-Control', 'no-store').json({ url: ev.inviteUrl(req), protected: !!cfg.code });
  });

  r.get('/admin/export.zip', (req, res) => {
    if (!isAdmin(req)) return res.status(403).send('Interdit');
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="' + (slug ? 'le-mur-' + slug : 'le-mur') + '-export.zip"' });
    const zip = archiver('zip', { zlib: { level: 1 } });
    zip.on('error', () => res.end());
    zip.pipe(res);
    zip.append(JSON.stringify(posts.map((p) => ({ ...pub(p), consentAt: p.consentAt || null })), null, 2), { name: 'posts.json' });
    for (const p of posts) if (p.image) zip.file(path.join(UPLOADS, p.image), { name: 'photos/' + p.image });
    zip.finalize();
  });

  r.post('/api/admin/purge', (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Interdit.' });
    if ((req.body || {}).confirm !== 'EFFACER') return res.status(400).json({ error: 'Confirmation manquante.' });
    for (const p of [...posts]) removePost(p.id);
    res.json({ ok: true });
  });

  /* Logo */
  r.get('/logo', (req, res) => { // public : le logo n'est pas sensible
    const l = logoFile();
    if (!l) return res.status(404).end();
    res.set('Cache-Control', 'no-cache');
    res.sendFile(l.file);
  });
  r.post('/api/admin/logo', (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Interdit.' });
    const lg = parseLogo((req.body || {}).image);
    if (!lg.buf) return res.status(lg.status).json({ error: lg.error });
    if (!ev.setLogo(lg.buf, lg.kind)) return res.status(500).json({ error: 'Écriture impossible.' });
    const l = logoFile();
    res.json({ ok: true, logo: 'logo?v=' + Math.round(l.mtime) });
  });
  r.delete('/api/admin/logo', (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Interdit.' });
    removeLogos();
    res.json({ ok: true });
  });

  /* QR code */
  r.get('/qr.svg', async (req, res) => {
    if (!isAdmin(req)) return res.status(403).send('Interdit'); // le QR contient le code de soirée
    try {
      const svg = await QRCode.toString(ev.inviteUrl(req), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      res.set({ 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }).send(svg);
    } catch (e) { res.status(500).end(); }
  });

  // QR d'invitation pour une télé appairée, seulement si l'organisateur l'a autorisé (qr dans le cookie signé)
  r.get('/qr-tv.svg', async (req, res) => {
    const tv = tvOf(req);
    if (!isAdmin(req) && !(tv && tv.qr)) return res.status(403).send('Interdit');
    try {
      const svg = await QRCode.toString(ev.inviteUrl(req), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      res.set({ 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }).send(svg);
    } catch (e) { res.status(500).end(); }
  });

  // L'organisateur saisit le code à 6 chiffres affiché sur la télé
  r.post('/api/admin/tv', limiter(10, 60000, 'tv-code'), (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Interdit.' });
    const b = req.body || {};
    const code = String(b.code || '').replace(/\D/g, '');
    if (code.length !== 6) return res.status(400).json({ error: 'Le code fait 6 chiffres.' });
    const pair = tvPairs.findPending(code);
    if (!pair) return res.status(404).json({ error: 'Code inconnu ou expiré : relance la page sur la télé.' });
    pair.bound = { slug, qr: b.qr === true };
    res.json({ ok: true });
  });

  /* Pages et fichiers */
  r.get(Object.keys(PAGES), (req, res, next) => {
    const f = PAGES[pageKey(req.path)];
    if (!f) return next();
    fs.readFile(path.join(PUBLIC_DIR, f), 'utf8', (err, html) => {
      if (err) return next();
      res.set('Cache-Control', 'no-cache').type('html').send(html.replace('<head>', '<head><base href="' + mount + '/">'));
    });
  });
  r.get(['/creer', '/creer.html', '/tv.html'], (req, res) => res.status(404).type('text').send('Introuvable')); // page propriétaire : racine seulement
  r.use('/uploads', express.static(UPLOADS, { maxAge: '7d', immutable: true, index: false, dotfiles: 'deny' }));
  // Pages, scripts et styles : le navigateur revérifie à chaque chargement (le serveur répond 304 si rien n'a changé),
  // pour qu'une retouche soit visible tout de suite chez les invités. Le reste de public/ (logo, polices…) garde 5 min.
  r.use(express.static(PUBLIC_DIR, {
    extensions: ['html'], maxAge: '5m',
    setHeaders: (res, file) => { if (/\.(html|js|css)$/i.test(file)) res.setHeader('Cache-Control', 'no-cache'); }
  }));

  ev.router = r;
  return ev;
}

/* ---------- Registre des soirées ---------- */
const events = new Map(); // nom -> soirée (hors soirée principale)
const main = createEvent({ slug: '', name: EVENT_NAME, gender: EVENT_GENDER, code: EVENT_CODE, adminKey: ADMIN_KEY, dataDir: DATA_DIR, purgeDays: PURGE_DAYS });
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,29}$/;
const eventFile = (slug) => path.join(EVENTS_DIR, slug, 'event.json');

try {
  for (const d of fs.readdirSync(EVENTS_DIR, { withFileTypes: true })) {
    if (!d.isDirectory() || !SLUG_RE.test(d.name)) continue;
    try {
      const c = JSON.parse(fs.readFileSync(eventFile(d.name), 'utf8'));
      // Un fichier sans code ou sans clé valides ouvrirait la soirée à tout le monde : on l'ignore.
      if (String(c.code || '').length < 16 || String(c.adminKey || '').length < 16) throw new Error('code ou clé admin absents ou trop courts, soirée non chargée');
      events.set(d.name, createEvent({ slug: d.name, name: clean(c.name, 60) || 'La soirée', gender: normGender(c.gender), code: String(c.code || ''), adminKey: String(c.adminKey || ''), dataDir: path.join(EVENTS_DIR, d.name), purgeDays: Number.isFinite(c.purgeDays) ? c.purgeDays : PURGE_DAYS, createdAt: c.createdAt || 0 }));
    } catch (e) { console.warn('[le-mur] soirée ignorée (' + d.name + ') : ' + e.message); }
  }
} catch (_) { /* pas encore de dossier events */ }

const slugify = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '');

/* ---------- Appairage des télés : code à 6 chiffres, en mémoire, 5 minutes ---------- */
const tvPairs = (() => {
  const map = new Map(); // pairId -> { code, exp, bound: null | { slug, qr } }
  const TTL = 5 * 60 * 1000, MAX = 500;
  const purge = () => { const now = Date.now(); for (const [k, v] of map) if (v.exp < now) map.delete(k); };
  setInterval(purge, 30000).unref();
  return {
    TTL,
    get: (id) => { const v = map.get(id); return v && v.exp >= Date.now() ? v : null; },
    del: (id) => map.delete(id),
    create() {
      purge();
      if (map.size >= MAX) return null;
      const used = new Set([...map.values()].map((v) => v.code));
      let code;
      do code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); while (used.has(code));
      const id = crypto.randomBytes(32).toString('hex');
      const v = { code, exp: Date.now() + TTL, bound: null };
      map.set(id, v);
      return [id, v];
    },
    // Un code lié ou expiré ne resert jamais ; comparaison à temps constant
    findPending(code) {
      const now = Date.now(); let hit = null;
      for (const v of map.values()) if (!v.bound && v.exp >= now && safeEq(v.code, code)) hit = v;
      return hit;
    }
  };
})();

/* ---------- App ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Accel-Buffering', 'no');
  next();
});
app.use(express.json({ limit: '5mb' }));
app.get('/healthz', (req, res) => res.json({ ok: true }));

/* ---------- Télé : /tv affiche un code, /tv/etat attend la validation dans l'admin (adresses racine, communes à toutes les soirées) ---------- */
const PAIR_COOKIE = 'mur_tv_pair';
const pairOf = (req) => { const id = cookieOf(req, PAIR_COOKIE); return /^[0-9a-f]{64}$/.test(id) ? [id, tvPairs.get(id)] : [id, null]; };
const tvNew = limiter(5, 60000, 'tv-new');
app.get(['/tv', '/tv/'], (req, res) => {
  const send = () => res.set('Cache-Control', 'no-store').sendFile(path.join(PUBLIC_DIR, 'tv.html'));
  const [, cur] = pairOf(req);
  if (cur && !cur.bound) return send(); // déjà un code en attente : on le garde (rechargement de page)
  tvNew(req, res, () => {
    const made = tvPairs.create();
    if (!made) return res.status(503).type('text').send('Trop de télés en attente, réessaie dans quelques minutes.');
    res.append('Set-Cookie', PAIR_COOKIE + '=' + made[0] + '; Path=/tv; Max-Age=' + tvPairs.TTL / 1000 + '; HttpOnly; SameSite=Lax' + (req.secure ? '; Secure' : ''));
    send();
  });
});
app.get('/tv/etat', limiter(40, 60000, 'tv-etat'), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const [id, p] = pairOf(req);
  if (!p) return res.json({ state: 'expired' });
  if (!p.bound) return res.json({ state: 'pending', code: p.code, expiresIn: Math.max(0, Math.round((p.exp - Date.now()) / 1000)) });
  const e = p.bound.slug ? events.get(p.bound.slug) : main;
  tvPairs.del(id);
  res.append('Set-Cookie', PAIR_COOKIE + '=; Path=/tv; Max-Age=0; HttpOnly; SameSite=Lax' + (req.secure ? '; Secure' : ''));
  if (!e) return res.json({ state: 'expired' });
  e.grantTv(req, res, p.bound.qr);
  res.json({ state: 'linked', url: e.mount + '/projection' });
});

/* ---------- Propriétaire : créer, lister, supprimer des soirées (actif seulement avec SUPER_KEY) ---------- */
const superOnly = (req, res, next) => (isSuper(req) ? next() : res.status(403).json({ error: 'Interdit.' }));
const eventInfo = (req, e) => ({
  slug: e.slug, name: e.cfg.name, gender: e.cfg.gender, posts: e.count(), purgeDays: e.cfg.purgeDays, createdAt: e.cfg.createdAt || null,
  root: !e.slug,
  inviteUrl: e.inviteUrl(req),
  adminUrl: (BASE_URL || (req.protocol + '://' + req.get('host'))) + e.mount + '/admin?key=' + encodeURIComponent(e.cfg.adminKey),
  projectionUrl: (BASE_URL || (req.protocol + '://' + req.get('host'))) + e.mount + '/projection',
  qrUrl: (BASE_URL || (req.protocol + '://' + req.get('host'))) + e.mount + '/qr.svg?key=' + encodeURIComponent(e.cfg.adminKey)
});
if (SUPER_KEY) {
  const sl = limiter(60, 60000);
  app.get(['/creer', '/creer.html'], (req, res) => {
    if (req.path !== '/creer') return res.redirect(302, '/creer'); // adresses relatives : une seule forme d'adresse
    if (/\/creer\/+(\?|$)/.test(req.originalUrl)) return res.redirect(302, '/creer');
    res.set('Cache-Control', 'no-cache').sendFile(path.join(PUBLIC_DIR, 'creer.html'));
  });
  app.get('/api/events', sl, superOnly, (req, res) => {
    res.set('Cache-Control', 'no-store').json([eventInfo(req, main), ...[...events.values()].map((e) => eventInfo(req, e))]);
  });
  app.post('/api/events', sl, superOnly, (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 60);
    if (!name) return res.status(400).json({ error: 'Donne un nom à la soirée.' });
    if (events.size >= MAX_EVENTS) return res.status(409).json({ error: 'Trop de soirées (' + MAX_EVENTS + ' au maximum). Supprime-en une.' });
    const slug = slugify(b.slug || name);
    if (!SLUG_RE.test(slug)) return res.status(400).json({ error: 'Nom d\'adresse invalide (lettres, chiffres et tirets, 2 à 30 caractères).' });
    if (events.has(slug)) return res.status(409).json({ error: 'Cette adresse existe déjà : choisis-en une autre.' });
    let logo = null;
    if (b.logo) { logo = parseLogo(b.logo); if (!logo.buf) return res.status(logo.status).json({ error: logo.error }); }
    const days = b.purgeDays === undefined || b.purgeDays === '' ? Math.min(Math.max(PURGE_DAYS, 1), 90) : parseInt(b.purgeDays, 10);
    if (!Number.isFinite(days) || days < 1 || days > 90) return res.status(400).json({ error: 'Durée de conservation invalide (1 à 90 jours).' });
    const meta = { slug, name, gender: normGender(b.gender), code: crypto.randomBytes(16).toString('hex'), adminKey: crypto.randomBytes(12).toString('hex'), purgeDays: days, createdAt: Date.now() };
    const dir = path.join(EVENTS_DIR, slug);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(eventFile(slug), JSON.stringify(meta, null, 2), { mode: 0o600 });
    } catch (e) { return res.status(500).json({ error: 'Écriture impossible.' }); }
    const e = createEvent({ ...meta, dataDir: dir });
    if (logo) e.setLogo(logo.buf, logo.kind);
    events.set(slug, e);
    res.json({ ok: true, event: eventInfo(req, e) });
  });
  app.delete('/api/events/:slug', sl, superOnly, (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase();
    const e = events.get(slug);
    if (!e) return res.status(404).json({ error: 'Introuvable.' });
    if ((req.body || {}).confirm !== slug) return res.status(400).json({ error: 'Confirmation manquante : renvoie le nom de l\'adresse.' });
    events.delete(slug);
    e.stopSaving(); e.closeClients();
    try { fs.rmSync(path.join(EVENTS_DIR, slug), { recursive: true, force: true }); } catch (err) { return res.status(500).json({ error: 'Suppression partielle : ' + err.message }); }
    res.json({ ok: true });
  });
}

/* ---------- Soirées supplémentaires : /s/<nom>/… ; une adresse inconnue ne révèle rien ---------- */
app.use('/s/:slug', (req, res, next) => {
  const e = events.get(String(req.params.slug).toLowerCase());
  if (!e) return res.status(404).type('text').send('Introuvable');
  e.router(req, res, (err) => (err ? next(err) : res.status(404).type('text').send('Introuvable'))); // jamais de repli sur la soirée principale
});
app.use(main.router);

/* ---------- Tâches périodiques et arrêt propre ---------- */
const all = () => [main, ...events.values()];
setInterval(() => all().forEach((e) => e.ping()), 25000);
const purgeAll = () => all().forEach((e) => e.autoPurge());
purgeAll();
setInterval(purgeAll, 3600000);
const stop = () => { for (const e of all()) { try { e.flushNow(); } catch (_) {} } process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => console.log('[le-mur] http://' + HOST + ':' + PORT + '  (' + EVENT_NAME + ', ' + main.count() + ' posts, code de soirée ' + (EVENT_CODE ? 'ACTIF' : 'ABSENT : mur public') + (SUPER_KEY ? ', ' + events.size + ' autre(s) soirée(s)' : '') + ')'));
