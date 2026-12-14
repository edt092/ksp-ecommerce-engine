#!/usr/bin/env node
/**
 * catalog-additions-release — incorpora altas de catálogo aprobadas, por lotes,
 * de forma determinista y auditable (estrategia D de TAREA43).
 *
 * Principios:
 *   - main es la fuente de verdad: nunca se modifica, reordena ni elimina un
 *     producto existente. Las altas se añaden al FINAL de data/products.json.
 *   - Solo entra lo que figura en un archivo de lote aprobado
 *     (scripts/catalog-additions/releases/<lote>.json), en su orden exacto, con
 *     hash canónico del producto y blob SHA de su imagen. Sin sustituciones.
 *   - Datos: commit fuente ya normalizado (sourceDataCommit), verificado contra
 *     un segundo commit (verifyCommit) + normalización de categoryId.
 *     Imágenes: blobs exactos de imageCommit.
 *   - categoryId: slug de categoría → id interno usando data/categories.json;
 *     cualquier mapeo no inequívoco se rechaza. Sin excepciones por producto.
 *   - Modo por defecto: dry-run (simulación fuera del árbol real). apply exige
 *     lote APPROVED_FOR_LOCAL_APPLY o APPROVED_FOR_APPLY, revisión visual CLEAN de cada imagen, árbol
 *     limpio y confirmación explícita.
 *
 * Uso:
 *   node scripts/catalog-additions-release.mjs <audit|dry-run|apply|verify|rollback> --approved <archivo> [opciones]
 *     --repo <dir>          raíz del repositorio destino (por defecto, la de este script)
 *     --main-ref <ref>      ref de main a comparar con auditedMain (por defecto origin/main)
 *     --source <sha>        debe coincidir con sourceDataCommit del lote
 *     --verify-commit <sha> debe coincidir con verifyCommit del lote
 *     --image-commit <sha>  debe coincidir con imageCommit del lote
 *     --ids <a,b,...>       lista esperada (mismo orden) — doble control opcional
 *     --out <dir>           (dry-run) carpeta de la simulación; por defecto, en el tmp del sistema
 *     --tree <dir>          (dry-run) copia completa exportada del repo donde escribir la simulación
 *     --confirm <lote>      (apply/rollback) confirmación explícita con el nombre del lote
 *     --json                salida JSON
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const TOOL_VERSION = '1.2.0';
export const SCHEMA_VERSION = 1;
export const MAX_BATCH = 75;
export const MIN_SIDE = 800;
export const TX_DIR = '.catalog-additions-tx';
export const PRODUCTS = 'data/products.json';
export const CATEGORIES = 'data/categories.json';
export const IMAGE_RE = /^\/images\/products\/[a-z0-9][a-z0-9-]*\.webp$/;
export const LOT_STATUSES = Object.freeze(['APPROVED_FOR_DRY_RUN', 'APPROVED_FOR_LOCAL_APPLY', 'APPROVED_FOR_APPLY']);
// Estados que permiten apply. APPROVED_FOR_LOCAL_APPLY: apply local autorizado, sin push de productos ni PR
// (la herramienta nunca hace push; la distinción queda registrada en el lote y en la salida).
export const APPLY_STATUSES = Object.freeze(['APPROVED_FOR_LOCAL_APPLY', 'APPROVED_FOR_APPLY']);
export const REVIEW_STATUSES = Object.freeze(['PENDING_VISUAL_REVIEW', 'CLEAN', 'REJECTED']);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.resolve(SCRIPT_DIR, '..');
const FULL_SHA = /^[0-9a-f]{40}$/;

export class ReleaseError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.code = code; }
}

// ------------------------------------------------------------------ utilidades
export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** JSON canónico: claves ordenadas recursivamente, sin espacios. Los arrays conservan su orden. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
export const productHash = (p) => sha256(Buffer.from(canonicalJson(p), 'utf8'));

export function deepEqual(a, b) { return canonicalJson(a) === canonicalJson(b); }

export function normalizeName(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/(\d)\s+(ml|cm|mm|gb|mah|oz|lt|l|w|g)\b/g, '$1$2')
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}
export function normalizeRef(s) {
  return String(s || '').trim().toUpperCase().replace(/[\s_]+/g, '-').replace(/[^A-Z0-9-]/g, '');
}

/** Reescritura que conserva formato (indentación 2, EOL, salto final) — mismo contrato que cplus. */
export function parsePreserving(raw, label) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const finalNewline = /\r?\n$/.test(raw);
  const data = JSON.parse(raw);
  const fmt = { eol, finalNewline };
  if (serializeJson(data, fmt) !== raw) throw new ReleaseError('FORMAT_NOT_PRESERVABLE', `${label} no se puede reescribir sin alterar su formato`);
  return { data, fmt };
}
export function serializeJson(data, { eol, finalNewline }) {
  let s = JSON.stringify(data, null, 2) + (finalNewline ? '\n' : '');
  if (eol === '\r\n') s = s.replace(/\n/g, '\r\n');
  return s;
}

