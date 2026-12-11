#!/usr/bin/env node
/**
 * Localización de imágenes de producto (KronoSolo).
 *
 * Principio: la web nunca carga fotos desde el proveedor en tiempo de visita.
 *   proveedor → descarga/copia validada → public/images/products/<slug>.<ext>
 *   → commit/deploy → el navegador la pide al dominio de KronoSolo.
 *
 * Datos:
 *   - data/products.json  `images[0]`            → ruta local que se renderiza.
 *   - data/products.json  `imagen_original_url`  → URL del proveedor, solo trazabilidad.
 *   - data/image-localization.json               → manifest: procedencia, sha256,
 *     dimensiones, evidencia y estado de cada imagen localizada por este script.
 *
 * Subcomandos (sin dependencias nuevas; `sharp` es opcional):
 *   audit     Inventario de todas las imágenes + clasificación de candidatos.
 *             No modifica nada. Escribe reports/image-localization/*.csv
 *   localize  Aplica solo EXACT_MATCH (y VERIFIED_LOCAL sin cambios).
 *             --dry-run  --limit N  --only <slug>[,<slug>]  --source-repo <dir>
 *   validate  Comprobaciones pre-build. Exit 1 si hay errores bloqueantes:
 *             archivo localizado inexistente, sha256 distinto, ruta con mayúsculas
 *             distintas, 0 bytes, HTML con extensión de imagen, formato no
 *             decodificable, colisión de rutas, producto del manifest que no
 *             apunta a su archivo. Las imágenes externas restantes se listan
 *             como aviso (no bloquean).
 *
 * Exit codes: 0 ok · 1 validación fallida / error técnico · 2 uso incorrecto.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRODUCTS = path.join(ROOT, 'data', 'products.json');
const MANIFEST = path.join(ROOT, 'data', 'image-localization.json');
const PUBLIC = path.join(ROOT, 'public');
const LOCAL_DIR = '/images/products/';
const REPORT_DIR = path.join(ROOT, 'reports', 'image-localization');
const SITE_HOST = 'www.kronosolopromocionales.com';
const DEFAULT_SOURCE_REPO = path.resolve(ROOT, '..', '..', '..', 'PG', 'PROMOGIMMICKS', 'promogimmicks-fullstack-commerce');
// Hosts del proveedor desde los que se permite descargar (si responden).
const PROVIDER_HOSTS = /(^|\.)(cataprom\.com|catalogospromocionales\.com|firebasestorage\.googleapis\.com)$/;
const MIN_SIDE = 200;      // px: por debajo no se acepta como foto principal
const MAX_SIDE = 1200;     // px: solo se reduce si hay sharp; nunca se amplía

// ───────────────────────── utilidades ─────────────────────────
const args = process.argv.slice(2);
const cmd = args[0];
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/\[m[aá]s\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
// Nombre comparable: mismos tokens finales que quita src/lib/product-display.ts#displayName
// ("[más]", "Oferta", "Nuevo", "Precio Bomba" al FINAL del nombre), nunca en medio.
const TRAILING_PROMO = /(?:\s+)(?:oferta|nuevo|precio bomba)$/;
const nameKey = (s) => { let n = fold(s), prev; do { prev = n; n = n.replace(TRAILING_PROMO, '').trim(); } while (n !== prev); return n; };
const idFromUrl = (u) => (String(u || '').match(/\/images\/productos\/(\d+)\.(?:jpe?g|png|webp)$/i) || [])[1] || null;
const idFromSlug = (s) => (String(s || '').match(/-(\d+)$/) || [])[1] || null;
const isRemote = (u) => /^https?:\/\//i.test(String(u || ''));
const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };

function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return { raw, data: JSON.parse(raw.replace(/^﻿/, '')) };
}
// Escribe JSON con el mismo formato que el original (2 espacios, EOL del archivo), de forma atómica.
function writeJsonLike(file, data, likeRaw) {
  const crlf = likeRaw ? likeRaw.includes('\r\n') : true;
  let out = JSON.stringify(data, null, 2);
  if (crlf) out = out.replace(/\n/g, '\r\n');
  out += crlf ? '\r\n' : '\n';
  atomicWrite(file, out);
}
function atomicWrite(file, content) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}
function csv(file, rows, cols) {
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n') + '\n');
}

// ─────────────── inspección estructural de imágenes (sin dependencias) ───────────────
// Devuelve { ok, format, width, height, reason }. Comprueba magic bytes, cabecera con
// dimensiones y marcador de fin (detecta archivos truncados y HTML disfrazado).
export function inspectImage(buf) {
  if (!buf || buf.length === 0) return { ok: false, reason: 'EMPTY' };
  const head = buf.subarray(0, 512).toString('latin1').trimStart().toLowerCase();
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<?xml') || head.startsWith('<')) {
    return { ok: false, reason: 'HTML_OR_TEXT' };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let i = 2, width = 0, height = 0;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        height = buf.readUInt16BE(i + 5); width = buf.readUInt16BE(i + 7); break;
      }
      i += 2 + len;
    }
    const tail = buf.subarray(Math.max(0, buf.length - 32));
    const hasEoi = tail.includes(Buffer.from([0xff, 0xd9]));
    if (!width || !height) return { ok: false, format: 'jpeg', reason: 'JPEG_NO_SOF' };
    if (!hasEoi) return { ok: false, format: 'jpeg', width, height, reason: 'JPEG_TRUNCATED' };
    return { ok: true, format: 'jpeg', width, height };
  }
  // PNG
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
    const hasIend = buf.subarray(Math.max(0, buf.length - 16)).includes(Buffer.from('IEND'));
    if (!hasIend) return { ok: false, format: 'png', width, height, reason: 'PNG_TRUNCATED' };
    return { ok: !!(width && height), format: 'png', width, height, reason: width && height ? undefined : 'PNG_NO_SIZE' };
  }
  // WebP
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    const riff = buf.readUInt32LE(4) + 8;
    if (riff !== buf.length) return { ok: false, format: 'webp', reason: 'WEBP_SIZE_MISMATCH' };
    const chunk = buf.subarray(12, 16).toString('latin1');
    let width = 0, height = 0;
    if (chunk === 'VP8 ') { width = buf.readUInt16LE(26) & 0x3fff; height = buf.readUInt16LE(28) & 0x3fff; }
    else if (chunk === 'VP8L') { const b = buf.readUInt32LE(21); width = (b & 0x3fff) + 1; height = ((b >> 14) & 0x3fff) + 1; }
    else if (chunk === 'VP8X') { width = buf.readUIntLE(24, 3) + 1; height = buf.readUIntLE(27, 3) + 1; }
    return { ok: !!(width && height), format: 'webp', width, height, reason: width && height ? undefined : 'WEBP_NO_SIZE' };
  }
  return { ok: false, reason: 'UNKNOWN_FORMAT' };
}
const EXT = { jpeg: 'jpg', png: 'png', webp: 'webp' };
const CTYPE = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

// Mapa exacto (sensible a mayúsculas) de archivos bajo public/, para detectar rutas que
// solo existen en Windows/macOS por ser case-insensitive y romperían en Linux (Netlify).
const dirCache = new Map();
function exactExists(publicPath) {
  const rel = publicPath.replace(/^\/+/, '');
  const parts = rel.split('/');
  let dir = PUBLIC;
  for (let i = 0; i < parts.length; i++) {
    if (!dirCache.has(dir)) { try { dirCache.set(dir, new Set(fs.readdirSync(dir))); } catch { dirCache.set(dir, new Set()); } }
    const set = dirCache.get(dir);
    if (!set.has(parts[i])) {
      const ci = [...set].find((n) => n.toLowerCase() === parts[i].toLowerCase());
      return { exists: false, caseMismatch: !!ci, actual: ci || null };
    }
    dir = path.join(dir, parts[i]);
  }
  return { exists: true, caseMismatch: false };
}

// ─────────────── repositorio de referencia (solo lectura, solo candidatos) ───────────────
function loadSourceRepo(dir) {
  const file = path.join(dir, 'data', 'products.json');
  if (!fs.existsSync(file)) return null;
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bySlug = new Map(), byId = new Map();
  for (const p of list) {
    const rec = {
      slug: p.slug, name: p.nombre ?? p.name, category: p.categoria_slug ?? p.categoryId ?? null,
      local: p.imagen_url ?? (Array.isArray(p.images) ? p.images[0] : null), original: p.imagen_original_url ?? null,
    };
    rec.file = rec.local && !isRemote(rec.local) ? path.join(dir, 'public', rec.local.replace(/^\/+/, '')) : null;
    rec.origId = idFromUrl(rec.original);
    bySlug.set(rec.slug, rec);
    if (rec.origId) { if (!byId.has(rec.origId)) byId.set(rec.origId, []); byId.get(rec.origId).push(rec); }
  }
  return { dir, name: path.basename(dir), bySlug, byId };
}

// ─────────────── clasificación ───────────────
// Estados: VERIFIED_LOCAL · EXACT_MATCH · PROBABLE_MATCH · NO_MATCH · SOURCE_UNAVAILABLE ·
//          INVALID_IMAGE · MANUAL_REVIEW. Solo VERIFIED_LOCAL y EXACT_MATCH se aplican.
function classifyAuto(p, src, hostStatus) {
  const current = p.images?.[0] ?? '';
  const row = {
    slug: p.slug, nombre: p.name, sku_o_referencia: p.referencia_proveedor || p.reference || idFromSlug(p.slug) || '',
    categoria: p.categoryId, current_image_url: current, source_domain: isRemote(current) ? hostOf(current) : (current ? 'local' : ''),
    is_local: current && !isRemote(current) ? 'yes' : 'no', local_file_exists: '', http_or_source_status: '',
    proposed_local_path: '', match_status: '', candidate_source: '', candidate_sha256: '', candidate_bytes: '',
    candidate_dims: '', notes: '',
  };
  if (!current) { row.match_status = 'NO_MATCH'; row.notes = 'sin imagen en images[]'; return row; }
  if (!isRemote(current)) {
    const e = exactExists(current);
    row.local_file_exists = e.exists ? 'yes' : (e.caseMismatch ? `case-mismatch:${e.actual}` : 'no');
    if (e.exists) {
      const buf = fs.readFileSync(path.join(PUBLIC, current.replace(/^\/+/, '')));
      const ins = inspectImage(buf);
      row.match_status = ins.ok ? 'VERIFIED_LOCAL' : 'INVALID_IMAGE';
      row.http_or_source_status = ins.ok ? `${ins.format} ${ins.width}x${ins.height}` : ins.reason;
    } else { row.match_status = 'NO_MATCH'; row.notes = 'ruta local inexistente'; }
    return row;
  }
  // Imagen remota.
  const host = hostOf(current);
  row.http_or_source_status = hostStatus.get(host) ?? 'no comprobado';
  const remoteId = idFromUrl(current), slugId = idFromSlug(p.slug);
  const cand = src?.bySlug.get(p.slug) ?? null;
  const sameIdOther = remoteId && src?.byId.get(remoteId)?.filter((c) => c.slug !== p.slug) || [];
  if (!cand) {
    if (sameIdOther.length) {
      row.match_status = 'PROBABLE_MATCH';
      row.candidate_source = sameIdOther.map((c) => `${src.name}:${c.local}`).join(' | ');
      row.notes = `mismo ID de proveedor ${remoteId} con otro slug en ${src.name}; requiere revisión`;
    } else {
      row.match_status = /OK/.test(row.http_or_source_status) ? 'NO_MATCH' : 'SOURCE_UNAVAILABLE';
      row.notes = src ? `sin copia en ${src.name}` : 'sin repositorio de referencia';
    }
    return row;
  }
  row.candidate_source = `${src.name}:${cand.local}`;
  const conflicts = [], signals = [];
  signals.push('slug idéntico');
  const ids = { remoteId, slugId, candOrigId: cand.origId, candSlugId: idFromSlug(cand.slug) };
  const idVals = Object.values(ids).filter(Boolean);
  if (idVals.length === 4 && new Set(idVals).size === 1) signals.push(`ID proveedor ${remoteId} coincide en URL, slug y origen del candidato`);
  else conflicts.push(`IDs no concuerdan ${JSON.stringify(ids)}`);
  if (fold(cand.name) === fold(p.name)) signals.push('nombre normalizado idéntico');
  else if (nameKey(cand.name) === nameKey(p.name)) signals.push('nombre idéntico salvo sufijo promocional final (Oferta/Nuevo/Precio Bomba)');
  else conflicts.push(`nombre distinto: "${cand.name}"`);
  const catOk = cand.category === p.categoryId;
  if (catOk) signals.push(`categoría ${p.categoryId}`);
  if (!cand.file || !fs.existsSync(cand.file)) { row.match_status = 'NO_MATCH'; row.notes = `candidato sin archivo local (${cand.local})`; return row; }
  const buf = fs.readFileSync(cand.file);
  const ins = inspectImage(buf);
  row.candidate_sha256 = sha256(buf); row.candidate_bytes = buf.length;
  row.candidate_dims = ins.width ? `${ins.width}x${ins.height}` : '';
  if (!ins.ok) { row.match_status = 'INVALID_IMAGE'; row.notes = `candidato inválido: ${ins.reason}`; return row; }
  if (Math.min(ins.width, ins.height) < MIN_SIDE) { row.match_status = 'MANUAL_REVIEW'; row.notes = `candidato pequeño ${ins.width}x${ins.height}`; return row; }
  row.proposed_local_path = `${LOCAL_DIR}${p.slug}.${EXT[ins.format]}`;
  if (conflicts.length) { row.match_status = 'MANUAL_REVIEW'; row.notes = conflicts.join('; '); return row; }
  if (!catOk) { row.match_status = 'PROBABLE_MATCH'; row.notes = `${signals.join('; ')}; categoría distinta en ${src.name}: ${cand.category}`; return row; }
  row.match_status = 'EXACT_MATCH';
  row.notes = signals.join('; ');
  return row;
}
function classify(p, src, hostStatus, overrides = {}) {
  const row = classifyAuto(p, src, hostStatus);
  return row.is_local === 'yes' ? row : applyOverride(row, overrides);
}

// Decisión humana registrada en el manifest (review_overrides): prevalece sobre la
// clasificación automática. Solo puede rebajar un candidato (p. ej. a MANUAL_REVIEW),
// nunca convertir algo en EXACT_MATCH.
function applyOverride(row, overrides) {
  const o = overrides?.[row.slug];
  if (!o) return row;
  const auto = row.match_status;
  row.match_status = o.status === 'EXACT_MATCH' ? auto : o.status;
  row.notes = `OVERRIDE ${o.status} (${o.decided_at || 's/f'}): ${o.reason}; evidencia requerida: ${o.evidence_needed || '-'} | automático: ${auto} — ${row.notes}`;
  return row;
}

// Fotos genéricas: el mismo archivo (sha256) propuesto para productos con IDs distintos.
function flagSharedHashes(rows) {
  const by = new Map();
  for (const r of rows) if (r.candidate_sha256) { if (!by.has(r.candidate_sha256)) by.set(r.candidate_sha256, []); by.get(r.candidate_sha256).push(r); }
  for (const list of by.values()) {
    const ids = new Set(list.map((r) => idFromSlug(r.slug)));
    if (list.length > 1 && ids.size > 1) for (const r of list) {
      if (r.match_status === 'EXACT_MATCH' || r.match_status === 'PROBABLE_MATCH') {
        r.match_status = 'MANUAL_REVIEW';
        r.notes += `; misma imagen (sha256) que ${list.filter((x) => x !== r).map((x) => x.slug).join(', ')}: posible foto genérica`;
      }
    }
  }
}

async function probeHosts(hosts) {
  const out = new Map();
  for (const h of hosts) {
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
      const r = await fetch(`https://${h}/`, { method: 'HEAD', signal: ctl.signal, redirect: 'manual' });
      clearTimeout(t);
      out.set(h, `host responde HTTP ${r.status} (OK)`);
    } catch (e) {
      const c = e?.cause?.code || e?.code || e?.name;
      out.set(h, `host no disponible (${c})`);
    }
  }
  return out;
}

function loadManifest() {
  if (!fs.existsSync(MANIFEST)) return { raw: null, data: { version: 1, description: '', items: {} } };
  return readJson(MANIFEST);
}

// ───────────────────────── audit ─────────────────────────
async function audit() {
  const { data: products } = readJson(PRODUCTS);
  const srcDir = opt('source-repo', DEFAULT_SOURCE_REPO);
  const src = loadSourceRepo(srcDir);
  const remoteHosts = [...new Set(products.map((p) => p.images?.[0]).filter(isRemote).map(hostOf))];
  const hostStatus = flag('offline') ? new Map() : await probeHosts(remoteHosts);
  const overrides = loadManifest().data.review_overrides || {};
  const rows = products.map((p) => classify(p, src, hostStatus, overrides));
  flagSharedHashes(rows);
  const cols = ['slug', 'nombre', 'sku_o_referencia', 'current_image_url', 'source_domain', 'is_local', 'local_file_exists', 'http_or_source_status', 'proposed_local_path', 'match_status', 'notes', 'categoria', 'candidate_source', 'candidate_sha256', 'candidate_bytes', 'candidate_dims'];
  csv(path.join(REPORT_DIR, 'inventory.csv'), rows, cols);
  const remote = rows.filter((r) => r.is_local === 'no' && r.current_image_url);
  csv(path.join(REPORT_DIR, 'migration-candidates.csv'), rows.filter((r) => r.match_status === 'EXACT_MATCH'), cols);
  csv(path.join(REPORT_DIR, 'manual-review.csv'), rows.filter((r) => ['PROBABLE_MATCH', 'MANUAL_REVIEW', 'INVALID_IMAGE'].includes(r.match_status)), cols);
  csv(path.join(REPORT_DIR, 'remaining-remote-images.csv'), remote, cols);
  const count = (k) => rows.reduce((a, r) => (a[r[k]] = (a[r[k]] || 0) + 1, a), {});
  const summary = {
    products: rows.length, by_status: count('match_status'), by_source_domain: count('source_domain'),
    local_missing: rows.filter((r) => r.is_local === 'yes' && r.local_file_exists !== 'yes').length,
    empty: rows.filter((r) => !r.current_image_url).length, hosts: Object.fromEntries(hostStatus),
    source_repo: src ? src.dir : `(no encontrado: ${srcDir})`,
    exact_match_bytes: rows.filter((r) => r.match_status === 'EXACT_MATCH').reduce((n, r) => n + (+r.candidate_bytes || 0), 0),
  };
  fs.writeFileSync(path.join(REPORT_DIR, 'audit-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
  return 0;
}

// ───────────────────────── localize ─────────────────────────
async function localize() {
  const dry = flag('dry-run');
  const limit = +(opt('limit', '20'));
  const only = opt('only') ? new Set(opt('only').split(',')) : null;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) { console.error('--limit debe ser 1..20 (máximo 20 por lote)'); return 2; }
  const { raw, data: products } = readJson(PRODUCTS);
  const man = loadManifest();
  const src = loadSourceRepo(opt('source-repo', DEFAULT_SOURCE_REPO));
  const hostStatus = new Map();
  let rows = products.filter((p) => isRemote(p.images?.[0]) && (!only || only.has(p.slug))).map((p) => classify(p, src, hostStatus, man.data.review_overrides || {}));
  flagSharedHashes(rows);
  if (only) { const missing = [...only].filter((s) => !products.some((p) => p.slug === s)); if (missing.length) { console.error('slugs inexistentes:', missing.join(', ')); return 2; } }
  const todo = rows.filter((r) => r.match_status === 'EXACT_MATCH').slice(0, limit);
  const skipped = rows.filter((r) => r.match_status !== 'EXACT_MATCH');
  const results = [];
  let changedProducts = 0, errors = 0;
  for (const r of todo) {
    const p = products.find((x) => x.slug === r.slug);
    const cand = src.bySlug.get(r.slug);
    const buf = fs.readFileSync(cand.file);
    const ins = inspectImage(buf);
    const hash = sha256(buf);
    // Revalidación justo antes de escribir (el candidato pudo cambiar desde la clasificación).
    if (!ins.ok || hash !== r.candidate_sha256) { results.push({ ...r, action: 'ERROR', detail: 'candidato cambió o es inválido' }); errors++; continue; }
    const dest = path.join(PUBLIC, r.proposed_local_path.replace(/^\/+/, ''));
    let fileAction = 'write';
    if (fs.existsSync(dest)) {
      const cur = fs.readFileSync(dest);
      if (sha256(cur) === hash) fileAction = 'exists-identical';
      else { results.push({ ...r, action: 'ERROR', detail: `${r.proposed_local_path} ya existe con otro contenido: no se sobrescribe` }); errors++; continue; }
    }
    const oldUrl = p.images[0];
    const entry = {
      local: r.proposed_local_path, original_url: p.imagen_original_url || oldUrl, replaced_url: oldUrl,
      status: 'EXACT_MATCH', source: `${src.name}:${cand.local}`, source_original_url: cand.original,
      sha256: hash, bytes: buf.length, format: ins.format, content_type: CTYPE[ins.format], width: ins.width, height: ins.height,
      evidence: r.notes, localized_at: new Date().toISOString().slice(0, 10),
    };
    results.push({ ...r, action: dry ? `DRY-RUN (${fileAction})` : fileAction, detail: `${oldUrl} → ${r.proposed_local_path}` });
    if (dry) continue;
    if (fileAction === 'write') {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, buf);
      if (sha256(fs.readFileSync(tmp)) !== hash) { fs.unlinkSync(tmp); results[results.length - 1].action = 'ERROR'; errors++; continue; }
      fs.renameSync(tmp, dest);
    }
    // Solo cambia el campo que se renderiza; la URL del proveedor queda en imagen_original_url.
    p.images[0] = r.proposed_local_path;
    if (!p.imagen_original_url) p.imagen_original_url = oldUrl;
    man.data.items[r.slug] = entry;
    changedProducts++;
  }
  if (!dry && changedProducts) {
    man.data.description = 'Imágenes de producto localizadas por scripts/image-localization.mjs. Procedencia y verificación; validado en prebuild.';
    man.data.items = Object.fromEntries(Object.entries(man.data.items).sort(([a], [b]) => a.localeCompare(b)));
    writeJsonLike(PRODUCTS, products, raw);
    writeJsonLike(MANIFEST, man.data, man.raw ?? raw);
  }
  const cols = ['slug', 'match_status', 'action', 'detail', 'candidate_source', 'candidate_sha256', 'candidate_bytes', 'candidate_dims', 'notes'];
  csv(path.join(REPORT_DIR, `localize-${dry ? 'dry-run' : 'applied'}.csv`), [...results, ...skipped.map((r) => ({ ...r, action: 'SKIPPED', detail: 'no es EXACT_MATCH' }))], cols);
  console.log(JSON.stringify({ dryRun: dry, eligible: rows.filter((r) => r.match_status === 'EXACT_MATCH').length, processed: results.length, changedProducts, errors, skipped: skipped.length, results: results.map((r) => `${r.action} ${r.slug}: ${r.detail}`) }, null, 2));
  return errors ? 1 : 0;
}

// ───────────────────────── validate ─────────────────────────
function validate() {
  const { data: products } = readJson(PRODUCTS);
  const man = loadManifest().data;
  const errors = [], warnings = [];
  const pathOwners = new Map();
  const seenFiles = new Map(); // ruta en minúsculas → ruta exacta (colisiones por mayúsculas)
  let checked = 0;
  for (const p of products) {
    for (const img of p.images || []) {
      if (isRemote(img)) continue;
      if (typeof img !== 'string' || !img.startsWith('/')) { errors.push(`${p.slug}: ruta de imagen no absoluta "${img}"`); continue; }
      if (img.includes('\\') || img.includes('//')) { errors.push(`${p.slug}: barras incorrectas en "${img}"`); continue; }
      const low = img.toLowerCase();
      if (seenFiles.has(low) && seenFiles.get(low) !== img) errors.push(`colisión por mayúsculas: "${img}" vs "${seenFiles.get(low)}"`);
      seenFiles.set(low, img);
      if (!pathOwners.has(img)) pathOwners.set(img, new Set()); pathOwners.get(img).add(p.slug);
      const e = exactExists(img);
      if (!e.exists) { errors.push(`${p.slug}: ${e.caseMismatch ? `mayúsculas distintas (${e.actual})` : 'archivo inexistente'} ${img}`); continue; }
      const buf = fs.readFileSync(path.join(PUBLIC, img.replace(/^\/+/, '')));
      const ins = inspectImage(buf);
      checked++;
      if (!ins.ok) errors.push(`${p.slug}: ${img} no es una imagen válida (${ins.reason})`);
      else if (path.extname(img).slice(1).toLowerCase().replace('jpeg', 'jpg') !== EXT[ins.format]) warnings.push(`${p.slug}: ${img} es ${ins.format} con otra extensión`);
    }
  }
  // Manifest: cada imagen localizada debe estar en uso, existir y conservar su sha256.
  for (const [slug, it] of Object.entries(man.items || {})) {
    const p = products.find((x) => x.slug === slug);
    if (!p) { errors.push(`manifest: el producto ${slug} ya no existe`); continue; }
    if (p.images?.[0] !== it.local) errors.push(`manifest: ${slug} debería mostrar ${it.local} y muestra ${p.images?.[0]}`);
    const e = exactExists(it.local);
    if (!e.exists) { errors.push(`manifest: falta el archivo localizado ${it.local}`); continue; }
    const h = sha256(fs.readFileSync(path.join(PUBLIC, it.local.replace(/^\/+/, ''))));
    if (h !== it.sha256) errors.push(`manifest: sha256 distinto en ${it.local}`);
    const owners = pathOwners.get(it.local);
    if (owners && owners.size > 1) errors.push(`manifest: ${it.local} lo usan varios productos: ${[...owners].join(', ')}`);
  }
  // Revisión manual registrada: el producto no puede estar localizado ni el slug faltar.
  for (const [slug, o] of Object.entries(man.review_overrides || {})) {
    if (!products.some((x) => x.slug === slug)) warnings.push(`review_overrides: ${slug} no existe en products.json`);
    if (o.status !== 'EXACT_MATCH' && man.items?.[slug]) errors.push(`manifest: ${slug} está en revisión (${o.status}) pero figura como localizado`);
  }
  for (const [img, owners] of pathOwners) if (owners.size > 1 && !Object.values(man.items || {}).some((i) => i.local === img)) warnings.push(`ruta compartida por ${owners.size} productos: ${img}`);
  const remote = products.filter((p) => isRemote(p.images?.[0]));
  const byHost = remote.reduce((a, p) => (a[hostOf(p.images[0])] = (a[hostOf(p.images[0])] || 0) + 1, a), {});
  const verbose = flag('verbose');
  console.log(`[images:validate] productos=${products.length} imágenes locales comprobadas=${checked} localizadas(manifest)=${Object.keys(man.items || {}).length}`);
  console.log(`[images:validate] imágenes principales externas restantes=${remote.length} ${JSON.stringify(byHost)} (aviso, no bloquea)`);
  if (warnings.length) console.log(`[images:validate] avisos=${warnings.length}${verbose ? '\n  ' + warnings.join('\n  ') : ' (usa --verbose para verlos)'}`);
  if (flag('list-remote')) remote.forEach((p) => console.log(`  remota: ${p.slug} ${p.images[0]}`));
  if (errors.length) { console.error(`[images:validate] ERRORES=${errors.length}\n  ${errors.slice(0, 50).join('\n  ')}`); return 1; }
  console.log('[images:validate] OK');
  return 0;
}

const run = { audit, localize, validate }[cmd];
if (!run) { console.error('uso: node scripts/image-localization.mjs <audit|localize|validate> [opciones]'); process.exit(2); }
Promise.resolve(run()).then((code) => process.exit(code ?? 0)).catch((e) => { console.error(e); process.exit(1); });
