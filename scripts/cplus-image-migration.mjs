#!/usr/bin/env node
/**
 * Migración C+ de imágenes de producto: una imagen canónica por referencia del
 * proveedor, optimizada (JPEG q82 progresivo, 4:2:0, sin metadatos, ≤1200 px) en
 * /images/products/provider/<referencia-normalizada>.jpg.
 *
 * Modos:
 *   audit     solo lectura: valida plan, catálogo, referencias, fuentes y bloqueos.
 *   dry-run   simula todo en un directorio temporal y muestra diff y métricas.
 *   apply     requiere --apply; máximo 20 productos; transacción con journal. Desde 1.2.0
 *             exige además la aprobación del propietario ligada al sourceSha256.
 *   rollback  deshace un apply a partir de su journal (--journal).
 *   verify    comprueba manifest, archivos, hashes y products.json (solo lectura).
 *
 * Uso:
 *   node scripts/cplus-image-migration.mjs <modo> --plan plan.json
 *        [--root .] [--owner-checkout <ruta>] [--provider-cache <ruta>]
 *        [--catalog-refs <products.json con referencia_proveedor>]
 *        [--apply] [--accept-changed] [--journal <ruta>] [--delete-created]
 *        [--policy <policy.json>] [--report <salida.json>] [--keep-temp]
 *
 * Plan: [{ "slug": "...", "ref": "VA-427", "source": "owner-checkout:images/products/va-427.jpg" }]
 *   source admite: owner-checkout:<ruta bajo public/>, provider-cache:<REF>,
 *   repo:<ruta bajo public/>. provider-url:… se rechaza (sin red en esta herramienta).
 *
 * Detalles y decisiones: docs/cplus-image-migration.md
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

export const TOOL_VERSION = '1.2.0';
export const SCHEMA_VERSION = 1;
export const MAX_BATCH = 20;
export const CANONICAL_DIR = '/images/products/provider/';
export const ENCODE = Object.freeze({ format: 'jpeg', quality: 82, progressive: true, optimize: true, subsampling: '4:2:0', maxSide: 1200 });
// Revisión manual de sellos en la imagen fuente (sin visión artificial). Ver docs/cplus-image-migration.md.
export const BADGE_CLASSES = Object.freeze(['CLEAN', 'TECHNICAL_BADGE', 'COMMERCIAL_BADGE', 'ORIGIN_BADGE', 'STOCK_BADGE', 'PRICE_BADGE', 'UNKNOWN_BADGE']);
export const BADGE_DECISIONS = Object.freeze(['ALLOW', 'BLOCK', 'REPLACE_WITH_CLEAN_SOURCE', 'MANUAL_REVIEW']);
const BADGE_NEVER_ALLOW = new Set(['COMMERCIAL_BADGE', 'STOCK_BADGE', 'PRICE_BADGE']);   // precio, stock o promoción: nunca se publican
const BADGE_ALLOW_WITH_EVIDENCE = new Set(['TECHNICAL_BADGE', 'ORIGIN_BADGE']);         // solo con evidencia específica del producto
const BADGE_DECISION_STATUS = { BLOCK: 'BADGE_BLOCKED', MANUAL_REVIEW: 'BADGE_MANUAL_REVIEW', REPLACE_WITH_CLEAN_SOURCE: 'BADGE_REPLACE_WITH_CLEAN_SOURCE' };
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const PRODUCTS_REL = 'data/products.json';
const MANIFEST_REL = 'data/image-localization.json';
const TX_DIR = '.cplus-tx';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_POLICY = path.join(SCRIPT_DIR, 'cplus', 'policy.json');

export class CplusError extends Error {
  constructor(code, message, extra = {}) { super(`${code}: ${message}`); this.code = code; Object.assign(this, extra); }
}

// ---------------------------------------------------------------- utilidades
export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sortKeys = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const exists = (p) => fs.existsSync(p);

/** Normaliza una referencia del proveedor: minúsculas, sin tildes, separadores → '-', solo [a-z0-9-]. */
export function normalizeRef(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new CplusError('EMPTY_REF', 'referencia vacía');
  const n = raw.trim().normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[\s_./\\]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  if (!n) throw new CplusError('EMPTY_REF', `referencia vacía tras normalizar: "${raw}"`);
  return n;
}
/** Forma comparable de la referencia original (sin cambiar su significado): solo trim y mayúsculas. */
const refKey = (raw) => String(raw).trim().toUpperCase();

export function canonicalPathFor(norm) {
  const p = `${CANONICAL_DIR}${norm}.jpg`;
  assertCanonicalPath(p);
  return p;
}
export function assertCanonicalPath(p) {
  if (typeof p !== 'string' || !/^\/images\/products\/provider\/[a-z0-9][a-z0-9-]*\.jpg$/.test(p) || p.includes('..'))
    throw new CplusError('PATH_TRAVERSAL', `ruta canónica fuera de ${CANONICAL_DIR}: ${p}`);
  return p;
}
const ABS_RX = /(^[a-zA-Z]:[\\/])|(^\\\\)|(^\/(Users|home|tmp|var|mnt|private|root)\/)|([\\/]Users[\\/])|([\\/]AppData[\\/])/;
/** Ninguna cadena del manifest C+ puede ser una ruta absoluta local, una URL firmada o un token. */
export function assertPortable(entry) {
  for (const [k, v] of Object.entries(entry)) {
    if (typeof v !== 'string') continue;
    if (ABS_RX.test(v)) throw new CplusError('ABSOLUTE_PATH_IN_MANIFEST', `${entry.slug}.${k} contiene una ruta local: ${v}`);
    if (/[?&](token|signature|sig|x-amz-|expires|alt=media)/i.test(v)) throw new CplusError('SIGNED_URL_IN_MANIFEST', `${entry.slug}.${k} parece una URL firmada`);
  }
  return entry;
}

// ------------------------------------------------- JSON con formato preservado
export function readJsonPreserving(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const finalNewline = /\r?\n$/.test(raw);
  const data = JSON.parse(raw);
  const fmt = { eol, finalNewline };
  if (serializeJson(data, fmt) !== raw) throw new CplusError('FORMAT_NOT_PRESERVABLE', `${file} no se puede reescribir sin alterar su formato (indentación distinta de 2 o EOL mixto)`);
  return { data, raw, fmt, sha: sha256(Buffer.from(raw, 'utf8')) };
}
export function serializeJson(data, { eol, finalNewline }) {
  let s = JSON.stringify(data, null, 2) + (finalNewline ? '\n' : '');
  if (eol === '\r\n') s = s.replace(/\n/g, '\r\n');
  return s;
}

// ------------------------------------------------------------- imagen (sharp)
let sharpMod = null;
export async function loadSharp() {
  if (sharpMod) return sharpMod;
  try { sharpMod = (await import('sharp')).default; } catch { throw new CplusError('SHARP_MISSING', 'falta la dependencia sharp (devDependency); ejecuta pnpm install'); }
  return sharpMod;
}
export async function encoderId() {
  const sharp = await loadSharp();
  const v = createRequire(import.meta.url)('sharp/package.json').version;
  return `sharp ${v} / libvips ${sharp.versions.vips}`;
}