// ------------------------------------------------------------------------- git
export function git(repo, args, { buffer = false, allowFail = false } = {}) {
  try {
    const out = execFileSync('git', ['-C', repo, ...args], { maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    return buffer ? out : out.toString('utf8').trim();
  } catch (e) {
    if (allowFail) return null;
    throw new ReleaseError('GIT_FAILED', `git ${args.join(' ')}: ${String(e.stderr || e.message).trim()}`);
  }
}
const revParse = (repo, ref) => git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
const isAncestor = (repo, a, b) => git(repo, ['merge-base', '--is-ancestor', a, b], { allowFail: true }) !== null;
const showText = (repo, rev, file) => git(repo, ['show', `${rev}:${file}`], { buffer: true }).toString('utf8');
const treeBlob = (repo, rev, file) => {
  const out = git(repo, ['ls-tree', rev, '--', file], { allowFail: true });
  const m = out && out.match(/^\d+ blob ([0-9a-f]{40})\t/);
  return m ? m[1] : null;
};
const catBlob = (repo, sha) => git(repo, ['cat-file', 'blob', sha], { buffer: true });
/** Blob que Git asignaría al archivo de trabajo (aplica los filtros de EOL de esa ruta). */
const workBlob = (repo, rel) => git(repo, ['hash-object', `--path=${rel}`, '--', path.join(repo, rel)]);
const binaryBlob = (buf) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
const gitStatus = (repo) => git(repo, ['status', '--porcelain', '--untracked-files=all']);

// ---------------------------------------------------------------------- WebP
/** Valida la estructura RIFF/WEBP y devuelve dimensiones. Rechaza todo lo demás. */
export function parseWebp(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 30) throw new ReleaseError('IMAGE_INVALID', 'archivo vacío o demasiado corto');
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') throw new ReleaseError('IMAGE_NOT_WEBP', 'no es un contenedor RIFF/WEBP');
  const riffSize = buf.readUInt32LE(4);
  if (riffSize + 8 !== buf.length) throw new ReleaseError('IMAGE_INVALID', `tamaño RIFF ${riffSize + 8} ≠ tamaño de archivo ${buf.length} (truncado o con datos extra)`);
  const chunk = buf.toString('ascii', 12, 16);
  let width, height;
  if (chunk === 'VP8 ') {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) throw new ReleaseError('IMAGE_INVALID', 'VP8 sin código de inicio de fotograma');
    width = buf.readUInt16LE(26) & 0x3fff; height = buf.readUInt16LE(28) & 0x3fff;
  } else if (chunk === 'VP8L') {
    if (buf[20] !== 0x2f) throw new ReleaseError('IMAGE_INVALID', 'VP8L sin firma');
    const b = buf.readUInt32LE(21); width = (b & 0x3fff) + 1; height = ((b >> 14) & 0x3fff) + 1;
  } else if (chunk === 'VP8X') {
    width = buf.readUIntLE(24, 3) + 1; height = buf.readUIntLE(27, 3) + 1;
  } else throw new ReleaseError('IMAGE_INVALID', `chunk WebP desconocido "${chunk}"`);
  if (!width || !height) throw new ReleaseError('IMAGE_INVALID', 'dimensiones nulas');
  return { format: 'webp', codec: chunk.trim(), width, height, bytes: buf.length };
}
/** Decodificación completa con sharp: detecta datos corruptos que la cabecera no revela. */
export async function decodeCheck(buf, header) {
  let sharp;
  try { sharp = (await import('sharp')).default; } catch { throw new ReleaseError('SHARP_MISSING', 'falta sharp (devDependency); ejecuta pnpm install'); }
  let meta;
  try { meta = await sharp(buf).metadata(); await sharp(buf).raw().toBuffer(); } catch (e) { throw new ReleaseError('IMAGE_INVALID', `no decodifica: ${e.message}`); }
  if (meta.format !== 'webp') throw new ReleaseError('IMAGE_NOT_WEBP', `sharp detecta ${meta.format}`);
  if (meta.width !== header.width || meta.height !== header.height) throw new ReleaseError('IMAGE_INVALID', `cabecera ${header.width}×${header.height} ≠ decodificada ${meta.width}×${meta.height}`);
  return { width: meta.width, height: meta.height, hasAlpha: !!meta.hasAlpha };
}
export async function checkImage(buf) {
  const h = parseWebp(buf);
  if (h.width < MIN_SIDE || h.height < MIN_SIDE) throw new ReleaseError('IMAGE_TOO_SMALL', `${h.width}×${h.height}: mínimo ${MIN_SIDE}×${MIN_SIDE}`);
  const d = await decodeCheck(buf, h);
  return { ...h, hasAlpha: d.hasAlpha, sha256: sha256(buf), blob: binaryBlob(buf) };
}

// --------------------------------------------------------------- categorías
/** slug de categoría → id interno; rechaza cualquier mapeo que no sea inequívoco. */
export function normalizeCategoryId(value, categories) {
  const byId = categories.filter((c) => c.id === value);
  const bySlug = categories.filter((c) => c.slug === value);
  if (byId.length === 1 && bySlug.every((c) => c.id === value)) return { value, normalized: value, changed: false, rule: 'id válido' };
  if (byId.length === 0 && bySlug.length === 1) return { value, normalized: bySlug[0].id, changed: true, rule: `slug "${value}" → id "${bySlug[0].id}" (data/categories.json)` };
  if (byId.length === 0 && bySlug.length === 0) throw new ReleaseError('CATEGORY_UNKNOWN', `categoryId "${value}" no es id ni slug de ninguna categoría`);
  throw new ReleaseError('CATEGORY_AMBIGUOUS', `categoryId "${value}" coincide con ${byId.length} id y ${bySlug.length} slug`);
}
export const normalizeProduct = (p, categories) => ({ ...p, categoryId: normalizeCategoryId(p.categoryId, categories).normalized });

