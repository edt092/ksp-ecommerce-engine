// Tests de scripts/catalog-additions-release.mjs (node:test).
// Cada prueba construye un repositorio Git real en el tmp del sistema, con la misma forma que el caso real:
// main (productos existentes) → commit de imágenes → commit de datos con categoryId tipo slug (verificación)
// → commit de datos normalizado (fuente). Las imágenes WebP se generan con sharp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import {
  MAX_BATCH, productHash, canonicalJson, normalizeCategoryId, normalizeName, normalizeRef, parseWebp, checkImage,
  runAudit, runDryRun, runApply, runVerify, runRollback, ReleaseError, serializeJson,
} from './catalog-additions-release.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const json = (d) => serializeJson(d, { eol: '\n', finalNewline: true });
const webp = (w, h, color = { r: 200, g: 40, b: 40 }) => sharp({ create: { width: w, height: h, channels: 3, background: color } }).webp({ quality: 80 }).toBuffer();

const CATEGORIES = [
  { id: 'mugs', slug: 'mugs-y-termos-personalizados', name: 'Mugs' },
  { id: 'hogar', slug: 'hogar', name: 'Hogar' },
  { id: 'llaveros', slug: 'llaveros-personalizados', name: 'Llaveros' },
];
const EXISTING = [
  { id: 'mug-existente-1', slug: 'mug-existente-1', categoryId: 'mugs', name: 'Mug Existente 300 ml', images: ['/images/products/mug-existente-1.jpg'], referencia_proveedor: 'EX-1', is_ai_optimized: true },
  { id: 'vaso-existente-2', slug: 'vaso-existente-2', categoryId: 'hogar', name: 'Vaso Existente', images: ['/images/products/cp-used-9.webp'], is_ai_optimized: true },
  { id: 'llavero-viejo-ll-77', slug: 'llavero-viejo-ll-77', categoryId: 'llaveros', name: 'Llavero Viejo', images: ['/images/products/ll-77.jpg'], is_ai_optimized: false },
];
const cand = (n, over = {}) => ({ id: `producto-${n}-zz-${n}`, slug: `producto-${n}-zz-${n}`, categoryId: 'hogar', name: `Producto Nuevo ${n}`, images: [`/images/products/cp-zz-${n}.webp`], referencia_proveedor: `ZZ-${n}`, is_ai_optimized: true, story: `Historia ${n}`, ...over });

/**
 * Crea el repo de prueba. `adds` = [{ product (versión de verificación), image: Buffer|null }].
 * Devuelve shas y rutas. El destino es el working tree en main (limpio).
 */