const MAGIC = [[/^\xff\xd8\xff/, 'jpeg'], [/^\x89PNG/, 'png'], [/^RIFF....WEBP/s, 'webp']];
export async function inspectSource(buf) {
  if (!buf?.length) throw new CplusError('SOURCE_INVALID', 'archivo vacío');
  const head = buf.subarray(0, 16).toString('latin1');
  const kind = MAGIC.find(([rx]) => rx.test(head))?.[1];
  if (!kind) throw new CplusError('SOURCE_INVALID', 'no es JPEG, PNG ni WebP (¿HTML?)');
  const sharp = await loadSharp();
  let meta;
  try { meta = await sharp(buf).metadata(); } catch (e) { throw new CplusError('SOURCE_INVALID', `no decodificable: ${e.message}`); }
  if (!meta.width || !meta.height) throw new CplusError('SOURCE_INVALID', 'sin dimensiones');
  if (meta.hasAlpha) throw new CplusError('SOURCE_HAS_ALPHA', 'la fuente tiene transparencia; JPEG no la conserva (revisión manual)');
  return { format: meta.format, width: meta.width, height: meta.height, orientation: meta.orientation || 1 };
}

const pipeline = (sharp, buf) => sharp(buf, { failOn: 'error' }).rotate()
  .resize({ width: ENCODE.maxSide, height: ENCODE.maxSide, fit: 'inside', withoutEnlargement: true });

/** Codifica de forma determinista (mismos bytes para la misma fuente y versión de sharp). */
export async function optimize(buf) {
  const sharp = await loadSharp();
  const { data, info } = await pipeline(sharp, buf)
    .jpeg({ quality: ENCODE.quality, progressive: ENCODE.progressive, optimiseCoding: ENCODE.optimize, chromaSubsampling: ENCODE.subsampling, mozjpeg: false })
    .toBuffer({ resolveWithObject: true });
  return { buf: data, width: info.width, height: info.height };
}