// ---------------------------------------------------------------- lote aprobado
export function loadApproved(file) {
  let a;
  try { a = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new ReleaseError('APPROVED_INVALID', `${file}: ${e.message}`); }
  const errs = [];
  if (a.schemaVersion !== SCHEMA_VERSION) errs.push(`schemaVersion ${a.schemaVersion} ≠ ${SCHEMA_VERSION}`);
  for (const k of ['lot', 'site', 'status', 'approvedBy', 'approvedAt', 'cutoffDate']) if (!a[k]) errs.push(`falta ${k}`);
  for (const k of ['auditedMain', 'sourceDataCommit', 'verifyCommit', 'imageCommit']) if (!FULL_SHA.test(a[k] || '')) errs.push(`${k} debe ser un SHA completo`);
  if (!LOT_STATUSES.includes(a.status)) errs.push(`status "${a.status}" no válido`);
  if (a.noAutomaticSubstitution !== true) errs.push('noAutomaticSubstitution debe ser true');
  if (!Array.isArray(a.items) || !a.items.length) errs.push('items vacío');
  else {
    if (a.items.length > MAX_BATCH) throw new ReleaseError('BATCH_TOO_LARGE', `${a.items.length} productos: máximo ${MAX_BATCH} por lote`);
    a.items.forEach((it, i) => {
      if (it.position !== i + 1) errs.push(`item ${i + 1}: position ${it.position} (el orden aprobado es posicional)`);
      for (const k of ['candidateId', 'referencia', 'slug', 'productSha256']) if (!it[k]) errs.push(`item ${i + 1}: falta ${k}`);
      if (!/^[0-9a-f]{64}$/.test(it.productSha256 || '')) errs.push(`item ${i + 1}: productSha256 inválido`);
      if (!it.image || !IMAGE_RE.test(it.image.path || '') || !FULL_SHA.test(it.image.blob || '')) errs.push(`item ${i + 1}: image.path/blob inválidos`);
      if (!REVIEW_STATUSES.includes(it.imageReview?.status)) errs.push(`item ${i + 1}: imageReview.status inválido`);
    });
    const ids = a.items.map((x) => x.candidateId);
    if (new Set(ids).size !== ids.length) errs.push('candidateId repetido en el lote');
  }
  if (errs.length) throw new ReleaseError('APPROVED_INVALID', errs.join('; '));
  return a;
}

// ------------------------------------------------------------------- contexto
export function loadContext(opts) {
  const repo = path.resolve(opts.repo || DEFAULT_REPO);
  const approved = loadApproved(opts.approved);
  const ctx = { repo, approved, opts, errors: [], warnings: [] };
  const fail = (code, msg) => ctx.errors.push({ code, msg });
  // Commits: los del lote, y los de la línea de comandos deben coincidir con ellos.
  for (const [k, flag] of [['sourceDataCommit', 'source'], ['verifyCommit', 'verifyCommit'], ['imageCommit', 'imageCommit']]) {
    const resolved = revParse(repo, approved[k]);
    if (resolved !== approved[k]) fail('SOURCE_COMMIT_UNEXPECTED', `${k} ${approved[k]} no existe en el repositorio`);
    if (opts[flag]) {
      const given = revParse(repo, opts[flag]);
      if (given !== approved[k]) fail('SOURCE_COMMIT_UNEXPECTED', `--${flag.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())} ${opts[flag]} ≠ ${k} del lote ${approved[k]}`);
    }
  }
  if (!ctx.errors.length) {
    if (!isAncestor(repo, approved.imageCommit, approved.verifyCommit)) fail('SOURCE_COMMIT_UNEXPECTED', 'imageCommit no es ancestro de verifyCommit');
    if (!isAncestor(repo, approved.verifyCommit, approved.sourceDataCommit)) fail('SOURCE_COMMIT_UNEXPECTED', 'verifyCommit no es ancestro de sourceDataCommit');
  }
  // main auditado
  const mainRef = opts.mainRef || 'origin/main';
  const main = revParse(repo, mainRef);
  ctx.mainRef = mainRef; ctx.main = main;
  if (main !== approved.auditedMain) fail('MAIN_MISMATCH', `${mainRef} = ${main || '(no existe)'} ≠ auditedMain ${approved.auditedMain}`);
  if (opts.ids) {
    const want = opts.ids.split(',').map((s) => s.trim()).filter(Boolean);
    const have = approved.items.map((x) => x.candidateId);
    const missing = want.filter((x) => !have.includes(x)), extra = have.filter((x) => !want.includes(x));
    if (missing.length) fail('APPROVED_LIST_MISMATCH', `faltan en el lote: ${missing.join(', ')}`);
    if (extra.length) fail('APPROVED_LIST_MISMATCH', `sobran en el lote: ${extra.join(', ')}`);
    if (!missing.length && !extra.length && want.join('\n') !== have.join('\n')) fail('APPROVED_ORDER_MISMATCH', 'el orden difiere del aprobado');
  }
  return ctx;
}