async function fixture(adds, { extraMainImages = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-add-fx-'));
  g(dir, 'init', '-q', '-b', 'main'); g(dir, 'config', 'user.email', 't@t'); g(dir, 'config', 'user.name', 't'); g(dir, 'config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true }); fs.mkdirSync(path.join(dir, 'public/images/products'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitignore'), '/.catalog-additions-tx/\n');
  fs.writeFileSync(path.join(dir, 'data/categories.json'), json(CATEGORIES));
  fs.writeFileSync(path.join(dir, 'data/products.json'), json(EXISTING));
  fs.writeFileSync(path.join(dir, 'public/images/products/keep.txt'), 'x');
  for (const [p, buf] of Object.entries(extraMainImages)) fs.writeFileSync(path.join(dir, 'public', p), buf);
  g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', 'main');
  const main = g(dir, 'rev-parse', 'HEAD');
  g(dir, 'update-ref', 'refs/remotes/origin/main', main);
  g(dir, 'checkout', '-q', '-b', 'additions');
  for (const a of adds) if (a.image) fs.writeFileSync(path.join(dir, 'public', a.product.images[0]), a.image);
  g(dir, 'add', '-A'); g(dir, 'commit', '-q', '--allow-empty', '-m', 'images');
  const imageCommit = g(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'data/products.json'), json([...EXISTING, ...adds.map((a) => a.product)]));
  g(dir, 'commit', '-q', '-am', 'data (categoryId slug)');
  const verifyCommit = g(dir, 'rev-parse', 'HEAD');
  const norm = adds.map((a) => { try { return { ...a.product, categoryId: normalizeCategoryId(a.product.categoryId, CATEGORIES).normalized }; } catch { return a.product; } });
  fs.writeFileSync(path.join(dir, 'data/products.json'), json([...EXISTING, ...norm]));
  g(dir, 'commit', '-q', '--allow-empty', '-am', 'data normalized');
  const sourceDataCommit = g(dir, 'rev-parse', 'HEAD');
  g(dir, 'checkout', '-q', 'main');
  return { dir, main, imageCommit, verifyCommit, sourceDataCommit, normalized: norm };
}
function approve(fx, ids, over = {}, itemOver = {}) {
  const items = ids.map((id, i) => {
    const p = fx.normalized.find((x) => x.id === id) || cand(999);
    const rel = `public${p.images[0]}`;
    let blob = '';
    try { blob = g(fx.dir, 'rev-parse', `${fx.imageCommit}:${rel}`); } catch { blob = '0'.repeat(40); }
    return { position: i + 1, candidateId: id, referencia: p.referencia_proveedor, slug: p.slug, productSha256: productHash(p), image: { path: p.images[0], blob }, imageReview: { status: 'CLEAN' }, ...(itemOver[id] || {}) };
  });
  const a = { schemaVersion: 1, lot: 'test-lot', site: 'test', status: 'APPROVED_FOR_APPLY', approvedBy: 'tests', approvedAt: '2026-12-12', cutoffDate: '2026-12-12', auditedMain: fx.main, sourceDataCommit: fx.sourceDataCommit, verifyCommit: fx.verifyCommit, imageCommit: fx.imageCommit, noAutomaticSubstitution: true, items, ...over };
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cat-add-ap-')), 'lot.json');
  fs.writeFileSync(f, JSON.stringify(a, null, 2));
  return f;
}
const codes = (r) => (r.errors || []).map((e) => e.code);
const outDir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cat-add-out-')), 'sim');

let IMG1000, IMG800, IMG799, BASE;
test('preparar imágenes', async () => {
  IMG1000 = await webp(1000, 1000); IMG800 = await webp(800, 800, { r: 10, g: 120, b: 10 }); IMG799 = await webp(799, 800);
  BASE = await fixture([
    { product: cand(1, { categoryId: 'mugs-y-termos-personalizados' }), image: IMG1000 },
    { product: cand(2), image: IMG800 },
  ]);
});