/** SSIM (ventana uniforme 7×7, covarianza muestral, como skimage por defecto) y PSNR, sobre RGB. */
export async function quality(srcBuf, optBuf) {
  const sharp = await loadSharp();
  const a = await pipeline(sharp, srcBuf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(optBuf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (a.info.width !== b.info.width || a.info.height !== b.info.height) return { ssim: null, psnr: null };
  const w = a.info.width, h = a.info.height, ch = 3, W = 7, N = W * W, cov = N / (N - 1);
  const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2;
  let mse = 0; for (let i = 0; i < a.data.length; i++) { const d = a.data[i] - b.data[i]; mse += d * d; }
  mse /= a.data.length;
  const psnr = mse === 0 ? Infinity : 10 * Math.log10(255 * 255 / mse);
  let total = 0;
  const W1 = w + 1;
  for (let c = 0; c < ch; c++) {
    const S = [0, 1, 2, 3, 4].map(() => new Float64Array(W1 * (h + 1)));
    for (let y = 0; y < h; y++) {
      const r = [0, 0, 0, 0, 0];
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * ch + c, X = a.data[i], Y = b.data[i];
        r[0] += X; r[1] += Y; r[2] += X * X; r[3] += Y * Y; r[4] += X * Y;
        const o = (y + 1) * W1 + x + 1, u = y * W1 + x + 1;
        for (let k = 0; k < 5; k++) S[k][o] = S[k][u] + r[k];
      }
    }
    const box = (k, x0, y0) => S[k][(y0 + W) * W1 + x0 + W] - S[k][y0 * W1 + x0 + W] - S[k][(y0 + W) * W1 + x0] + S[k][y0 * W1 + x0];
    let sum = 0, n = 0;
    for (let y = 0; y + W <= h; y++) for (let x = 0; x + W <= w; x++) {
      const ux = box(0, x, y) / N, uy = box(1, x, y) / N;
      const vx = cov * (box(2, x, y) / N - ux * ux), vy = cov * (box(3, x, y) / N - uy * uy), vxy = cov * (box(4, x, y) / N - ux * uy);
      sum += ((2 * ux * uy + C1) * (2 * vxy + C2)) / ((ux * ux + uy * uy + C1) * (vx + vy + C2)); n++;
    }
    total += sum / n;
  }
  return { ssim: Math.round((total / ch) * 1e4) / 1e4, psnr: Math.round(psnr * 100) / 100 };
}

// ------------------------------------------------------------------ fuentes
export function resolveSource(locator, opts, norm) {
  if (typeof locator !== 'string' || !locator.includes(':')) throw new CplusError('SOURCE_LOCATOR_INVALID', `locator sin tipo: ${locator}`);
  const i = locator.indexOf(':'), kind = locator.slice(0, i), rest = locator.slice(i + 1);
  if (kind === 'provider-url') throw new CplusError('NETWORK_SOURCE_NOT_SUPPORTED', 'esta herramienta no descarga; usa la caché del proveedor');
  if (/[?#]/.test(rest) || ABS_RX.test(rest) || path.isAbsolute(rest) || rest.split(/[\\/]/).includes('..'))
    throw new CplusError('SOURCE_LOCATOR_INVALID', `locator no portable o con traversal: ${locator}`);
  let base, rel;
  if (kind === 'owner-checkout') { if (!opts.ownerCheckout) throw new CplusError('SOURCE_ROOT_MISSING', '--owner-checkout no indicado'); base = path.join(opts.ownerCheckout, 'public'); rel = rest; }
  else if (kind === 'repo') { base = path.join(opts.repoRoot || opts.root, 'public'); rel = rest; }
  else if (kind === 'provider-cache') { if (!opts.providerCache) throw new CplusError('SOURCE_ROOT_MISSING', '--provider-cache no indicado'); if (normalizeRef(rest) !== norm) throw new CplusError('SOURCE_LOCATOR_INVALID', `provider-cache:${rest} no corresponde a ${norm}`); base = opts.providerCache; rel = `cp-${norm}.jpg`; }
  else throw new CplusError('SOURCE_LOCATOR_INVALID', `tipo de fuente desconocido: ${kind}`);
  const full = path.resolve(base, rel);
  if (!full.startsWith(path.resolve(base) + path.sep)) throw new CplusError('PATH_TRAVERSAL', `la fuente sale de su raíz: ${locator}`);
  return { kind, locator, file: full };
}

// --------------------------------------------------------------- contexto
export function loadPolicy(file = DEFAULT_POLICY) {
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { blocked: p.blockedSlugs || {}, exclude: (p.excludeRules || []).map((r) => ({ ...r, ref: normalizeRef(r.ref) })), badgeReviews: p.badgeReviews || {} };
}

export function loadContext(opts) {
  const root = path.resolve(opts.root || '.');
  const products = readJsonPreserving(path.join(root, PRODUCTS_REL));
  const manifest = readJsonPreserving(path.join(root, MANIFEST_REL));
  const plan = Array.isArray(opts.plan) ? opts.plan : JSON.parse(fs.readFileSync(opts.planFile, 'utf8'));
  if (!Array.isArray(plan)) throw new CplusError('PLAN_INVALID', 'el plan debe ser un array');
  const catalogRefs = Array.isArray(opts.catalogRefs) ? opts.catalogRefs : opts.catalogRefs ? JSON.parse(fs.readFileSync(opts.catalogRefs, 'utf8')) : null;
  return { ...opts, root, products, manifest, plan, policy: opts.policy || loadPolicy(opts.policyFile), catalogRefs };
}

/**
 * Valida la revisión de sellos de una fuente. Devuelve null si permite migrar o { status, reason } si bloquea.
 * Nunca hay ALLOW por defecto: sin revisión completa, la ficha queda bloqueada.
 */
export function checkBadgeReview(review, { norm, sourceSha256 } = {}) {
  if (!review || typeof review !== 'object' || !nonEmpty(review.classification)) return { status: 'BADGE_REVIEW_MISSING', reason: 'falta badgeClassification de la imagen fuente' };
  if (!BADGE_CLASSES.includes(review.classification)) return { status: 'BADGE_REVIEW_INVALID', reason: `clasificación desconocida: ${review.classification}` };
  if (!nonEmpty(review.decision)) return { status: 'BADGE_REVIEW_INCOMPLETE', reason: 'falta badgeDecision' };
  if (!BADGE_DECISIONS.includes(review.decision)) return { status: 'BADGE_REVIEW_INVALID', reason: `decisión desconocida: ${review.decision}` };
  if (!nonEmpty(review.reviewedBy)) return { status: 'BADGE_REVIEW_INCOMPLETE', reason: 'falta badgeReviewedBy' };
  if (!nonEmpty(review.reviewedAt) || !/^\d{4}-\d{2}-\d{2}/.test(review.reviewedAt) || Number.isNaN(Date.parse(review.reviewedAt))) return { status: 'BADGE_REVIEW_INCOMPLETE', reason: 'falta badgeReviewedAt (fecha ISO)' };
  if (!nonEmpty(review.reason)) return { status: 'BADGE_REVIEW_INCOMPLETE', reason: 'falta badgeReason' };
  if (!nonEmpty(review.sourceSha256) || (sourceSha256 && review.sourceSha256 !== sourceSha256)) return { status: 'BADGE_REVIEW_MISMATCH', reason: 'la revisión no corresponde a los bytes de esta fuente (sourceSha256)' };
  if (review.ref != null) { let n; try { n = normalizeRef(review.ref); } catch { n = null; } if (norm && n !== norm) return { status: 'BADGE_REVIEW_MISMATCH', reason: `la revisión es de ${review.ref}` }; }
  if (review.classification === 'UNKNOWN_BADGE' && review.decision !== 'MANUAL_REVIEW') return { status: 'BADGE_REVIEW_INVALID', reason: 'UNKNOWN_BADGE exige MANUAL_REVIEW' };
  if (review.decision !== 'ALLOW') return { status: BADGE_DECISION_STATUS[review.decision], reason: `${review.classification}: ${review.reason}` };
  if (BADGE_NEVER_ALLOW.has(review.classification)) return { status: 'BADGE_ALLOW_NOT_PERMITTED', reason: `${review.classification} no se puede publicar (precio, stock o promoción)` };
  if (BADGE_ALLOW_WITH_EVIDENCE.has(review.classification) && !nonEmpty(review.evidence)) return { status: 'BADGE_EVIDENCE_REQUIRED', reason: `${review.classification} solo se permite con evidencia específica del producto` };
  return null;
}

/**
 * Aprobación del propietario (desde 1.2.0), separada de la revisión visual (reviewedBy/visualReviewedBy).
 * Solo vale para los bytes exactos de la fuente: ownerScope debe ser su sourceSha256.
 * Devuelve null si es válida o { status, reason }. OWNER_APPROVAL_MISSING es el único estado
 * que audit y dry-run muestran como READY_PENDING_OWNER_APPROVAL; apply siempre bloquea.
 */
export function checkOwnerApproval(review, { sourceSha256 } = {}) {
  const r = review && typeof review === 'object' ? review : {};
  const any = ['ownerApprovedBy', 'ownerApprovedAt', 'ownerDecision', 'ownerScope', 'ownerReason'].some((k) => r[k] != null && r[k] !== '');
  if (!any) return { status: 'OWNER_APPROVAL_MISSING', reason: 'falta la aprobación del propietario (ownerApprovedBy)' };
  if (!nonEmpty(r.ownerApprovedBy)) return { status: 'OWNER_APPROVAL_INCOMPLETE', reason: 'falta ownerApprovedBy' };
  if (!nonEmpty(r.ownerApprovedAt) || !/^\d{4}-\d{2}-\d{2}/.test(r.ownerApprovedAt) || Number.isNaN(Date.parse(r.ownerApprovedAt))) return { status: 'OWNER_APPROVAL_INCOMPLETE', reason: 'falta ownerApprovedAt (fecha ISO)' };
  if (!nonEmpty(r.ownerReason)) return { status: 'OWNER_APPROVAL_INCOMPLETE', reason: 'falta ownerReason' };
  if (r.ownerDecision !== 'ALLOW') return { status: 'OWNER_APPROVAL_NOT_ALLOW', reason: `la decisión del propietario es ${r.ownerDecision || '(vacía)'}` };
  if (!nonEmpty(r.ownerScope) || !sourceSha256 || r.ownerScope !== sourceSha256 || (r.sourceSha256 && r.ownerScope !== r.sourceSha256)) return { status: 'OWNER_APPROVAL_MISMATCH', reason: 'la aprobación del propietario es de otros bytes (ownerScope ≠ sourceSha256)' };
  return null;
}

/** Índice global: referencias de los 2100 productos, del catálogo externo opcional, del manifest C+ y del plan. */
export function buildIndex(ctx) {
  const products = ctx.products.data;
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  const idCount = new Map(); for (const p of products) idCount.set(p.id, (idCount.get(p.id) || 0) + 1);
  const refOwners = new Map(), refOriginals = new Map(), slugRef = new Map(), problems = [];
  const add = (slug, raw, origin) => {
    let n; try { n = normalizeRef(raw); } catch { return; }
    if (!refOwners.has(n)) { refOwners.set(n, new Set()); refOriginals.set(n, new Set()); }
    refOwners.get(n).add(slug); refOriginals.get(n).add(refKey(raw));
    if (!slugRef.has(slug)) slugRef.set(slug, new Map());
    slugRef.get(slug).set(origin, n);
  };
  for (const p of products) if (p.referencia_proveedor) add(p.slug, p.referencia_proveedor, 'catalog');
  for (const p of ctx.catalogRefs || []) if (p?.slug && p.referencia_proveedor && bySlug.has(p.slug)) add(p.slug, p.referencia_proveedor, 'catalog-refs');
  const entries = ctx.manifest.data.cplus?.entries || {};
  for (const [slug, e] of Object.entries(entries)) add(slug, e.providerRefOriginal || e.providerRefNormalized, 'manifest');
  for (const it of ctx.plan) if (it?.slug && bySlug.has(it.slug)) add(it.slug, it.ref, 'plan');
  const canonOwners = new Map();
  for (const p of products) for (const img of p.images || []) if (typeof img === 'string' && img.startsWith(CANONICAL_DIR)) {
    if (!canonOwners.has(img)) canonOwners.set(img, new Set()); canonOwners.get(img).add(p.slug);
  }
  const manifestCanon = new Map();
  for (const [slug, e] of Object.entries(entries)) {
    if (manifestCanon.has(e.canonicalImage) && manifestCanon.get(e.canonicalImage) !== slug) problems.push(`DUPLICATE_CANONICAL ${e.canonicalImage}: ${manifestCanon.get(e.canonicalImage)}, ${slug}`);
    manifestCanon.set(e.canonicalImage, slug);
  }
  return { bySlug, idCount, refOwners, refOriginals, slugRef, canonOwners, manifestCanon, problems };
}

/** Evalúa cada entrada del plan sin escribir nada. Codifica en memoria las que estén listas. */
export async function assess(ctx) {
  const idx = buildIndex(ctx);
  const entries = ctx.manifest.data.cplus?.entries || {};
  const planCount = new Map(); for (const it of ctx.plan) planCount.set(it?.slug, (planCount.get(it?.slug) || 0) + 1);
  const planLoc = new Map();
  for (const it of ctx.plan) { try { const n = normalizeRef(it.ref); if (!planLoc.has(n)) planLoc.set(n, new Set()); planLoc.get(n).add(it.source); } catch { /* EMPTY_REF se informa abajo */ } }
  const out = [];
  for (const it of ctx.plan) {
    const r = { slug: it?.slug, ref: it?.ref, source: it?.source, status: null, reason: '', involvedSlugs: [] };
    out.push(r);
    const block = (status, reason, extra = {}) => Object.assign(r, { status, reason }, extra);
    const p = idx.bySlug.get(it?.slug);
    if (!p) { block('UNKNOWN_SLUG', `slug inexistente: ${it?.slug}`); continue; }
    if (planCount.get(it.slug) > 1) { block('DUPLICATE_PLAN_ENTRY', 'el slug aparece varias veces en el plan'); continue; }
    try { r.norm = normalizeRef(it.ref); } catch (e) { block(e.code, e.message); continue; }
    const ex = ctx.policy.exclude.find((x) => x.slug === it.slug && x.ref === r.norm);
    if (ex) { block('EXCLUDED', ex.rule); continue; }
    if (ctx.policy.blocked[it.slug]) { block('BLOCKED', ctx.policy.blocked[it.slug]); continue; }
    if ((idx.idCount.get(p.id) || 0) > 1) { block('DUPLICATE_PRODUCT_ID', `productId ${p.id} duplicado en el catálogo`); continue; }
    if (!Array.isArray(p.images) || !p.images[0]) { block('NO_IMAGE', 'el producto no tiene images[0]'); continue; }
    if (idx.refOriginals.get(r.norm)?.size > 1) { block('NORMALIZATION_COLLISION', `referencias distintas colapsan en ${r.norm}: ${[...idx.refOriginals.get(r.norm)].join(', ')}`, { involvedSlugs: [...idx.refOwners.get(r.norm)].sort() }); continue; }
    const owners = idx.refOwners.get(r.norm);
    if (owners && owners.size > 1) { block('DUPLICATE_REF', `${r.norm} asignada a ${owners.size} fichas`, { involvedSlugs: [...owners].sort() }); continue; }
    const known = idx.slugRef.get(it.slug);
    const mism = known && [...known.entries()].find(([o, n]) => o !== 'plan' && n !== r.norm);
    if (mism) { block('REF_MISMATCH', `el plan dice ${r.norm} y ${mism[0]} dice ${mism[1]}`); continue; }
    if (planLoc.get(r.norm)?.size > 1) { block('SOURCE_CONFLICT', `varias fuentes para ${r.norm}`); continue; }
    try { r.canonical = canonicalPathFor(r.norm); } catch (e) { block(e.code, e.message); continue; }
    const other = [...(idx.canonOwners.get(r.canonical) || [])].filter((s) => s !== it.slug);
    const mOther = idx.manifestCanon.get(r.canonical);
    if (other.length || (mOther && mOther !== it.slug)) { block('CANONICAL_PATH_IN_USE', `${r.canonical} ya lo usa otra ficha`, { involvedSlugs: [...new Set([...other, mOther].filter(Boolean))] }); continue; }
    let src;
    try { src = resolveSource(it.source, ctx, r.norm); } catch (e) { block(e.code, e.message); continue; }
    if (!exists(src.file)) { block('SOURCE_MISSING', `no existe la fuente ${it.source}`); continue; }
    const srcBuf = fs.readFileSync(src.file);
    let meta;
    try { meta = await inspectSource(srcBuf); } catch (e) { block(e.code, e.message); continue; }
    r.sourceKind = src.kind; r.sourceLocator = src.locator; r.sourceSha256 = sha256(srcBuf); r.sourceBytes = srcBuf.length; r.sourceDimensions = `${meta.width}x${meta.height}`;
    const fromPlan = it.badgeReview || null, fromPolicy = ctx.policy.badgeReviews?.[r.sourceSha256] || null;
    if (fromPlan && fromPolicy && (fromPlan.classification !== fromPolicy.classification || fromPlan.decision !== fromPolicy.decision)) { block('BADGE_REVIEW_CONFLICT', 'el plan y policy.json clasifican distinto esta fuente'); continue; }
    r.badge = fromPolicy || fromPlan;
    const badgeBlock = checkBadgeReview(r.badge, { norm: r.norm, sourceSha256: r.sourceSha256 });
    if (badgeBlock) { block(badgeBlock.status, badgeBlock.reason); continue; }
    r.visualReviewedBy = r.badge.visualReviewedBy || r.badge.reviewedBy; r.visualReviewedAt = r.badge.reviewedAt;
    const ownerBlock = checkOwnerApproval(r.badge, { sourceSha256: r.sourceSha256 });
    r.ownerApproval = ownerBlock ? { status: ownerBlock.status } : { status: 'APPROVED', by: r.badge.ownerApprovedBy, at: r.badge.ownerApprovedAt, decision: r.badge.ownerDecision, scope: r.badge.ownerScope };
    if (ownerBlock) {
      // solo audit y dry-run toleran la falta de aprobación (para mostrarla); apply y cualquier otro uso bloquean
      if (ownerBlock.status === 'OWNER_APPROVAL_MISSING' && (ctx.mode === 'audit' || ctx.mode === 'dry-run')) r.pendingOwner = ownerBlock.reason;
      else { block(ownerBlock.status, ownerBlock.reason); continue; }
    }
    const prev = entries[it.slug];
    if (prev && prev.sourceSha256 !== r.sourceSha256 && !ctx.acceptChanged) { block('SOURCE_CHANGED', `fuente cambiada ${prev.sourceSha256.slice(0, 12)}→${r.sourceSha256.slice(0, 12)}; requiere revisión y --accept-changed`); continue; }
    const opt = await optimize(srcBuf);
    r.optimized = opt.buf; r.optimizedSha256 = sha256(opt.buf); r.optimizedBytes = opt.buf.length; r.optimizedDimensions = `${opt.width}x${opt.height}`;
    const target = path.join(ctx.root, 'public', r.canonical);
    const onDisk = exists(target) ? sha256(fs.readFileSync(target)) : null;
    if (onDisk && onDisk !== r.optimizedSha256) {
      // solo se sustituye la imagen canónica que esta misma ficha publicó antes y tras aceptar el cambio de fuente
      if (prev && ctx.acceptChanged && onDisk === prev.optimizedSha256 && prev.canonicalImage === r.canonical) r.replaceExisting = onDisk;
      else { block('CANONICAL_HASH_MISMATCH', `${r.canonical} existe con otro hash (${onDisk.slice(0, 12)})`); continue; }
    }
    if (prev && prev.sourceSha256 === r.sourceSha256 && prev.optimizedSha256 === r.optimizedSha256 && onDisk === r.optimizedSha256 && p.images[0] === r.canonical) { block('UNCHANGED', 'ya migrado'); continue; }
    Object.assign(r, await quality(srcBuf, opt.buf));
    if (r.optimizedBytes >= r.sourceBytes) r.warning = 'OPTIMIZED_NOT_SMALLER';   // la fuente ya estaba comprimida: revisar si conviene migrar
    r.previousImage = prev ? prev.previousImage : p.images[0];
    r.productId = p.id; r.fileExists = !!onDisk;
    r.status = r.pendingOwner ? 'READY_PENDING_OWNER_APPROVAL' : prev ? 'READY_UPDATE' : 'READY';
    if (r.pendingOwner) r.reason = r.pendingOwner;
  }
  return { items: out, globalProblems: idx.problems };
}

const READY = (r) => r.status === 'READY' || r.status === 'READY_UPDATE';

/** Calcula los nuevos products.json y manifest (en memoria). */
export function prepareData(ctx, ready, now) {
  const products = structuredClone(ctx.products.data);
  const man = structuredClone(ctx.manifest.data);
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  man.cplus ||= { schemaVersion: SCHEMA_VERSION, description: 'Imagen canónica por referencia del proveedor (C+). Ver docs/cplus-image-migration.md.', entries: {} };
  man.cplus.entries ||= {};
  for (const r of ready) {
    const p = bySlug.get(r.slug);
    p.images = [r.canonical, ...p.images.slice(1)];
    if (man.items?.[r.slug]) {   // la localización por slug queda como histórico; images:validate solo exige coherencia de items
      man.superseded ||= {};
      man.superseded[r.slug] = { ...man.items[r.slug], supersededBy: r.canonical, supersededAt: now };
      delete man.items[r.slug];
      man.superseded = sortKeys(man.superseded);
    }
    man.cplus.entries[r.slug] = assertPortable({
      schemaVersion: SCHEMA_VERSION, toolVersion: TOOL_VERSION, encoder: ctx.encoder, slug: r.slug, productId: r.productId,
      providerRefOriginal: String(r.ref).trim(), providerRefNormalized: r.norm, canonicalImage: r.canonical, previousImage: r.previousImage,
      sourceKind: r.sourceKind, sourceLocator: r.sourceLocator, sourceSha256: r.sourceSha256, optimizedSha256: r.optimizedSha256,
      sourceBytes: r.sourceBytes, optimizedBytes: r.optimizedBytes, sourceDimensions: r.sourceDimensions, optimizedDimensions: r.optimizedDimensions,
      format: ENCODE.format, quality: ENCODE.quality, progressive: ENCODE.progressive, subsampling: ENCODE.subsampling, maxSide: ENCODE.maxSide,
      ssim: r.ssim, psnr: r.psnr,
      badgeClassification: r.badge.classification, badgeDecision: r.badge.decision, badgeReviewedBy: r.badge.reviewedBy, badgeReviewedAt: r.badge.reviewedAt, badgeReason: r.badge.reason,
      ...(r.badge.evidence ? { badgeEvidence: r.badge.evidence } : {}),
      ...(r.badge.currentClassification ? { previousImageBadgeClassification: r.badge.currentClassification } : {}),
      badgeVisualReviewedBy: r.visualReviewedBy,
      ownerApprovedBy: r.badge.ownerApprovedBy, ownerApprovedAt: r.badge.ownerApprovedAt, ownerDecision: r.badge.ownerDecision, ownerScope: r.badge.ownerScope, ownerReason: r.badge.ownerReason,
      migratedAt: now, lastVerifiedAt: now, status: 'MIGRATED',
    });
  }
  man.cplus.entries = sortKeys(man.cplus.entries);
  return { products, manifest: man };
}

// ------------------------------------------------------------ transacción
function failpoint(ctx, name) {
  if ((ctx.failAt || process.env.CPLUS_FAIL_AT) === name) throw new CplusError('INJECTED_FAILURE', `fallo simulado en ${name}`);
}
function writeVerified(file, buf) {
  fs.writeFileSync(file, buf);
  if (sha256(fs.readFileSync(file)) !== sha256(buf)) throw new CplusError('WRITE_VERIFY_FAILED', file);
}
const rel = (root, f) => path.relative(root, f).split(path.sep).join('/');

/** Aplica los elementos READY de forma transaccional. Devuelve la ruta del journal. */
export async function applyTransaction(ctx, assessed, { now = new Date().toISOString() } = {}) {
  const ready = assessed.items.filter(READY);
  if (ctx.plan.length > MAX_BATCH || ready.length > MAX_BATCH) throw new CplusError('LIMIT_EXCEEDED', `máximo ${MAX_BATCH} productos por ejecución (plan ${ctx.plan.length}, listos ${ready.length})`);
  if (!ready.length) return { journalFile: null, ready: 0 };
  ctx.encoder ||= await encoderId();
  // 1-5. Todo se prepara y verifica antes de tocar el árbol.
  const { products, manifest } = prepareData(ctx, ready, now);
  const prodText = serializeJson(products, ctx.products.fmt), manText = serializeJson(manifest, ctx.manifest.fmt);
  const txId = `${now.replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const txDir = path.join(ctx.root, TX_DIR, txId), stage = path.join(txDir, 'staging'), backup = path.join(txDir, 'backup');
  fs.mkdirSync(path.join(stage, 'images'), { recursive: true }); fs.mkdirSync(backup, { recursive: true });
  const prodFile = path.join(ctx.root, PRODUCTS_REL), manFile = path.join(ctx.root, MANIFEST_REL);
  const journalFile = path.join(txDir, 'journal.json');
  const journal = {
    txId, date: now, toolVersion: TOOL_VERSION, schemaVersion: SCHEMA_VERSION, encoder: ctx.encoder, status: 'PREPARING', rollbackStatus: null,
    before: { products: ctx.products.sha, manifest: ctx.manifest.sha }, after: { products: sha256(Buffer.from(prodText)), manifest: sha256(Buffer.from(manText)) },
    items: ready.map((r) => ({ slug: r.slug, ref: r.ref, refNormalized: r.norm, previousImage: r.previousImage, canonicalImage: r.canonical, sourceSha256: r.sourceSha256, optimizedSha256: r.optimizedSha256, status: 'PENDING' })),
    createdFiles: [], replacedFiles: [], restoredFiles: [],
  };
  const saveJournal = () => fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2) + '\n');
  saveJournal();
  try {
    for (const r of ready) writeVerified(path.join(stage, 'images', `${r.norm}.jpg`), r.optimized);
    writeVerified(path.join(stage, 'products.json'), Buffer.from(prodText, 'utf8'));
    writeVerified(path.join(stage, 'image-localization.json'), Buffer.from(manText, 'utf8'));
    JSON.parse(fs.readFileSync(path.join(stage, 'products.json'), 'utf8')); JSON.parse(fs.readFileSync(path.join(stage, 'image-localization.json'), 'utf8'));
    fs.copyFileSync(prodFile, path.join(backup, 'products.json')); fs.copyFileSync(manFile, path.join(backup, 'image-localization.json'));
    if (sha256(fs.readFileSync(path.join(backup, 'products.json'))) !== ctx.products.sha || sha256(fs.readFileSync(path.join(backup, 'image-localization.json'))) !== ctx.manifest.sha)
      throw new CplusError('CONCURRENT_MODIFICATION', 'products.json o el manifest cambiaron durante la preparación');
    journal.status = 'PREPARED'; saveJournal();
    failpoint(ctx, 'before-commit');
  } catch (e) {
    journal.status = 'ABORTED_BEFORE_COMMIT'; journal.rollbackStatus = 'NOT_NEEDED'; journal.error = e.message; saveJournal();
    fs.rmSync(stage, { recursive: true, force: true });
    throw Object.assign(e, { journalFile, phase: 'prepare' });
  }
  // 6-9. Sustitución: imágenes nuevas (rename), luego manifest y products.json (rename atómico).
  try {
    const provDir = path.join(ctx.root, 'public', CANONICAL_DIR);
    fs.mkdirSync(provDir, { recursive: true });
    for (const r of ready) {
      const target = path.join(ctx.root, 'public', r.canonical);
      if (exists(target) && r.replaceExisting) {
        const cur = sha256(fs.readFileSync(target));
        if (cur !== r.replaceExisting) throw new CplusError('CANONICAL_HASH_MISMATCH', `${r.canonical} cambió durante la transacción`);
        const bk = path.join(backup, 'images', `${r.norm}.jpg`);
        fs.mkdirSync(path.dirname(bk), { recursive: true }); fs.copyFileSync(target, bk);
        if (sha256(fs.readFileSync(bk)) !== cur) throw new CplusError('WRITE_VERIFY_FAILED', bk);
        fs.renameSync(path.join(stage, 'images', `${r.norm}.jpg`), target);
        journal.replacedFiles.push({ path: rel(ctx.root, target), before: cur, after: r.optimizedSha256, backup: rel(txDir, bk) });
      } else if (exists(target)) {
        if (sha256(fs.readFileSync(target)) !== r.optimizedSha256) throw new CplusError('CANONICAL_HASH_MISMATCH', `${r.canonical} apareció con otro hash`);
        journal.items.find((j) => j.slug === r.slug).file = 'REUSED';
      } else {
        fs.renameSync(path.join(stage, 'images', `${r.norm}.jpg`), target);
        journal.createdFiles.push({ path: rel(ctx.root, target), sha256: r.optimizedSha256 });
      }
      saveJournal();
      failpoint(ctx, 'after-first-image');
    }
    failpoint(ctx, 'after-images');
    fs.renameSync(path.join(stage, 'image-localization.json'), manFile);
    journal.replacedFiles.push({ path: MANIFEST_REL, before: ctx.manifest.sha, after: journal.after.manifest }); saveJournal();
    failpoint(ctx, 'after-manifest');
    fs.renameSync(path.join(stage, 'products.json'), prodFile);
    journal.replacedFiles.push({ path: PRODUCTS_REL, before: ctx.products.sha, after: journal.after.products }); saveJournal();
    failpoint(ctx, 'after-products');
    if (sha256(fs.readFileSync(prodFile)) !== journal.after.products || sha256(fs.readFileSync(manFile)) !== journal.after.manifest) throw new CplusError('POST_COMMIT_VERIFY_FAILED', 'hash final inesperado');
    journal.items.forEach((j) => { j.status = 'MIGRATED'; });
    journal.status = 'COMMITTED'; saveJournal();
    fs.rmSync(stage, { recursive: true, force: true });
    return { journalFile, ready: ready.length };
  } catch (e) {
    const restored = autoRollback(ctx, journal, backup);
    journal.status = 'FAILED_ROLLED_BACK'; journal.error = e.message; journal.restoredFiles = restored; saveJournal();
    fs.rmSync(stage, { recursive: true, force: true });
    throw Object.assign(e, { journalFile, phase: 'commit', restored });
  }
}

function restoreFile(src, dest) {
  const tmp = `${dest}.cplus-restore-${process.pid}`;
  fs.copyFileSync(src, tmp); fs.renameSync(tmp, dest);
}
/** Deshace una transacción fallida: restaura products.json y el manifest y retira solo los archivos que creó. */
function autoRollback(ctx, journal, backup) {
  const restored = [];
  try {
    restoreFile(path.join(backup, 'image-localization.json'), path.join(ctx.root, MANIFEST_REL)); restored.push(MANIFEST_REL);
    restoreFile(path.join(backup, 'products.json'), path.join(ctx.root, PRODUCTS_REL)); restored.push(PRODUCTS_REL);
    for (const f of journal.replacedFiles.filter((x) => x.backup)) { restoreFile(path.join(path.dirname(backup), f.backup), path.join(ctx.root, f.path)); restored.push(f.path); }
    for (const f of journal.createdFiles) {   // archivos nuevos de esta transacción, nunca referenciados por datos confirmados
      const abs = path.join(ctx.root, f.path);
      if (exists(abs) && sha256(fs.readFileSync(abs)) === f.sha256) { fs.rmSync(abs); restored.push(`removed ${f.path}`); }
    }
    const ok = sha256(fs.readFileSync(path.join(ctx.root, PRODUCTS_REL))) === journal.before.products && sha256(fs.readFileSync(path.join(ctx.root, MANIFEST_REL))) === journal.before.manifest;
    journal.rollbackStatus = ok ? 'RESTORED_EXACT' : 'RESTORE_MISMATCH';
  } catch (e) { journal.rollbackStatus = `RESTORE_FAILED: ${e.message}`; }
  return restored;
}

/** Rollback explícito de un apply confirmado. No borra imágenes salvo --delete-created. */
export function rollback(root, journalFile, { deleteCreated = false } = {}) {
  root = path.resolve(root);
  const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  if (journal.status !== 'COMMITTED') throw new CplusError('ROLLBACK_NOT_APPLICABLE', `estado del journal: ${journal.status}`);
  const backup = path.join(path.dirname(journalFile), 'backup');
  const prodFile = path.join(root, PRODUCTS_REL), manFile = path.join(root, MANIFEST_REL);
  const cur = { products: sha256(fs.readFileSync(prodFile)), manifest: sha256(fs.readFileSync(manFile)) };
  const restored = [];
  if (cur.products === journal.after.products && cur.manifest === journal.after.manifest) {
    restoreFile(path.join(backup, 'image-localization.json'), manFile); restoreFile(path.join(backup, 'products.json'), prodFile);
    restored.push(MANIFEST_REL, PRODUCTS_REL);
    for (const f of journal.replacedFiles.filter((x) => x.backup)) { restoreFile(path.join(path.dirname(journalFile), f.backup), path.join(root, f.path)); restored.push(f.path); }
    journal.rollbackStatus = 'RESTORED_EXACT';
  } else {   // hubo cambios posteriores: deshace solo lo de esta transacción
    const P = readJsonPreserving(prodFile), Mf = readJsonPreserving(manFile);
    const bk = JSON.parse(fs.readFileSync(path.join(backup, 'image-localization.json'), 'utf8'));
    for (const it of journal.items) {
      const p = P.data.find((x) => x.slug === it.slug);
      if (p && p.images?.[0] === it.canonicalImage) { p.images[0] = it.previousImage; restored.push(`${it.slug} images[0]`); }
      if (Mf.data.cplus?.entries?.[it.slug]) delete Mf.data.cplus.entries[it.slug];
      if (Mf.data.superseded?.[it.slug] && bk.items?.[it.slug]) { Mf.data.items[it.slug] = bk.items[it.slug]; delete Mf.data.superseded[it.slug]; }
    }
    if (Mf.data.cplus && !Object.keys(Mf.data.cplus.entries || {}).length) delete Mf.data.cplus;
    if (Mf.data.superseded && !Object.keys(Mf.data.superseded).length) delete Mf.data.superseded;
    if (Mf.data.items) Mf.data.items = sortKeys(Mf.data.items);
    const tmpP = `${prodFile}.cplus-tmp`, tmpM = `${manFile}.cplus-tmp`;
    fs.writeFileSync(tmpM, serializeJson(Mf.data, Mf.fmt)); fs.writeFileSync(tmpP, serializeJson(P.data, P.fmt));
    fs.renameSync(tmpM, manFile); fs.renameSync(tmpP, prodFile);
    journal.rollbackStatus = 'RESTORED_TARGETED';
  }
  if (deleteCreated) for (const f of journal.createdFiles) {
    const abs = path.join(root, f.path);
    const inUse = JSON.parse(fs.readFileSync(prodFile, 'utf8')).some((p) => (p.images || []).includes('/' + f.path.replace(/^public\//, '')));
    if (exists(abs) && !inUse && sha256(fs.readFileSync(abs)) === f.sha256) { fs.rmSync(abs); restored.push(`removed ${f.path}`); }
  }
  journal.status = 'ROLLED_BACK'; journal.restoredFiles = restored; journal.rolledBackAt = new Date().toISOString();
  fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2) + '\n');
  return { rollbackStatus: journal.rollbackStatus, restored };
}

/** Verificación de solo lectura del estado C+. */
export function verify(root) {
  root = path.resolve(root);
  const P = readJsonPreserving(path.join(root, PRODUCTS_REL)).data, M = readJsonPreserving(path.join(root, MANIFEST_REL)).data;
  const problems = [], entries = M.cplus?.entries || {}, bySlug = new Map(P.map((p) => [p.slug, p]));
  const refSeen = new Map(), canonSeen = new Map();
  for (const [slug, e] of Object.entries(entries)) {
    try { assertPortable(e); } catch (x) { problems.push(x.message); }
    try { assertCanonicalPath(e.canonicalImage); } catch (x) { problems.push(x.message); continue; }
    if (e.slug !== slug) problems.push(`${slug}: slug interno distinto (${e.slug})`);
    try { if (normalizeRef(e.providerRefOriginal) !== e.providerRefNormalized) problems.push(`${slug}: normalización incoherente`); } catch (x) { problems.push(`${slug}: ${x.message}`); }
    try { if (canonicalPathFor(e.providerRefNormalized) !== e.canonicalImage) problems.push(`${slug}: ruta canónica no corresponde a la referencia`); } catch (x) { problems.push(`${slug}: ${x.message}`); }
    if (refSeen.has(e.providerRefNormalized)) problems.push(`DUPLICATE_REF ${e.providerRefNormalized}: ${refSeen.get(e.providerRefNormalized)}, ${slug}`);
    refSeen.set(e.providerRefNormalized, slug);
    if (canonSeen.has(e.canonicalImage)) problems.push(`DUPLICATE_CANONICAL ${e.canonicalImage}`);
    canonSeen.set(e.canonicalImage, slug);
    const p = bySlug.get(slug);
    if (!p) { problems.push(`${slug}: no existe en products.json`); continue; }
    if (p.id !== e.productId) problems.push(`${slug}: productId distinto`);
    if (p.images?.[0] !== e.canonicalImage) problems.push(`${slug}: images[0]=${p.images?.[0]} y el manifest dice ${e.canonicalImage}`);
    const f = path.join(root, 'public', e.canonicalImage);
    if (!exists(f)) { problems.push(`${slug}: falta ${e.canonicalImage}`); continue; }
    if (sha256(fs.readFileSync(f)) !== e.optimizedSha256) problems.push(`${slug}: hash distinto en ${e.canonicalImage}`);
    if (M.items?.[slug]) problems.push(`${slug}: sigue en items (debería estar en superseded)`);
    if (e.toolVersion !== '1.0.0') {   // desde 1.1.0 cada entrada debe llevar revisión de sellos ALLOW válida
      const b = checkBadgeReview({ classification: e.badgeClassification, decision: e.badgeDecision, reviewedBy: e.badgeReviewedBy, reviewedAt: e.badgeReviewedAt, reason: e.badgeReason, evidence: e.badgeEvidence, sourceSha256: e.sourceSha256 }, { sourceSha256: e.sourceSha256 });
      if (b) problems.push(`${slug}: ${b.status} ${b.reason}`);
    }
    if (!['1.0.0', '1.1.0'].includes(e.toolVersion)) {   // desde 1.2.0 además debe llevar la aprobación del propietario ligada al sourceSha256
      const o = checkOwnerApproval(e, { sourceSha256: e.sourceSha256 });
      if (o) problems.push(`${slug}: ${o.status} ${o.reason}`);
      if (!nonEmpty(e.badgeVisualReviewedBy)) problems.push(`${slug}: falta badgeVisualReviewedBy`);
    }
  }
  for (const p of P) for (const img of p.images || []) if (typeof img === 'string' && img.startsWith(CANONICAL_DIR) && !Object.values(entries).some((e) => e.canonicalImage === img && e.slug === p.slug))
    problems.push(`${p.slug}: usa ${img} sin entrada C+ propia`);
  return { entries: Object.keys(entries).length, problems };
}

// -------------------------------------------------------------- dry-run
const fileSha = (f) => (exists(f) ? sha256(fs.readFileSync(f)) : null);
function snapshotTree(root) {
  const prov = path.join(root, 'public', CANONICAL_DIR);
  return { products: fileSha(path.join(root, PRODUCTS_REL)), manifest: fileSha(path.join(root, MANIFEST_REL)), provider: exists(prov) ? fs.readdirSync(prov).sort().map((f) => `${f}:${fileSha(path.join(prov, f))}`) : [], tx: exists(path.join(root, TX_DIR)) ? fs.readdirSync(path.join(root, TX_DIR)).sort() : [] };
}
export async function dryRun(ctx, { keep = false, now } = {}) {
  const before = snapshotTree(ctx.root);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cplus-dryrun-'));
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  fs.copyFileSync(path.join(ctx.root, PRODUCTS_REL), path.join(tmp, PRODUCTS_REL));
  fs.copyFileSync(path.join(ctx.root, MANIFEST_REL), path.join(tmp, MANIFEST_REL));
  const prov = path.join(ctx.root, 'public', CANONICAL_DIR);
  if (exists(prov)) fs.cpSync(prov, path.join(tmp, 'public', CANONICAL_DIR), { recursive: true });
  const sim = loadContext({ ...ctx, root: tmp, repoRoot: ctx.root, products: undefined, manifest: undefined, plan: ctx.plan });
  const assessed = await assess(sim);
  let res = { journalFile: null, ready: 0 };
  try { res = await applyTransaction(sim, assessed, { now }); } catch (e) { res.error = e.message; }
  const afterP = JSON.parse(fs.readFileSync(path.join(tmp, PRODUCTS_REL), 'utf8'));
  const diff = [];
  ctx.products.data.forEach((p, i) => { if (JSON.stringify(p) !== JSON.stringify(afterP[i])) diff.push({ slug: p.slug, images0: [p.images?.[0], afterP[i].images?.[0]] }); });
  const after = snapshotTree(ctx.root);
  const report = { tmp: keep ? tmp : '(eliminado)', assessed: assessed.items.map(stripBuf), result: res, diff, realTreeUnchanged: JSON.stringify(before) === JSON.stringify(after), verify: res.ready ? verify(tmp) : null };
  if (!keep) fs.rmSync(tmp, { recursive: true, force: true });
  return report;
}
const stripBuf = ({ optimized, ...r }) => r;

// ------------------------------------------------------------------ CLI
function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const k = a.slice(2), next = argv[i + 1];
    if (['apply', 'accept-changed', 'delete-created', 'keep-temp'].includes(k)) o[k] = true;
    else { o[k] = next; i++; }
  }
  return o;
}
function printItems(items) {
  const counts = {};
  for (const r of items) {
    counts[r.status] = (counts[r.status] || 0) + 1;
    const extra = r.optimizedBytes ? ` ${r.sourceBytes}→${r.optimizedBytes} B${r.ssim != null ? ` ssim=${r.ssim} psnr=${r.psnr}` : ''}${r.warning ? ` ⚠ ${r.warning}` : ''}` : '';
    const rev = r.visualReviewedBy ? ` | revisión visual: ${r.visualReviewedBy} (${r.visualReviewedAt}) | aprobación propietario: ${r.ownerApproval?.status === 'APPROVED' ? `${r.ownerApproval.by} (${r.ownerApproval.at}, ${r.ownerApproval.decision}, sha ${String(r.ownerApproval.scope).slice(0, 12)})` : r.ownerApproval?.status}` : '';
    console.log(`  ${String(r.status).padEnd(24)} ${r.slug} ${r.norm || r.ref || ''}${extra}${r.reason ? ` — ${r.reason}` : ''}${r.involvedSlugs?.length ? ` [${r.involvedSlugs.join(', ')}]` : ''}${rev}`);
  }
  console.log('  resumen:', JSON.stringify(counts));
}
export async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv); const mode = a._[0];
  const base = { root: a.root || process.cwd(), planFile: a.plan, ownerCheckout: a['owner-checkout'], providerCache: a['provider-cache'], catalogRefs: a['catalog-refs'], acceptChanged: !!a['accept-changed'], policyFile: a.policy, mode };
  const report = (obj) => { if (a.report) fs.writeFileSync(a.report, JSON.stringify(obj, null, 2) + '\n'); };
  if (mode === 'verify') { const v = verify(base.root); console.log(`[cplus] verify: ${v.entries} entradas, ${v.problems.length} problemas`); v.problems.forEach((p) => console.log('  ' + p)); report(v); return v.problems.length ? 1 : 0; }
  if (mode === 'rollback') { if (!a.journal) throw new CplusError('ARGS', '--journal requerido'); const r = rollback(base.root, a.journal, { deleteCreated: !!a['delete-created'] }); console.log(`[cplus] rollback: ${r.rollbackStatus}`, r.restored); report(r); return 0; }
  if (!['audit', 'dry-run', 'apply'].includes(mode)) { console.error('uso: cplus-image-migration.mjs <audit|dry-run|apply|rollback|verify> --plan plan.json [opciones]'); return 2; }
  if (!a.plan) throw new CplusError('ARGS', '--plan requerido');
  if (mode === 'apply' && !a.apply) { console.error('[cplus] apply requiere --apply explícito; no se escribió nada'); return 2; }
  const ctx = loadContext(base);
  if (mode === 'dry-run') { const r = await dryRun(ctx, { keep: !!a['keep-temp'] }); console.log('[cplus] dry-run'); printItems(r.assessed); console.log(`  aplicables en la simulación: ${r.result.ready} | fichas con images[0] distinto: ${r.diff.length} | árbol real sin cambios: ${r.realTreeUnchanged}${r.result.error ? ` | error: ${r.result.error}` : ''}`); report(r); return r.realTreeUnchanged ? 0 : 1; }
  const assessed = await assess(ctx);
  console.log(`[cplus] ${mode}`); printItems(assessed.items); assessed.globalProblems.forEach((p) => console.log('  global: ' + p));
  if (mode === 'audit') { report({ items: assessed.items.map(stripBuf), globalProblems: assessed.globalProblems }); return 0; }
  const res = await applyTransaction(ctx, assessed);
  console.log(`[cplus] apply: ${res.ready} migrados${res.journalFile ? `; journal ${rel(ctx.root, res.journalFile)}` : ''}`);
  report({ items: assessed.items.map(stripBuf), journal: res.journalFile ? rel(ctx.root, res.journalFile) : null });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((c) => process.exit(c), (e) => { console.error(`[cplus] ${e.message}`); if (e.restored) console.error('  restaurado:', e.restored); if (e.journalFile) console.error('  journal:', e.journalFile); process.exit(e.code === 'LIMIT_EXCEEDED' ? 2 : 3); });
}