// ----------------------------------------------------------------- evaluación
/**
 * Evalúa el lote contra el árbol destino. No escribe nada.
 * `targetProductsRaw` por defecto es el archivo de trabajo del repo destino.
 */
export async function assess(ctx, { expectPristine = true } = {}) {
  const { repo, approved } = ctx;
  const fail = (code, msg, item) => ctx.errors.push({ code, msg, ...(item ? { item } : {}) });
  if (ctx.errors.length) return ctx;
  const prodPath = path.join(repo, PRODUCTS);
  const raw = fs.readFileSync(prodPath, 'utf8');
  const { data: existing, fmt } = parsePreserving(raw, PRODUCTS);
  ctx.target = { raw, fmt, existing, sha256: sha256(Buffer.from(raw, 'utf8')), blob: workBlob(repo, PRODUCTS) };
  const mainBlob = treeBlob(repo, approved.auditedMain, PRODUCTS);
  ctx.mainProductsBlob = mainBlob;
  if (expectPristine && ctx.target.blob !== mainBlob) fail('TARGET_DIVERGED', `${PRODUCTS} del destino (${ctx.target.blob}) ≠ el de main auditado (${mainBlob})`);
  const categories = JSON.parse(fs.readFileSync(path.join(repo, CATEGORIES), 'utf8'));
  if (workBlob(repo, CATEGORIES) !== treeBlob(repo, approved.auditedMain, CATEGORIES)) fail('TARGET_DIVERGED', `${CATEGORIES} difiere de main auditado`);
  ctx.categories = categories;
  const source = JSON.parse(showText(repo, approved.sourceDataCommit, PRODUCTS));
  const verify = JSON.parse(showText(repo, approved.verifyCommit, PRODUCTS));
  const srcById = new Map(source.map((p) => [p.id, p]));
  const verById = new Map(verify.map((p) => [p.id, p]));

  // índices del destino (productos existentes)
  const idx = { id: new Set(), slug: new Set(), ref: new Map(), img: new Map(), name: new Map(), refSignal: new Map() };
  for (const p of existing) {
    idx.id.add(p.id); idx.slug.add(p.slug);
    if (p.referencia_proveedor) idx.ref.set(normalizeRef(p.referencia_proveedor), p.slug);
    for (const im of p.images || []) {
      idx.img.set(im, p.slug);
      const base = path.posix.basename(im).replace(/\.[a-z0-9]+$/i, '').replace(/^cp-/, '');
      idx.refSignal.set(normalizeRef(base), p.slug);
    }
    idx.name.set(normalizeName(p.name), p.slug);
    const m = String(p.slug).match(/-([a-z]{2,4}-\d+[a-z0-9-]*)$/);
    if (m) idx.refSignal.set(normalizeRef(m[1]), p.slug);
  }
  const seen = { id: new Set(), slug: new Set(), ref: new Set(), img: new Set(), name: new Set() };
  ctx.items = [];
  for (const it of approved.items) {
    const r = { position: it.position, candidateId: it.candidateId, referencia: it.referencia, slug: it.slug, checks: [] };
    const bad = (code, msg) => { fail(code, msg, it.candidateId); r.checks.push(`${code}: ${msg}`); };
    ctx.items.push(r);
    const src = srcById.get(it.candidateId);
    const ver = verById.get(it.candidateId);
    if (!src) { bad('NOT_IN_SOURCE', `no existe en ${approved.sourceDataCommit.slice(0, 7)}`); continue; }
    if (!ver) { bad('NOT_IN_VERIFY', `no existe en ${approved.verifyCommit.slice(0, 7)}`); continue; }
    // categoryId
    let cat;
    try { cat = normalizeCategoryId(ver.categoryId, categories); } catch (e) { bad(e.code, e.message); continue; }
    r.categoryIdBefore = ver.categoryId; r.categoryIdAfter = cat.normalized; r.categoryRule = cat.rule;
    // Los valores documentados en el lote son solo constancia: el mapeo se calcula siempre desde data/categories.json.
    if (it.categoryId && (it.categoryId.before !== ver.categoryId || it.categoryId.after !== cat.normalized))
      bad('CATEGORY_MISMATCH', `documentado ${it.categoryId.before}→${it.categoryId.after} ≠ calculado ${ver.categoryId}→${cat.normalized}`);
    try { normalizeCategoryId(src.categoryId, categories); } catch (e) { bad(e.code, `fuente: ${e.message}`); }
    if (src.categoryId !== cat.normalized) bad('CATEGORY_MISMATCH', `fuente "${src.categoryId}" ≠ verificación normalizada "${cat.normalized}"`);
    const normalized = normalizeProduct(ver, categories);
    if (!deepEqual(normalized, src)) bad('SOURCE_MISMATCH', 'el producto de la fuente difiere de verificación + normalización');
    r.product = src;
    r.productSha256 = productHash(src);
    if (r.productSha256 !== it.productSha256) bad('PRODUCT_HASH_MISMATCH', `hash ${r.productSha256} ≠ aprobado ${it.productSha256}`);
    if (src.referencia_proveedor !== it.referencia) bad('REFERENCE_MISMATCH', `referencia "${src.referencia_proveedor}" ≠ aprobada "${it.referencia}"`);
    if (src.slug !== it.slug) bad('SLUG_MISMATCH', `slug "${src.slug}" ≠ aprobado "${it.slug}"`);
    if (src.id !== it.candidateId) bad('ID_MISMATCH', `id "${src.id}"`);
    // colisiones con main
    const nref = normalizeRef(src.referencia_proveedor), nname = normalizeName(src.name);
    if (idx.id.has(src.id)) bad('ID_EXISTS', `id ya existe en destino`);
    if (idx.slug.has(src.slug)) bad('SLUG_EXISTS', `slug ya existe en destino`);
    if (idx.ref.has(nref)) bad('REFERENCE_EXISTS', `referencia ${nref} ya usada por ${idx.ref.get(nref)}`);
    else if (idx.refSignal.has(nref)) bad('REFERENCE_EXISTS', `referencia ${nref} aparece en slug/imagen de ${idx.refSignal.get(nref)}`);
    if (idx.name.has(nname)) bad('NAME_CONFLICT', `nombre normalizado "${nname}" ya usado por ${idx.name.get(nname)}`);
    // colisiones dentro del lote
    for (const [k, v] of [['id', src.id], ['slug', src.slug], ['ref', nref], ['name', nname]]) {
      if (seen[k].has(v)) bad('DUPLICATE_IN_LOT', `${k} "${v}" repetido dentro del lote`); seen[k].add(v);
    }
    // imagen
    const images = src.images || [];
    if (images.length !== 1) { bad('IMAGE_INVALID', `se espera exactamente 1 imagen y hay ${images.length}`); continue; }
    const im = images[0];
    r.image = { path: im };
    if (!IMAGE_RE.test(im)) bad('IMAGE_NOT_WEBP', `ruta ${im} no es /images/products/*.webp`);
    if (im !== it.image.path) bad('IMAGE_PATH_MISMATCH', `${im} ≠ aprobada ${it.image.path}`);
    if (idx.img.has(im)) bad('IMAGE_IN_USE', `${im} ya la usa ${idx.img.get(im)}`);
    if (seen.img.has(im)) bad('DUPLICATE_IN_LOT', `imagen ${im} repetida`); seen.img.add(im);
    const rel = `public${im}`;
    const blobImg = treeBlob(repo, approved.imageCommit, rel);
    const blobSrc = treeBlob(repo, approved.sourceDataCommit, rel);
    r.image.blob = blobImg;
    if (!blobImg) { bad('IMAGE_MISSING', `${rel} no está en imageCommit`); continue; }
    if (blobImg !== it.image.blob) bad('IMAGE_BLOB_MISMATCH', `blob ${blobImg} ≠ aprobado ${it.image.blob}`);
    if (blobSrc !== blobImg) bad('IMAGE_BLOB_MISMATCH', `blob en sourceDataCommit (${blobSrc}) ≠ imageCommit (${blobImg})`);
    if (fs.existsSync(path.join(repo, rel))) {
      if (expectPristine) bad('IMAGE_PATH_EXISTS', `${rel} ya existe en el destino`);
    }
    try { Object.assign(r.image, await checkImage(catBlob(repo, blobImg))); } catch (e) { bad(e.code || 'IMAGE_INVALID', e.message); }
    if (it.imageReview.status === 'REJECTED') bad('IMAGE_REJECTED', `revisión visual: ${it.imageReview.reason || 'rechazada'}`);
    r.imageReview = it.imageReview.status;
  }
  return ctx;
}