// ---------------------------------------------------------------- unidades
test('categoryId válido se conserva y slug se normaliza con categories.json', () => {
  assert.deepEqual(normalizeCategoryId('hogar', CATEGORIES), { value: 'hogar', normalized: 'hogar', changed: false, rule: 'id válido' });
  const r = normalizeCategoryId('llaveros-personalizados', CATEGORIES);
  assert.equal(r.normalized, 'llaveros'); assert.equal(r.changed, true);
});
test('categoryId desconocido o ambiguo se rechaza', () => {
  assert.throws(() => normalizeCategoryId('no-existe', CATEGORIES), (e) => e.code === 'CATEGORY_UNKNOWN');
  const amb = [...CATEGORIES, { id: 'x', slug: 'hogar' }];
  assert.throws(() => normalizeCategoryId('hogar', amb), (e) => e.code === 'CATEGORY_AMBIGUOUS');
  const amb2 = [{ id: 'a', slug: 's' }, { id: 'b', slug: 's' }];
  assert.throws(() => normalizeCategoryId('s', amb2), (e) => e.code === 'CATEGORY_AMBIGUOUS');
});
test('hash canónico: independiente del orden de claves, sensible al contenido', () => {
  assert.equal(productHash({ a: 1, b: [1, 2] }), productHash({ b: [1, 2], a: 1 }));
  assert.notEqual(productHash({ a: 1, b: [1, 2] }), productHash({ a: 1, b: [2, 1] }));
  assert.equal(canonicalJson({ z: 'ñ', a: { y: 1, x: 2 } }), '{"a":{"x":2,"y":1},"z":"ñ"}');
});
test('normalización de nombre y referencia', () => {
  assert.equal(normalizeName('Botilito Metálico 750 ml'), normalizeName('botilito metalico 750ml'));
  assert.equal(normalizeRef(' va 1221_1 '), 'VA-1221-1');
});
test('WebP inválido: truncado, no WebP, basura', async () => {
  assert.throws(() => parseWebp(IMG1000.subarray(0, IMG1000.length - 10)), (e) => e.code === 'IMAGE_INVALID');
  const jpg = await sharp({ create: { width: 900, height: 900, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  assert.throws(() => parseWebp(jpg), (e) => e.code === 'IMAGE_NOT_WEBP');
  const bad = Buffer.from(IMG1000); bad.fill(7, 40);
  await assert.rejects(checkImage(bad), (e) => e.code === 'IMAGE_INVALID');
});
test('dimensiones: 799×800 rechazada, 800×800 aceptada', async () => {
  await assert.rejects(checkImage(IMG799), (e) => e.code === 'IMAGE_TOO_SMALL');
  const ok = await checkImage(IMG800);
  assert.equal(ok.width, 800); assert.equal(ok.height, 800);
});

// -------------------------------------------------------------- integración
test('audit OK en el caso válido (normaliza slug → id)', async () => {
  const r = await runAudit({ repo: BASE.dir, approved: approve(BASE, ['producto-1-zz-1', 'producto-2-zz-2']) });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.items[0].categoryIdBefore, 'mugs-y-termos-personalizados');
  assert.equal(r.items[0].categoryIdAfter, 'mugs');
  assert.equal(r.items[1].categoryIdAfter, 'hogar');
});
test('más de MAX_BATCH (75) productos se rechaza', async () => {
  const ids = Array.from({ length: MAX_BATCH + 1 }, () => 'producto-1-zz-1');
  await assert.rejects(runAudit({ repo: BASE.dir, approved: approve(BASE, ids) }), (e) => e.code === 'BATCH_TOO_LARGE');
});
test('ID no aprobado / falta / orden distinto (--ids)', async () => {
  const ap = approve(BASE, ['producto-1-zz-1', 'producto-2-zz-2']);
  assert.ok(codes(await runAudit({ repo: BASE.dir, approved: ap, ids: 'producto-1-zz-1,producto-2-zz-2,otro' })).includes('APPROVED_LIST_MISMATCH'));
  assert.ok(codes(await runAudit({ repo: BASE.dir, approved: ap, ids: 'producto-1-zz-1' })).includes('APPROVED_LIST_MISMATCH'));
  assert.ok(codes(await runAudit({ repo: BASE.dir, approved: ap, ids: 'producto-2-zz-2,producto-1-zz-1' })).includes('APPROVED_ORDER_MISMATCH'));
  // candidato que no está en la fuente
  assert.ok(codes(await runAudit({ repo: BASE.dir, approved: approve(BASE, ['producto-999-zz-999']) })).includes('NOT_IN_SOURCE'));
});
test('orden distinto dentro del archivo (position) se rechaza', async () => {
  const f = approve(BASE, ['producto-1-zz-1', 'producto-2-zz-2']);
  const a = JSON.parse(fs.readFileSync(f)); a.items[0].position = 2; a.items[1].position = 1; fs.writeFileSync(f, JSON.stringify(a));
  await assert.rejects(runAudit({ repo: BASE.dir, approved: f }), (e) => e.code === 'APPROVED_INVALID');
});
test('hash de producto distinto se rechaza', async () => {
  const f = approve(BASE, ['producto-1-zz-1'], {}, { 'producto-1-zz-1': { productSha256: productHash({ otro: 1 }) } });
  assert.ok(codes(await runAudit({ repo: BASE.dir, approved: f })).includes('PRODUCT_HASH_MISMATCH'));
});
test('referencia o slug distintos del aprobado se rechazan', async () => {
  const f = approve(BASE, ['producto-1-zz-1'], {}, { 'producto-1-zz-1': { referencia: 'ZZ-X', slug: 'otro-slug' } });
  const c = codes(await runAudit({ repo: BASE.dir, approved: f }));
  assert.ok(c.includes('REFERENCE_MISMATCH') && c.includes('SLUG_MISMATCH'));
});
test('blob de imagen distinto se rechaza', async () => {
  const f = approve(BASE, ['producto-1-zz-1'], {}, { 'producto-1-zz-1': { image: { path: '/images/products/cp-zz-1.webp', blob: 'a'.repeat(40) } } });
  assert.ok(codes(await runAudit({ repo: BASE.dir, approved: f })).includes('IMAGE_BLOB_MISMATCH'));
});
test('commit fuente distinto se rechaza (línea de comandos y lote)', async () => {
  const ap = approve(BASE, ['producto-1-zz-1']);
  assert.ok(codes(await runAudit({ repo: BASE.dir, approved: ap, source: BASE.verifyCommit })).includes('SOURCE_COMMIT_UNEXPECTED'));
  const f2 = approve(BASE, ['producto-1-zz-1'], { sourceDataCommit: BASE.verifyCommit, verifyCommit: BASE.sourceDataCommit });
  assert.ok(codes(await runAudit({ repo: BASE.dir, approved: f2 })).includes('SOURCE_COMMIT_UNEXPECTED'));
});
test('main distinto del auditado se rechaza', async () => {
  const fx = await fixture([{ product: cand(1), image: IMG1000 }]);
  fs.writeFileSync(path.join(fx.dir, 'x.txt'), 'x'); g(fx.dir, 'add', 'x.txt'); g(fx.dir, 'commit', '-q', '-m', 'nuevo main');
  g(fx.dir, 'update-ref', 'refs/remotes/origin/main', g(fx.dir, 'rev-parse', 'HEAD'));
  assert.ok(codes(await runAudit({ repo: fx.dir, approved: approve(fx, ['producto-1-zz-1']) })).includes('MAIN_MISMATCH'));
});
test('colisiones con main: id, slug, referencia, imagen, nombre', async () => {
  const fx = await fixture([
    { product: cand(3, { id: 'mug-existente-1' }), image: IMG1000 },
    { product: cand(4, { slug: 'vaso-existente-2' }), image: IMG1000 },
    { product: cand(5, { referencia_proveedor: 'EX-1' }), image: IMG1000 },
    { product: cand(6, { images: ['/images/products/cp-used-9.webp'] }), image: IMG1000 },
    { product: cand(7, { name: 'Mug Existente 300ml' }), image: IMG1000 },
    { product: cand(8, { referencia_proveedor: 'LL-77' }), image: IMG1000 },
  ]);
  const r = await runAudit({ repo: fx.dir, approved: approve(fx, ['mug-existente-1', 'producto-4-zz-4', 'producto-5-zz-5', 'producto-6-zz-6', 'producto-7-zz-7', 'producto-8-zz-8']) });
  const by = (id) => r.items.find((i) => i.candidateId === id).checks.join(' ');
  assert.match(by('mug-existente-1'), /ID_EXISTS/);
  assert.match(by('producto-4-zz-4'), /SLUG_EXISTS/);
  assert.match(by('producto-5-zz-5'), /REFERENCE_EXISTS/);
  assert.match(by('producto-6-zz-6'), /IMAGE_IN_USE/);
  assert.match(by('producto-7-zz-7'), /NAME_CONFLICT/);
  assert.match(by('producto-8-zz-8'), /REFERENCE_EXISTS/); // la referencia aparece en el slug/imagen de un existente
});
test('categoryId desconocido, imagen 799×800 y WebP inválido bloquean el lote', async () => {
  const jpg = await sharp({ create: { width: 900, height: 900, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const fx = await fixture([
    { product: cand(10, { categoryId: 'categoria-fantasma' }), image: IMG1000 },
    { product: cand(11), image: IMG799 },
    { product: cand(12), image: jpg },
    { product: cand(13), image: IMG1000.subarray(0, 200) },
  ]);
  const r = await runAudit({ repo: fx.dir, approved: approve(fx, ['producto-10-zz-10', 'producto-11-zz-11', 'producto-12-zz-12', 'producto-13-zz-13']) });
  const c = codes(r);
  for (const k of ['CATEGORY_UNKNOWN', 'IMAGE_TOO_SMALL', 'IMAGE_NOT_WEBP', 'IMAGE_INVALID']) assert.ok(c.includes(k), `${k} en ${c}`);
});
test('dry-run: simulación fuera del árbol, sin mutaciones, existentes intactos, altas al final', async () => {
  const ap = approve(BASE, ['producto-1-zz-1', 'producto-2-zz-2']);
  const before = { st: g(BASE.dir, 'status', '--porcelain'), raw: fs.readFileSync(path.join(BASE.dir, 'data/products.json'), 'utf8') };
  const out = outDir();
  const r = await runDryRun({ repo: BASE.dir, approved: ap, out });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.targetUnchanged, true);
  assert.equal(g(BASE.dir, 'status', '--porcelain'), before.st);
  assert.equal(fs.readFileSync(path.join(BASE.dir, 'data/products.json'), 'utf8'), before.raw);
  assert.ok(!fs.existsSync(path.join(BASE.dir, 'public/images/products/cp-zz-1.webp')));
  const sim = fs.readFileSync(path.join(out, 'data/products.json'), 'utf8');
  assert.ok(sim.startsWith(before.raw.slice(0, before.raw.length - '\n]\n'.length)), 'prefijo byte a byte');
  const d = JSON.parse(sim);
  assert.deepEqual(d.slice(0, 3), EXISTING);
  assert.deepEqual(d.slice(3).map((p) => p.id), ['producto-1-zz-1', 'producto-2-zz-2']);
  assert.equal(d[3].categoryId, 'mugs');
  assert.equal(r.simulation.categoryFiles, 3); assert.deepEqual(r.simulation.phantomCategories, []);
  assert.ok(fs.existsSync(path.join(out, 'public/images/products/cp-zz-1.webp')));
  // determinista: dos dry-run producen el mismo archivo
  const r2 = await runDryRun({ repo: BASE.dir, approved: ap, out: outDir() });
  assert.equal(r2.simulation.productsSha256, r.simulation.productsSha256);
});
test('dry-run rechaza escribir la simulación dentro del árbol real', async () => {
  await assert.rejects(runDryRun({ repo: BASE.dir, approved: approve(BASE, ['producto-1-zz-1']), out: path.join(BASE.dir, 'sim') }), (e) => e.code === 'DRYRUN_INSIDE_REPO');
});
test('apply bloqueado: lote solo para dry-run, revisión visual pendiente, sin confirmación', async () => {
  const fx = await fixture([{ product: cand(1), image: IMG1000 }]);
  const ap = approve(fx, ['producto-1-zz-1'], { status: 'APPROVED_FOR_DRY_RUN' }, { 'producto-1-zz-1': { imageReview: { status: 'PENDING_VISUAL_REVIEW' } } });
  const c = codes(await runApply({ repo: fx.dir, approved: ap }));
  for (const k of ['CONFIRMATION_REQUIRED', 'LOT_NOT_APPROVED_FOR_APPLY', 'IMAGE_REVIEW_REQUIRED']) assert.ok(c.includes(k), `${k} en ${c}`);
  assert.equal(g(fx.dir, 'status', '--porcelain'), '');
});
test('apply bloqueado con working tree sucio', async () => {
  const fx = await fixture([{ product: cand(1), image: IMG1000 }]);
  fs.writeFileSync(path.join(fx.dir, 'suelto.txt'), 'x');
  const r = await runApply({ repo: fx.dir, approved: approve(fx, ['producto-1-zz-1']), confirm: 'test-lot' });
  assert.ok(codes(r).includes('WORKTREE_DIRTY'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.dir, 'data/products.json'))), EXISTING);
});
test('apply: append al final, prefijo intacto, verify OK e idempotencia', async () => {
  const fx = await fixture([{ product: cand(1, { categoryId: 'llaveros-personalizados' }), image: IMG1000 }, { product: cand(2), image: IMG800 }]);
  const ap = approve(fx, ['producto-1-zz-1', 'producto-2-zz-2']);
  const raw0 = fs.readFileSync(path.join(fx.dir, 'data/products.json'), 'utf8');
  const r = await runApply({ repo: fx.dir, approved: ap, confirm: 'test-lot' });
  assert.equal(r.applied, true, JSON.stringify(r.errors));
  const raw1 = fs.readFileSync(path.join(fx.dir, 'data/products.json'), 'utf8');
  assert.ok(raw1.startsWith(raw0.slice(0, raw0.length - '\n]\n'.length)));
  const d = JSON.parse(raw1);
  assert.deepEqual(d.slice(0, 3), EXISTING);
  assert.deepEqual(d.slice(3).map((p) => [p.id, p.categoryId]), [['producto-1-zz-1', 'llaveros'], ['producto-2-zz-2', 'hogar']]);
  assert.equal((await runVerify({ repo: fx.dir, approved: ap })).applied, true);
  const again = await runApply({ repo: fx.dir, approved: ap, confirm: 'test-lot' });
  assert.equal(again.idempotent, true);
  assert.equal(fs.readFileSync(path.join(fx.dir, 'data/products.json'), 'utf8'), raw1);
  // solo cambió products.json y se añadieron las 2 imágenes
  assert.deepEqual(g(fx.dir, 'status', '--porcelain').split('\n').map((l) => l.trim()).sort(), ['?? public/images/products/cp-zz-1.webp', '?? public/images/products/cp-zz-2.webp', 'M data/products.json']);
});
test('rollback restaura byte a byte y elimina solo las imágenes del lote', async () => {
  const fx = await fixture([{ product: cand(1), image: IMG1000 }]);
  const ap = approve(fx, ['producto-1-zz-1']);
  const raw0 = fs.readFileSync(path.join(fx.dir, 'data/products.json'), 'utf8');
  assert.equal((await runApply({ repo: fx.dir, approved: ap, confirm: 'test-lot' })).applied, true);
  await assert.rejects(runRollback({ repo: fx.dir, approved: ap }), (e) => e.code === 'CONFIRMATION_REQUIRED');
  const r = await runRollback({ repo: fx.dir, approved: ap, confirm: 'test-lot' });
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(fx.dir, 'data/products.json'), 'utf8'), raw0);
  assert.equal(g(fx.dir, 'status', '--porcelain'), '');
  assert.ok(fs.existsSync(path.join(fx.dir, 'public/images/products/keep.txt')));
});
test('rollback bloqueado si hubo cambios posteriores (datos o imagen)', async () => {
  const fx = await fixture([{ product: cand(1), image: IMG1000 }]);
  const ap = approve(fx, ['producto-1-zz-1']);
  await runApply({ repo: fx.dir, approved: ap, confirm: 'test-lot' });
  const f = path.join(fx.dir, 'data/products.json');
  const d = JSON.parse(fs.readFileSync(f)); d[0].name = 'editado después'; fs.writeFileSync(f, json(d));
  await assert.rejects(runRollback({ repo: fx.dir, approved: ap, confirm: 'test-lot' }), (e) => e.code === 'ROLLBACK_BLOCKED');
  const fx2 = await fixture([{ product: cand(1), image: IMG1000 }]);
  const ap2 = approve(fx2, ['producto-1-zz-1']);
  await runApply({ repo: fx2.dir, approved: ap2, confirm: 'test-lot' });
  fs.writeFileSync(path.join(fx2.dir, 'public/images/products/cp-zz-1.webp'), IMG800);
  await assert.rejects(runRollback({ repo: fx2.dir, approved: ap2, confirm: 'test-lot' }), (e) => e.code === 'ROLLBACK_BLOCKED');
});
test('producto existente modificado en el destino bloquea (TARGET_DIVERGED)', async () => {
  const fx = await fixture([{ product: cand(1), image: IMG1000 }]);
  const f = path.join(fx.dir, 'data/products.json');
  const d = JSON.parse(fs.readFileSync(f)); d[1].name = 'cambiado'; fs.writeFileSync(f, json(d));
  assert.ok(codes(await runAudit({ repo: fx.dir, approved: approve(fx, ['producto-1-zz-1']) })).includes('TARGET_DIVERGED'));
});
test('fuente que no coincide con verificación + normalización se rechaza', async () => {
  const fx = await fixture([{ product: cand(1), image: IMG1000 }]);
  // reescribe el commit fuente con un texto distinto
  g(fx.dir, 'checkout', '-q', fx.sourceDataCommit);
  const f = path.join(fx.dir, 'data/products.json');
  const d = JSON.parse(fs.readFileSync(f)); d[3].story = 'texto alterado'; fs.writeFileSync(f, json(d));
  g(fx.dir, 'commit', '-q', '-am', 'fuente alterada'); const alt = g(fx.dir, 'rev-parse', 'HEAD');
  g(fx.dir, 'checkout', '-q', 'main');
  const ap = approve({ ...fx, sourceDataCommit: alt, normalized: d.slice(3) }, ['producto-1-zz-1']);
  assert.ok(codes(await runAudit({ repo: fx.dir, approved: ap })).includes('SOURCE_MISMATCH'));
});
test('imagen marcada REJECTED en la revisión visual (p. ej. sello comercial) bloquea', async () => {
  const f = approve(BASE, ['producto-1-zz-1'], {}, { 'producto-1-zz-1': { imageReview: { status: 'REJECTED', reason: 'sello "OFERTA" impreso' } } });
  assert.ok(codes(await runAudit({ repo: BASE.dir, approved: f })).includes('IMAGE_REJECTED'));
});
test('products.json reordenado en el destino bloquea (TARGET_DIVERGED)', async () => {
  const fx = await fixture([{ product: cand(1), image: IMG1000 }]);
  const f = path.join(fx.dir, 'data/products.json');
  fs.writeFileSync(f, json([...EXISTING].reverse()));
  assert.ok(codes(await runAudit({ repo: fx.dir, approved: approve(fx, ['producto-1-zz-1']) })).includes('TARGET_DIVERGED'));
});
test('APPROVED_FOR_LOCAL_APPLY permite apply local; estado desconocido se rechaza', async () => {
  const fx = await fixture([{ product: cand(1), image: IMG1000 }]);
  const r = await runApply({ repo: fx.dir, approved: approve(fx, ['producto-1-zz-1'], { status: 'APPROVED_FOR_LOCAL_APPLY' }), confirm: 'test-lot' });
  assert.equal(r.applied, true, JSON.stringify(r.errors));
  assert.equal(r.status, 'APPROVED_FOR_LOCAL_APPLY');
  await assert.rejects(runAudit({ repo: BASE.dir, approved: approve(BASE, ['producto-1-zz-1'], { status: 'SUPERSEDED_OR_ANY' }) }), (e) => e.code === 'APPROVED_INVALID');
});
test('ReleaseError conserva el código', () => { const e = new ReleaseError('X', 'y'); assert.equal(e.code, 'X'); });