/** Construye el contenido final (existentes intactos + altas al final) y lo comprueba. */
export function buildResult(ctx) {
  const { target, items, categories } = ctx;
  const added = items.map((r) => r.product);
  const next = [...target.existing, ...added];
  const out = serializeJson(next, target.fmt);
  // prefijo byte a byte: el archivo original menos su cierre "\n]\n"
  const close = `${target.fmt.eol}]${target.fmt.finalNewline ? target.fmt.eol : ''}`;
  if (!target.raw.endsWith(close)) throw new ReleaseError('FORMAT_NOT_PRESERVABLE', 'cierre de array inesperado');
  const prefix = target.raw.slice(0, target.raw.length - close.length);
  if (!out.startsWith(prefix)) throw new ReleaseError('PREFIX_CHANGED', 'los productos existentes no se conservan byte a byte');
  return { next, out, checks: postChecks(target.existing, next, added, categories) };
}

export function postChecks(existing, next, added, categories) {
  const errs = [];
  const n = existing.length;
  if (next.length !== n + added.length) errs.push(`total ${next.length} ≠ ${n + added.length}`);
  for (let i = 0; i < n; i++) if (!deepEqual(next[i], existing[i])) { errs.push(`producto existente #${i} cambió`); break; }
  if (next.slice(n).map((p) => p.id).join() !== added.map((p) => p.id).join()) errs.push('las altas no están al final en el orden aprobado');
  for (const k of ['id', 'slug']) { const s = new Set(next.map((p) => p[k])); if (s.size !== next.length) errs.push(`${k} duplicado`); }
  const refs = next.filter((p) => p.referencia_proveedor).map((p) => normalizeRef(p.referencia_proveedor));
  const dupRefs = refs.filter((r, i) => refs.indexOf(r) !== i);
  const newRefs = new Set(added.map((p) => normalizeRef(p.referencia_proveedor)));
  if (dupRefs.some((r) => newRefs.has(r))) errs.push('referencia de un alta duplicada');
  const ids = new Set(categories.map((c) => c.id));
  const invalidCat = next.filter((p) => !ids.has(p.categoryId)).map((p) => p.id);
  const imgUse = new Map(); for (const p of next) for (const im of p.images || []) imgUse.set(im, (imgUse.get(im) || 0) + 1);
  const sharedNew = added.flatMap((p) => p.images).filter((im) => imgUse.get(im) > 1);
  if (sharedNew.length) errs.push(`rutas de imagen compartidas: ${sharedNew.join(', ')}`);
  const catFiles = [...new Set(next.map((p) => p.categoryId))].sort();
  const phantom = catFiles.filter((c) => !ids.has(c));
  if (phantom.length) errs.push(`categorías fantasma: ${phantom.join(', ')}`);
  const newInvalid = invalidCat.filter((id) => added.some((p) => p.id === id));
  if (newInvalid.length) errs.push(`categoryId inválido en altas: ${newInvalid.join(', ')}`);
  return {
    errors: errs, total: next.length, existing: n, added: added.length,
    invalidCategoryIdsTotal: invalidCat.length, categoryFiles: catFiles.length, phantomCategories: phantom,
    indexableAdded: added.filter((p) => p.is_ai_optimized === true).length,
  };
}

// ---------------------------------------------------------------------- modos
function report(ctx, extra = {}) {
  return {
    tool: `catalog-additions-release ${TOOL_VERSION}`, lot: ctx.approved.lot, status: ctx.approved.status,
    auditedMain: ctx.approved.auditedMain, mainRef: ctx.mainRef, main: ctx.main,
    sourceDataCommit: ctx.approved.sourceDataCommit, verifyCommit: ctx.approved.verifyCommit, imageCommit: ctx.approved.imageCommit,
    ok: ctx.errors.length === 0, errors: ctx.errors, warnings: ctx.warnings,
    items: (ctx.items || []).map(({ product, checks, ...r }) => ({ ...r, ok: checks.length === 0, checks })),
    ...extra,
  };
}

export async function runAudit(opts) {
  const ctx = loadContext(opts);
  await assess(ctx);
  for (const it of ctx.approved.items) if (it.imageReview.status === 'PENDING_VISUAL_REVIEW') ctx.warnings.push({ code: 'IMAGE_REVIEW_PENDING', item: it.candidateId, msg: 'revisión visual pendiente (bloquea apply)' });
  return report(ctx);
}

export async function runDryRun(opts) {
  const ctx = loadContext(opts);
  const before = ctx.errors.length ? null : { status: gitStatus(ctx.repo), sha: sha256(fs.readFileSync(path.join(ctx.repo, PRODUCTS))) };
  await assess(ctx);
  for (const it of ctx.approved.items) if (it.imageReview.status === 'PENDING_VISUAL_REVIEW') ctx.warnings.push({ code: 'IMAGE_REVIEW_PENDING', item: it.candidateId, msg: 'revisión visual pendiente (bloquea apply)' });
  if (ctx.errors.length) return report(ctx);
  const res = buildResult(ctx);
  if (res.checks.errors.length) { res.checks.errors.forEach((m) => ctx.errors.push({ code: 'POSTCHECK_FAILED', msg: m })); return report(ctx, { simulation: res.checks }); }
  const outDir = path.resolve(opts.out || path.join(os.tmpdir(), `catalog-additions-dryrun-${ctx.approved.lot}-${Date.now()}`));
  const repoReal = fs.realpathSync(ctx.repo);
  for (const d of [outDir, opts.tree && path.resolve(opts.tree)].filter(Boolean)) {
    const rel = path.relative(repoReal, fs.existsSync(d) ? fs.realpathSync(d) : d);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new ReleaseError('DRYRUN_INSIDE_REPO', `${d} está dentro del árbol real`);
  }
  const writeSim = (root) => {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.writeFileSync(path.join(root, PRODUCTS), res.out);
    for (const r of ctx.items) {
      const dest = path.join(root, 'public', r.image.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, catBlob(ctx.repo, r.image.blob));
    }
  };
  writeSim(outDir);
  if (opts.tree) {
    const tree = path.resolve(opts.tree);
    if (!fs.existsSync(path.join(tree, PRODUCTS))) throw new ReleaseError('TREE_INVALID', `${tree} no contiene ${PRODUCTS}`);
    const treeLf = Buffer.from(fs.readFileSync(path.join(tree, PRODUCTS), 'utf8').replace(/\r\n/g, '\n'), 'utf8');
    if (binaryBlob(treeLf) !== ctx.mainProductsBlob) throw new ReleaseError('TREE_INVALID', `${tree}/${PRODUCTS} no es el de main auditado`);
    writeSim(tree);
  }
  const after = { status: gitStatus(ctx.repo), sha: sha256(fs.readFileSync(path.join(ctx.repo, PRODUCTS))) };
  if (after.status !== before.status || after.sha !== before.sha) ctx.errors.push({ code: 'DRYRUN_MUTATED_TARGET', msg: 'el árbol real cambió durante el dry-run' });
  const rep = report(ctx, { simulation: { ...res.checks, outDir, tree: opts.tree ? path.resolve(opts.tree) : null, productsSha256: sha256(Buffer.from(res.out, 'utf8')) }, targetUnchanged: after.status === before.status && after.sha === before.sha });
  fs.writeFileSync(path.join(outDir, 'dry-run-report.json'), JSON.stringify(rep, null, 2) + '\n');
  return rep;
}

export async function runApply(opts) {
  const ctx = loadContext(opts);
  const { approved, repo } = ctx;
  if (opts.confirm !== approved.lot) ctx.errors.push({ code: 'CONFIRMATION_REQUIRED', msg: `apply exige --confirm ${approved.lot}` });
  if (!APPLY_STATUSES.includes(approved.status)) ctx.errors.push({ code: 'LOT_NOT_APPROVED_FOR_APPLY', msg: `status ${approved.status}` });
  for (const it of approved.items) if (it.imageReview.status !== 'CLEAN') ctx.errors.push({ code: 'IMAGE_REVIEW_REQUIRED', item: it.candidateId, msg: `imageReview ${it.imageReview.status}` });
  const head = revParse(repo, 'HEAD');
  if (!head || !isAncestor(repo, approved.auditedMain, head)) ctx.errors.push({ code: 'MAIN_MISMATCH', msg: 'HEAD no desciende de auditedMain' });
  if (ctx.errors.length) return report(ctx);
  // idempotencia: si el lote ya está aplicado exactamente, no se toca nada
  const v = await runVerify(opts);
  if (v.ok && v.applied) return { ...v, idempotent: true, message: 'lote ya aplicado; sin cambios' };
  const st = gitStatus(repo);
  if (st) { ctx.errors.push({ code: 'WORKTREE_DIRTY', msg: `árbol con cambios antes de apply:\n${st}` }); return report(ctx); }
  await assess(ctx);
  if (ctx.errors.length) return report(ctx);
  const res = buildResult(ctx);
  if (res.checks.errors.length) { res.checks.errors.forEach((m) => ctx.errors.push({ code: 'POSTCHECK_FAILED', msg: m })); return report(ctx); }
  const txDir = path.join(repo, TX_DIR); fs.mkdirSync(txDir, { recursive: true });
  const journalFile = path.join(txDir, `${approved.lot}.json`);
  if (fs.existsSync(journalFile) && !JSON.parse(fs.readFileSync(journalFile, 'utf8')).rolledBackAt) throw new ReleaseError('JOURNAL_EXISTS', `${journalFile} ya existe`);
  const journal = {
    tool: TOOL_VERSION, lot: approved.lot, appliedAt: new Date().toISOString(), head,
    beforeSha256: ctx.target.sha256, existingCount: ctx.target.existing.length,
    items: ctx.items.map((r) => ({ candidateId: r.candidateId, productSha256: r.productSha256, image: r.image.path, blob: r.image.blob })),
  };
  // imágenes primero (si algo falla, products.json sigue intacto)
  const written = [];
  try {
    for (const r of ctx.items) {
      const dest = path.join(repo, 'public', r.image.path);
      const buf = catBlob(repo, r.image.blob);
      fs.writeFileSync(dest, buf, { flag: 'wx' }); written.push(dest);
      if (binaryBlob(fs.readFileSync(dest)) !== r.image.blob) throw new ReleaseError('IMAGE_WRITE_FAILED', dest);
    }
    const tmp = path.join(repo, `${PRODUCTS}.tmp-${process.pid}`);
    fs.writeFileSync(tmp, res.out); fs.renameSync(tmp, path.join(repo, PRODUCTS));
  } catch (e) {
    for (const f of written) fs.rmSync(f, { force: true });
    throw e;
  }
  journal.afterSha256 = sha256(Buffer.from(res.out, 'utf8'));
  fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2) + '\n');
  const ver = await runVerify(opts);
  return { ...report(ctx), applied: true, journal: path.relative(repo, journalFile), verify: ver };
}

/** Comprueba un árbol con el lote aplicado: prefijo = main auditado, cola = lote exacto, imágenes con su blob. */
export async function runVerify(opts) {
  const ctx = loadContext(opts);
  const { repo, approved } = ctx;
  const res = { ...report(ctx), mode: 'verify', applied: false };
  if (ctx.errors.length) return res;
  const raw = fs.readFileSync(path.join(repo, PRODUCTS), 'utf8');
  const cur = JSON.parse(raw);
  const base = JSON.parse(showText(repo, approved.auditedMain, PRODUCTS));
  const n = base.length, k = approved.items.length;
  const errs = [];
  if (cur.length === n) { res.applied = false; res.message = 'lote no aplicado (products.json = main)'; res.ok = deepEqual(cur, base); if (!res.ok) res.errors = [{ code: 'TARGET_DIVERGED', msg: 'products.json difiere de main y no contiene el lote' }]; return res; }
  if (cur.length !== n + k) errs.push(`total ${cur.length} ≠ ${n} + ${k}`);
  for (let i = 0; i < Math.min(n, cur.length); i++) if (!deepEqual(cur[i], base[i])) { errs.push(`producto existente #${i} (${base[i].id}) cambió`); break; }
  approved.items.forEach((it, j) => {
    const p = cur[n + j];
    if (!p || p.id !== it.candidateId) errs.push(`posición ${n + j}: se esperaba ${it.candidateId}, hay ${p?.id}`);
    else if (productHash(p) !== it.productSha256) errs.push(`${it.candidateId}: hash distinto del aprobado`);
    const f = path.join(repo, 'public', it.image.path);
    if (!fs.existsSync(f)) errs.push(`${it.image.path} falta`);
    else if (binaryBlob(fs.readFileSync(f)) !== it.image.blob) errs.push(`${it.image.path}: blob distinto`);
  });
  res.applied = errs.length === 0;
  res.ok = errs.length === 0;
  res.errors = errs.map((msg) => ({ code: 'VERIFY_FAILED', msg }));
  return res;
}

export async function runRollback(opts) {
  const ctx = loadContext(opts);
  const { repo, approved } = ctx;
  const journalFile = path.join(repo, TX_DIR, `${approved.lot}.json`);
  if (opts.confirm !== approved.lot) throw new ReleaseError('CONFIRMATION_REQUIRED', `rollback exige --confirm ${approved.lot}`);
  if (!fs.existsSync(journalFile)) throw new ReleaseError('JOURNAL_MISSING', `no hay diario ${journalFile}`);
  const j = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  if (j.rolledBackAt) throw new ReleaseError('ALREADY_ROLLED_BACK', j.rolledBackAt);
  const raw = fs.readFileSync(path.join(repo, PRODUCTS), 'utf8');
  if (sha256(Buffer.from(raw, 'utf8')) !== j.afterSha256) throw new ReleaseError('ROLLBACK_BLOCKED', `${PRODUCTS} cambió después del apply (hash distinto del diario)`);
  for (const it of j.items) {
    const f = path.join(repo, 'public', it.image);
    if (!fs.existsSync(f) || binaryBlob(fs.readFileSync(f)) !== it.blob) throw new ReleaseError('ROLLBACK_BLOCKED', `${it.image} cambió o falta`);
  }
  const { data, fmt } = parsePreserving(raw, PRODUCTS);
  const tail = data.slice(j.existingCount);
  if (tail.length !== j.items.length || tail.some((p, i) => p.id !== j.items[i].candidateId || productHash(p) !== j.items[i].productSha256)) throw new ReleaseError('ROLLBACK_BLOCKED', 'la cola del array no coincide con el diario');
  const restored = serializeJson(data.slice(0, j.existingCount), fmt);
  if (sha256(Buffer.from(restored, 'utf8')) !== j.beforeSha256) throw new ReleaseError('ROLLBACK_BLOCKED', 'la restauración no reproduce el archivo original byte a byte');
  const tmp = path.join(repo, `${PRODUCTS}.tmp-${process.pid}`);
  fs.writeFileSync(tmp, restored); fs.renameSync(tmp, path.join(repo, PRODUCTS));
  for (const it of j.items) fs.rmSync(path.join(repo, 'public', it.image));
  j.rolledBackAt = new Date().toISOString();
  fs.writeFileSync(journalFile, JSON.stringify(j, null, 2) + '\n');
  return { ok: true, mode: 'rollback', lot: approved.lot, removed: j.items.length, restoredSha256: j.beforeSha256 };
}

// ------------------------------------------------------------------------ CLI
export function parseArgs(argv) {
  const opts = { mode: 'dry-run' };
  const modes = ['audit', 'dry-run', 'apply', 'verify', 'rollback'];
  const map = { '--approved': 'approved', '--repo': 'repo', '--main-ref': 'mainRef', '--source': 'source', '--verify-commit': 'verifyCommit', '--image-commit': 'imageCommit', '--ids': 'ids', '--out': 'out', '--tree': 'tree', '--confirm': 'confirm' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (modes.includes(a)) opts.mode = a;
    else if (a === '--json') opts.json = true;
    else if (map[a]) opts[map[a]] = argv[++i];
    else throw new ReleaseError('USAGE', `argumento desconocido ${a}`);
  }
  if (!opts.approved) throw new ReleaseError('USAGE', 'falta --approved <archivo>');
  return opts;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  const run = { audit: runAudit, 'dry-run': runDryRun, apply: runApply, verify: runVerify, rollback: runRollback }[opts.mode];
  try {
    const r = await run(opts);
    if (opts.json) console.log(JSON.stringify(r, null, 2));
    else {
      console.log(`[catalog-additions] ${opts.mode} ${r.lot || ''} → ${r.ok ? 'OK' : 'ERRORES'}`);
      for (const e of r.errors || []) console.log(`  ✗ ${e.code}${e.item ? ` [${e.item}]` : ''}: ${e.msg}`);
      for (const w of r.warnings || []) console.log(`  ! ${w.code}${w.item ? ` [${w.item}]` : ''}: ${w.msg}`);
      if (r.simulation) console.log(`  simulación: ${r.simulation.total} productos (${r.simulation.existing} + ${r.simulation.added}), ${r.simulation.categoryFiles} categorías, salida ${r.simulation.outDir || ''}`);
      if (r.message) console.log(`  ${r.message}`);
    }
    process.exit(r.ok ? 0 : 1);
  } catch (e) {
    console.error(`[catalog-additions] ${e.code || 'ERROR'}: ${e.message}`);
    process.exit(1);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
