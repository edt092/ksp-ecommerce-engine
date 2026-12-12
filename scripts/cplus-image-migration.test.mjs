// Pruebas de scripts/cplus-image-migration.mjs. Ejecutar: pnpm run images:cplus:test
// Usan fixtures mínimas (scripts/fixtures/cplus) e imágenes sintéticas generadas en un directorio temporal.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import * as C from './cplus-image-migration.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cplus');
const NOW = '2026-12-11T12:00:00.000Z';
const toCRLF = (s) => s.replace(/\r?\n/g, '\r\n');
const TEMP_DIRS = [];
after(() => { for (const d of TEMP_DIRS) fs.rmSync(d, { recursive: true, force: true }); });

async function makeImage(file, { seed = 1, alpha = false, w = 96, h = 72 } = {}) {
  const ch = alpha ? 4 : 3, buf = Buffer.alloc(w * h * ch);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * ch;
    buf[i] = (x * 3 + seed * 17) % 256; buf[i + 1] = (y * 5 + seed * 29) % 256; buf[i + 2] = ((x ^ y) * 7 + seed) % 256;
    if (alpha) buf[i + 3] = x < w / 2 ? 255 : 0;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const img = sharp(buf, { raw: { width: w, height: h, channels: ch } });
  await (alpha ? img.png() : img.jpeg({ quality: 95 })).toFile(file);
}

/** Repo temporal: data/ (CRLF) + public/images/products + checkout del dueño con fuentes por SKU. */
async function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cplus-test-'));
  TEMP_DIRS.push(root);
  const owner = path.join(root, '_owner');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/products.json'), toCRLF(fs.readFileSync(path.join(FIX, 'products.fixture.json'), 'utf8')));
  fs.writeFileSync(path.join(root, 'data/image-localization.json'), toCRLF(fs.readFileSync(path.join(FIX, 'manifest.fixture.json'), 'utf8')));
  for (const s of ['alcancia-test-1', 'dup-a-test-4', 'dup-b-test-5', 'vaso-test-9']) await makeImage(path.join(root, 'public/images/products', `${s}.jpg`), { seed: 50 });
  await makeImage(path.join(owner, 'public/images/products/va-427.jpg'), { seed: 1 });
  await makeImage(path.join(owner, 'public/images/products/va-805.jpg'), { seed: 2 });
  await makeImage(path.join(owner, 'public/images/products/te-334.jpg'), { seed: 3 });
  await makeImage(path.join(owner, 'public/images/products/cp-223-1.jpg'), { seed: 4 });
  await makeImage(path.join(owner, 'public/images/products/alpha.png'), { seed: 5, alpha: true });
  fs.writeFileSync(path.join(owner, 'public/images/products/html.jpg'), '<!DOCTYPE html><html>no es imagen</html>');
  return { root, owner };
}
const PLAN_OK = [
  { slug: 'alcancia-test-1', ref: 'VA-427', source: 'owner-checkout:images/products/va-427.jpg' },
  { slug: 'bowl-test-2', ref: 'VA-805', source: 'owner-checkout:images/products/va-805.jpg' },
];
/** Añade una revisión de sellos CLEAN/ALLOW y la aprobación del propietario, ligadas al SHA de cada fuente existente, salvo que el ítem ya traiga badgeReview. */
const REVIEW = { classification: 'CLEAN', decision: 'ALLOW', reviewedBy: 'pruebas', reviewedAt: '2026-12-11', reason: 'imagen sintética sin sellos' };
const OWNER = (sha) => ({ ownerApprovedBy: 'propietario', ownerApprovedAt: '2026-12-11', ownerDecision: 'ALLOW', ownerScope: sha, ownerReason: 'aprobada en pruebas' });
function autoReview(repo, plan) {
  return plan.map((it) => {
    if (!it || 'badgeReview' in it || typeof it.source !== 'string' || !it.source.startsWith('owner-checkout:')) return it;
    const file = path.join(repo.owner, 'public', it.source.slice('owner-checkout:'.length));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return it;
    const sha = C.sha256(fs.readFileSync(file));
    return { ...it, badgeReview: { ...REVIEW, ref: it.ref, sourceSha256: sha, ...OWNER(sha) } };
  });
}
const ctxFor = (repo, plan, extra = {}) => C.loadContext({ root: repo.root, ownerCheckout: repo.owner, plan: autoReview(repo, plan), ...extra });
const srcSha = (repo, f) => C.sha256(fs.readFileSync(path.join(repo.owner, 'public/images/products', f)));
const statusOf = (a, slug) => a.items.find((r) => r.slug === slug).status;
const tree = (root) => {
  const out = {};
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else out[path.relative(root, p)] = C.sha256(fs.readFileSync(p)); } };
  walk(root); return out;
};
const treeNoTx = (root) => Object.fromEntries(Object.entries(tree(root)).filter(([k]) => !k.startsWith('.cplus-tx')));

test('normalización de referencias', () => {
  assert.equal(C.normalizeRef('VA-427'), 'va-427');
  assert.equal(C.normalizeRef(' MU-204M '), 'mu-204m');
  assert.equal(C.normalizeRef('VA-14-ERG'), 'va-14-erg');
  assert.equal(C.normalizeRef('VA-136.'), 'va-136');
  assert.equal(C.normalizeRef('té_46 3'), 'te-46-3');
  assert.equal(C.canonicalPathFor('va-427'), '/images/products/provider/va-427.jpg');
});

test('referencia vacía', async () => {
  for (const r of ['', '   ', '...', null]) assert.throws(() => C.normalizeRef(r), { code: 'EMPTY_REF' });
  const repo = await makeRepo();
  const a = await C.assess(ctxFor(repo, [{ slug: 'alcancia-test-1', ref: ' ', source: 'owner-checkout:images/products/va-427.jpg' }]));
  assert.equal(statusOf(a, 'alcancia-test-1'), 'EMPTY_REF');
});

test('colisión tras normalización (VA-136. frente a VA_136)', async () => {
  const repo = await makeRepo();
  const a = await C.assess(ctxFor(repo, [{ slug: 'alcancia-test-1', ref: 'VA-136.', source: 'owner-checkout:images/products/va-427.jpg' }]));
  const r = a.items[0];
  assert.equal(r.status, 'NORMALIZATION_COLLISION');
  assert.deepEqual(r.involvedSlugs, ['alcancia-test-1', 'vaso-test-9']);
});

test('referencia duplicada global: no procesa ninguna ficha y lista todas', async () => {
  const repo = await makeRepo();
  // el plan solo trae una ficha; la otra comparte la REF en el catálogo completo
  const a = await C.assess(ctxFor(repo, [{ slug: 'dup-a-test-4', ref: 'TE-334', source: 'owner-checkout:images/products/te-334.jpg' }]));
  assert.equal(a.items[0].status, 'DUPLICATE_REF');
  assert.deepEqual(a.items[0].involvedSlugs, ['dup-a-test-4', 'dup-b-test-5']);
  // también detecta la colisión cuando la REF viene de un catálogo externo (--catalog-refs)
  const b = await C.assess(ctxFor(repo, [PLAN_OK[0]], { catalogRefs: [{ slug: 'bowl-test-2', referencia_proveedor: 'VA-427' }] }));
  assert.equal(b.items[0].status, 'DUPLICATE_REF');
  assert.deepEqual(b.items[0].involvedSlugs, ['alcancia-test-1', 'bowl-test-2']);
});

test('slug inexistente, producto sin images[0] y productId duplicado', async () => {
  const repo = await makeRepo();
  const a = await C.assess(ctxFor(repo, [
    { slug: 'no-existe-99', ref: 'VA-1', source: 'owner-checkout:images/products/va-427.jpg' },
    { slug: 'sin-imagen-test-3', ref: 'VA-3', source: 'owner-checkout:images/products/va-427.jpg' },
  ]));
  assert.equal(statusOf(a, 'no-existe-99'), 'UNKNOWN_SLUG');
  assert.equal(statusOf(a, 'sin-imagen-test-3'), 'NO_IMAGE');
  const P = JSON.parse(fs.readFileSync(path.join(repo.root, 'data/products.json'), 'utf8'));
  P[1].id = P[0].id;
  fs.writeFileSync(path.join(repo.root, 'data/products.json'), toCRLF(JSON.stringify(P, null, 2) + '\n'));
  const b = await C.assess(ctxFor(repo, [PLAN_OK[0]]));
  assert.equal(b.items[0].status, 'DUPLICATE_PRODUCT_ID');
});

test('fuente inexistente, HTML disfrazado y fuente con transparencia', async () => {
  const repo = await makeRepo();
  const a = await C.assess(ctxFor(repo, [
    { slug: 'alcancia-test-1', ref: 'VA-427', source: 'owner-checkout:images/products/no-existe.jpg' },
    { slug: 'bowl-test-2', ref: 'VA-805', source: 'owner-checkout:images/products/html.jpg' },
    { slug: 'vaso-test-9', ref: 'VA_136', source: 'owner-checkout:images/products/alpha.png' },
  ]));
  assert.equal(statusOf(a, 'alcancia-test-1'), 'SOURCE_MISSING');
  assert.equal(statusOf(a, 'bowl-test-2'), 'SOURCE_INVALID');
  assert.equal(statusOf(a, 'vaso-test-9'), 'SOURCE_HAS_ALPHA');
});

test('rechazo de path traversal y de fuentes de red', async () => {
  const repo = await makeRepo();
  const a = await C.assess(ctxFor(repo, [
    { slug: 'alcancia-test-1', ref: 'VA-427', source: 'owner-checkout:../../secreto.jpg' },
    { slug: 'bowl-test-2', ref: 'VA-805', source: 'provider-url:https://ejemplo.test/a.jpg' },
    { slug: 'vaso-test-9', ref: 'VA_136', source: 'owner-checkout:C:/Users/x/a.jpg' },
  ]));
  assert.equal(statusOf(a, 'alcancia-test-1'), 'SOURCE_LOCATOR_INVALID');
  assert.equal(statusOf(a, 'bowl-test-2'), 'NETWORK_SOURCE_NOT_SUPPORTED');
  assert.equal(statusOf(a, 'vaso-test-9'), 'SOURCE_LOCATOR_INVALID');
  for (const p of ['/images/products/provider/../x.jpg', '/images/products/x.jpg', '/images/products/provider/A.jpg', '/images/products/provider/x.png'])
    assert.throws(() => C.assertCanonicalPath(p), { code: 'PATH_TRAVERSAL' });
});

test('rechazo de rutas absolutas y URLs firmadas en el manifest', async () => {
  assert.throws(() => C.assertPortable({ slug: 's', sourceLocator: 'C:\\Users\\Dagon\\x.jpg' }), { code: 'ABSOLUTE_PATH_IN_MANIFEST' });
  assert.throws(() => C.assertPortable({ slug: 's', sourceLocator: '/home/ci/x.jpg' }), { code: 'ABSOLUTE_PATH_IN_MANIFEST' });
  assert.throws(() => C.assertPortable({ slug: 's', sourceLocator: 'provider-url:https://x.test/a.jpg?alt=media&token=abc' }), { code: 'SIGNED_URL_IN_MANIFEST' });
  assert.doesNotThrow(() => C.assertPortable({ slug: 's', sourceLocator: 'owner-checkout:images/products/va-427.jpg' }));
  // verify detecta una entrada manipulada a mano
  const repo = await makeRepo();
  const ctx = ctxFor(repo, [PLAN_OK[0]]);
  await C.applyTransaction(ctx, await C.assess(ctx), { now: NOW });
  const mf = path.join(repo.root, 'data/image-localization.json');
  const M = JSON.parse(fs.readFileSync(mf, 'utf8'));
  M.cplus.entries['alcancia-test-1'].sourceLocator = 'C:\\Users\\Dagon\\Downloads\\va-427.jpg';
  fs.writeFileSync(mf, toCRLF(JSON.stringify(M, null, 2) + '\n'));
  assert.ok(C.verify(repo.root).problems.some((p) => p.startsWith('ABSOLUTE_PATH_IN_MANIFEST')));
});

test('exclusiones 6560 (CP-223-1), 9979 (TE-463-1) y TE-334 con la política real', async () => {
  const repo = await makeRepo();
  const a = await C.assess(ctxFor(repo, [
    { slug: 'set-de-bandas-elasticas-oferta-6560', ref: 'CP-223-1', source: 'owner-checkout:images/products/cp-223-1.jpg' },
    { slug: 'cargador-inalambrico-bamboo-square-oferta-9979', ref: 'TE-463-1', source: 'owner-checkout:images/products/va-427.jpg' },
    { slug: 'organizador-de-escritorio-bamboo-con-cargador-oferta-9268', ref: 'TE-334', source: 'owner-checkout:images/products/te-334.jpg' },
  ]));
  assert.equal(a.items[0].status, 'EXCLUDED'); assert.equal(a.items[0].reason, 'DO_NOT_REPLACE_WITH_CP-223-1');
  assert.equal(a.items[1].status, 'EXCLUDED'); assert.equal(a.items[1].reason, 'DO_NOT_ASSIGN_TE-463-1');
  assert.equal(a.items[2].status, 'EXCLUDED');
  // con otra referencia siguen bloqueadas por la política de fichas
  const b = await C.assess(ctxFor(repo, [{ slug: 'set-de-bandas-elasticas-oferta-6560', ref: 'XX-1', source: 'owner-checkout:images/products/va-427.jpg' }]));
  assert.equal(b.items[0].status, 'BLOCKED'); assert.equal(b.items[0].reason, 'DIFFERENT_PRODUCT');
  const pol = JSON.parse(fs.readFileSync(C.DEFAULT_POLICY, 'utf8')).blockedSlugs;
  for (const s of ['tapa-plastica-para-mug-orbit-incluye-mu-62p-5891', 'pvc-memoria-usb-soccer-ver-of-228-ch-oferta-9929', 'organizador-escritorio-bamboo-cargador-inalambrico', 'termo-zeus-500-ml-4432'])
    assert.ok(pol[s], `${s} debe estar bloqueado`);
});

test('dry-run no escribe en el árbol real', async () => {
  const repo = await makeRepo();
  const before = tree(repo.root);
  const r = await C.dryRun(ctxFor(repo, PLAN_OK), { now: NOW });
  assert.equal(r.result.ready, 2);
  assert.equal(r.diff.length, 2);
  assert.deepEqual(r.verify.problems, []);
  assert.equal(r.realTreeUnchanged, true);
  assert.deepEqual(tree(repo.root), before);
});

test('apply: escribe, supersede la entrada por slug y verify queda limpio', async () => {
  const repo = await makeRepo();
  const ctx = ctxFor(repo, PLAN_OK);
  const res = await C.applyTransaction(ctx, await C.assess(ctx), { now: NOW });
  assert.equal(res.ready, 2);
  const P = JSON.parse(fs.readFileSync(path.join(repo.root, 'data/products.json'), 'utf8'));
  assert.equal(P.find((p) => p.slug === 'alcancia-test-1').images[0], '/images/products/provider/va-427.jpg');
  const M = JSON.parse(fs.readFileSync(path.join(repo.root, 'data/image-localization.json'), 'utf8'));
  assert.equal(M.items['alcancia-test-1'], undefined);
  assert.equal(M.superseded['alcancia-test-1'].supersededBy, '/images/products/provider/va-427.jpg');
  const e = M.cplus.entries['alcancia-test-1'];
  for (const k of ['schemaVersion', 'toolVersion', 'slug', 'productId', 'providerRefOriginal', 'providerRefNormalized', 'canonicalImage', 'previousImage', 'sourceKind', 'sourceLocator', 'sourceSha256', 'optimizedSha256', 'sourceBytes', 'optimizedBytes', 'sourceDimensions', 'optimizedDimensions', 'format', 'quality', 'progressive', 'subsampling', 'maxSide', 'ssim', 'psnr', 'migratedAt', 'lastVerifiedAt', 'status'])
    assert.ok(k in e, `falta ${k}`);
  assert.equal(e.previousImage, '/images/products/alcancia-test-1.jpg');
  assert.equal(e.sourceLocator, 'owner-checkout:images/products/va-427.jpg');
  assert.deepEqual(C.verify(repo.root).problems, []);
  // JPEG real, progresivo, sin EXIF/ICC
  const meta = await sharp(fs.readFileSync(path.join(repo.root, 'public/images/products/provider/va-427.jpg'))).metadata();
  assert.equal(meta.format, 'jpeg'); assert.equal(meta.isProgressive, true); assert.equal(meta.exif, undefined); assert.equal(meta.icc, undefined);
  assert.equal(meta.chromaSubsampling, '4:2:0');
});

test('segunda ejecución idempotente: 0 cambios', async () => {
  const repo = await makeRepo();
  let ctx = ctxFor(repo, PLAN_OK);
  await C.applyTransaction(ctx, await C.assess(ctx), { now: NOW });
  const after1 = treeNoTx(repo.root);
  ctx = ctxFor(repo, PLAN_OK);
  const a = await C.assess(ctx);
  assert.deepEqual(a.items.map((r) => r.status), ['UNCHANGED', 'UNCHANGED']);
  const res = await C.applyTransaction(ctx, a, { now: '2027-01-01T00:00:00.000Z' });
  assert.equal(res.ready, 0); assert.equal(res.journalFile, null);
  assert.deepEqual(treeNoTx(repo.root), after1);
});

test('hash de fuente cambiado: SOURCE_CHANGED hasta aceptarlo', async () => {
  const repo = await makeRepo();
  let ctx = ctxFor(repo, [PLAN_OK[0]]);
  await C.applyTransaction(ctx, await C.assess(ctx), { now: NOW });
  await makeImage(path.join(repo.owner, 'public/images/products/va-427.jpg'), { seed: 9 });
  ctx = ctxFor(repo, [PLAN_OK[0]]);
  assert.equal((await C.assess(ctx)).items[0].status, 'SOURCE_CHANGED');
  const oldImg = fs.readFileSync(path.join(repo.root, 'public/images/products/provider/va-427.jpg'));
  // con --accept-changed se sustituye la imagen que esta ficha publicó, con copia en el journal
  ctx = ctxFor(repo, [PLAN_OK[0]], { acceptChanged: true });
  const a = await C.assess(ctx);
  assert.equal(a.items[0].status, 'READY_UPDATE');
  const res = await C.applyTransaction(ctx, a, { now: NOW });
  assert.deepEqual(C.verify(repo.root).problems, []);
  const j = JSON.parse(fs.readFileSync(res.journalFile, 'utf8'));
  assert.equal(j.replacedFiles.filter((x) => x.backup).length, 1);
  C.rollback(repo.root, res.journalFile);
  assert.equal(C.sha256(fs.readFileSync(path.join(repo.root, 'public/images/products/provider/va-427.jpg'))), C.sha256(oldImg));
  // otra ficha no puede sobrescribir una imagen canónica ajena aunque acepte cambios
  assert.deepEqual(C.verify(repo.root).problems, []);
});

test('archivo canónico ya existente con hash diferente', async () => {
  const repo = await makeRepo();
  await makeImage(path.join(repo.root, 'public/images/products/provider/va-427.jpg'), { seed: 77 });
  const a = await C.assess(ctxFor(repo, [PLAN_OK[0]]));
  assert.equal(a.items[0].status, 'CANONICAL_HASH_MISMATCH');
});

test('rollback exacto desde el journal (sin borrar imágenes salvo orden explícita)', async () => {
  const repo = await makeRepo();
  const before = treeNoTx(repo.root);
  const ctx = ctxFor(repo, PLAN_OK);
  const res = await C.applyTransaction(ctx, await C.assess(ctx), { now: NOW });
  const r = C.rollback(repo.root, res.journalFile);
  assert.equal(r.rollbackStatus, 'RESTORED_EXACT');
  const after = treeNoTx(repo.root);
  for (const k of Object.keys(before)) assert.equal(after[k], before[k], k);
  assert.ok(after[path.join('public', 'images', 'products', 'provider', 'va-427.jpg')], 'la imagen creada se conserva');
  const j = JSON.parse(fs.readFileSync(res.journalFile, 'utf8'));
  assert.equal(j.status, 'ROLLED_BACK');
  for (const k of ['date', 'toolVersion', 'items', 'createdFiles', 'replacedFiles', 'status', 'rollbackStatus']) assert.ok(k in j, k);
  for (const k of ['slug', 'ref', 'previousImage', 'canonicalImage', 'sourceSha256', 'optimizedSha256', 'status']) assert.ok(k in j.items[0], k);
  assert.throws(() => C.rollback(repo.root, res.journalFile), { code: 'ROLLBACK_NOT_APPLICABLE' });
});

test('rollback dirigido cuando hubo cambios posteriores, y --delete-created', async () => {
  const repo = await makeRepo();
  const ctx = ctxFor(repo, PLAN_OK);
  const res = await C.applyTransaction(ctx, await C.assess(ctx), { now: NOW });
  const pf = path.join(repo.root, 'data/products.json');
  const P = JSON.parse(fs.readFileSync(pf, 'utf8')); P[2].name = 'Editado después'; fs.writeFileSync(pf, toCRLF(JSON.stringify(P, null, 2) + '\n'));
  const r = C.rollback(repo.root, res.journalFile, { deleteCreated: true });
  assert.equal(r.rollbackStatus, 'RESTORED_TARGETED');
  const P2 = JSON.parse(fs.readFileSync(pf, 'utf8'));
  assert.equal(P2[0].images[0], '/images/products/alcancia-test-1.jpg');
  assert.equal(P2[2].name, 'Editado después');
  const M = JSON.parse(fs.readFileSync(path.join(repo.root, 'data/image-localization.json'), 'utf8'));
  assert.equal(M.cplus, undefined); assert.ok(M.items['alcancia-test-1']); assert.equal(M.superseded, undefined);
  assert.equal(fs.existsSync(path.join(repo.root, 'public/images/products/provider/va-427.jpg')), false);
});

test('fallo simulado antes de escribir: árbol intacto', async () => {
  const repo = await makeRepo();
  const before = treeNoTx(repo.root);
  const ctx = ctxFor(repo, PLAN_OK, { failAt: 'before-commit' });
  await assert.rejects(C.applyTransaction(ctx, await C.assess(ctx), { now: NOW }), (e) => e.code === 'INJECTED_FAILURE' && e.phase === 'prepare');
  assert.deepEqual(treeNoTx(repo.root), before);
  const j = JSON.parse(fs.readFileSync(fs.readdirSync(path.join(repo.root, '.cplus-tx')).map((d) => path.join(repo.root, '.cplus-tx', d, 'journal.json'))[0], 'utf8'));
  assert.equal(j.status, 'ABORTED_BEFORE_COMMIT');
});

for (const point of ['after-first-image', 'after-images', 'after-manifest', 'after-products']) {
  test(`fallo simulado durante la transacción (${point}): rollback automático exacto`, async () => {
    const repo = await makeRepo();
    const before = treeNoTx(repo.root);
    const ctx = ctxFor(repo, PLAN_OK, { failAt: point });
    let err;
    await assert.rejects(C.applyTransaction(ctx, await C.assess(ctx), { now: NOW }), (e) => { err = e; return e.code === 'INJECTED_FAILURE' && e.phase === 'commit'; });
    const after = treeNoTx(repo.root);
    assert.deepEqual(after, before);
    const j = JSON.parse(fs.readFileSync(err.journalFile, 'utf8'));
    assert.equal(j.status, 'FAILED_ROLLED_BACK'); assert.equal(j.rollbackStatus, 'RESTORED_EXACT');
    assert.ok(err.restored.includes('data/products.json'));
  });
}

test('conservación de CRLF y formato JSON; rechazo de formato no preservable', async () => {
  const repo = await makeRepo();
  const ctx = ctxFor(repo, PLAN_OK);
  await C.applyTransaction(ctx, await C.assess(ctx), { now: NOW });
  for (const f of ['data/products.json', 'data/image-localization.json']) {
    const raw = fs.readFileSync(path.join(repo.root, f), 'utf8');
    assert.ok(raw.includes('\r\n')); assert.ok(!/[^\r]\n/.test(raw), `${f} con LF sueltos`);
    assert.equal(C.serializeJson(JSON.parse(raw), { eol: '\r\n', finalNewline: true }), raw);
  }
  // LF también se conserva
  const lf = path.join(repo.root, 'lf.json'); fs.writeFileSync(lf, '[\n  1\n]\n');
  assert.equal(C.readJsonPreserving(lf).fmt.eol, '\n');
  const bad = path.join(repo.root, 'bad.json'); fs.writeFileSync(bad, '[\n    1\n]\n');
  assert.throws(() => C.readJsonPreserving(bad), { code: 'FORMAT_NOT_PRESERVABLE' });
});

test('límite de 20 productos por ejecución', async () => {
  const repo = await makeRepo();
  const before = treeNoTx(repo.root);
  const plan = Array.from({ length: 21 }, (_, i) => ({ slug: `x-${i}`, ref: `VA-${i}`, source: 'owner-checkout:images/products/va-427.jpg' }));
  const ctx = ctxFor(repo, plan);
  await assert.rejects(C.applyTransaction(ctx, await C.assess(ctx), { now: NOW }), { code: 'LIMIT_EXCEEDED' });
  assert.deepEqual(treeNoTx(repo.root), before);
});

test('apply sin --apply no escribe (CLI)', async () => {
  const repo = await makeRepo();
  const planFile = path.join(repo.root, 'plan.json'); fs.writeFileSync(planFile, JSON.stringify(autoReview(repo, PLAN_OK)));
  const before = tree(repo.root);
  const code = await C.main(['apply', '--root', repo.root, '--plan', planFile, '--owner-checkout', repo.owner]);
  assert.equal(code, 2);
  assert.deepEqual(tree(repo.root), before);
});

test('sourceSha256 y optimizedSha256 reproducibles entre ejecuciones y repos', async () => {
  const r1 = await makeRepo(), r2 = await makeRepo();
  const a1 = await C.assess(ctxFor(r1, PLAN_OK)), a2 = await C.assess(ctxFor(r2, PLAN_OK));
  for (let i = 0; i < 2; i++) {
    assert.equal(a1.items[i].sourceSha256, a2.items[i].sourceSha256);
    assert.equal(a1.items[i].optimizedSha256, a2.items[i].optimizedSha256);
  }
  const src = fs.readFileSync(path.join(r1.owner, 'public/images/products/va-427.jpg'));
  const [o1, o2] = [await C.optimize(src), await C.optimize(src)];
  assert.equal(C.sha256(o1.buf), C.sha256(o2.buf));
  const q = await C.quality(src, o1.buf);
  assert.ok(q.ssim > 0.8 && q.ssim <= 1 && q.psnr > 20, JSON.stringify(q));
});

// ------------------------------------------------------------------ política de sellos (tarea 33)
const review = (repo, file, ref, over = {}) => ({ classification: 'CLEAN', decision: 'ALLOW', reviewedBy: 'revisor', reviewedAt: '2026-12-11', reason: 'revisión visual', ref, sourceSha256: srcSha(repo, file), ...OWNER(srcSha(repo, file)), ...over });
const one = async (repo, badgeReview, extra = {}) => (await C.assess(ctxFor(repo, [{ ...PLAN_OK[0], badgeReview }], extra))).items[0];

test('sellos: sin badgeClassification la ficha queda bloqueada (no hay ALLOW por defecto)', async () => {
  const repo = await makeRepo();
  assert.equal((await one(repo, null)).status, 'BADGE_REVIEW_MISSING');
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: '' }))).status, 'BADGE_REVIEW_MISSING');
  const sinDecision = review(repo, 'va-427.jpg', 'VA-427'); delete sinDecision.decision;
  assert.equal((await one(repo, sinDecision)).status, 'BADGE_REVIEW_INCOMPLETE');
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: 'SIN_SELLO' }))).status, 'BADGE_REVIEW_INVALID');
});

for (const cls of ['ORIGIN_BADGE', 'PRICE_BADGE', 'STOCK_BADGE', 'COMMERCIAL_BADGE']) {
  test(`sellos: ${cls} con BLOCK queda bloqueado y con ALLOW no se acepta sin evidencia`, async () => {
    const repo = await makeRepo();
    const b = await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: cls, decision: 'BLOCK', reason: 'sello visible' }));
    assert.equal(b.status, 'BADGE_BLOCKED');
    const a = await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: cls, decision: 'ALLOW' }));
    assert.equal(a.status, cls === 'ORIGIN_BADGE' ? 'BADGE_EVIDENCE_REQUIRED' : 'BADGE_ALLOW_NOT_PERMITTED');
    if (cls !== 'ORIGIN_BADGE') {   // precio, stock y promoción no se publican ni con evidencia
      const e = await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: cls, decision: 'ALLOW', evidence: 'cualquier texto' }));
      assert.equal(e.status, 'BADGE_ALLOW_NOT_PERMITTED');
    }
  });
}

test('sellos: UNKNOWN_BADGE exige MANUAL_REVIEW y queda en revisión', async () => {
  const repo = await makeRepo();
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: 'UNKNOWN_BADGE', decision: 'MANUAL_REVIEW' }))).status, 'BADGE_MANUAL_REVIEW');
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: 'UNKNOWN_BADGE', decision: 'ALLOW' }))).status, 'BADGE_REVIEW_INVALID');
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: 'UNKNOWN_BADGE', decision: 'BLOCK' }))).status, 'BADGE_REVIEW_INVALID');
});

test('sellos: TECHNICAL_BADGE solo se permite con evidencia', async () => {
  const repo = await makeRepo();
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: 'TECHNICAL_BADGE' }))).status, 'BADGE_EVIDENCE_REQUIRED');
  const ok = await one(repo, review(repo, 'va-427.jpg', 'VA-427', { classification: 'TECHNICAL_BADGE', evidence: 'ficha VA-427: «Conexión tipo C»' }));
  assert.equal(ok.status, 'READY');
});

test('sellos: CLEAN con ALLOW queda listo; REPLACE_WITH_CLEAN_SOURCE bloquea', async () => {
  const repo = await makeRepo();
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427'))).status, 'READY');
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { decision: 'REPLACE_WITH_CLEAN_SOURCE' }))).status, 'BADGE_REPLACE_WITH_CLEAN_SOURCE');
});

test('sellos: ALLOW sin reviewedBy o sin reviewedAt se rechaza', async () => {
  const repo = await makeRepo();
  for (const k of ['reviewedBy', 'reviewedAt', 'reason']) {
    const r = review(repo, 'va-427.jpg', 'VA-427'); delete r[k];
    assert.equal((await one(repo, r)).status, 'BADGE_REVIEW_INCOMPLETE', k);
  }
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { reviewedAt: 'ayer' }))).status, 'BADGE_REVIEW_INCOMPLETE');
});

test('sellos: la revisión queda ligada a los bytes y a la referencia; policy y plan no pueden contradecirse', async () => {
  const repo = await makeRepo();
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { sourceSha256: 'a'.repeat(64) }))).status, 'BADGE_REVIEW_MISMATCH');
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-805'))).status, 'BADGE_REVIEW_MISMATCH');
  const pol = C.loadPolicy(); pol.badgeReviews = { [srcSha(repo, 'va-427.jpg')]: review(repo, 'va-427.jpg', 'VA-427', { classification: 'ORIGIN_BADGE', decision: 'BLOCK' }) };
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427'), { policy: pol })).status, 'BADGE_REVIEW_CONFLICT');
  // sin revisión en el plan, se usa la de policy.json
  assert.equal((await C.assess(C.loadContext({ root: repo.root, ownerCheckout: repo.owner, plan: [PLAN_OK[0]], policy: pol }))).items[0].status, 'BADGE_BLOCKED');
});

test('sellos: fuente limpia sustituye una imagen actual con sello y lo deja registrado', async () => {
  const repo = await makeRepo();
  const ctx = ctxFor(repo, [{ ...PLAN_OK[0], badgeReview: review(repo, 'va-427.jpg', 'VA-427', { currentClassification: 'PRICE_BADGE', reason: 'fuente sin sellos; la actual tiene «Precio bomba»' }) }]);
  const a = await C.assess(ctx);
  assert.equal(a.items[0].status, 'READY');
  await C.applyTransaction(ctx, a, { now: NOW });
  const e = JSON.parse(fs.readFileSync(path.join(repo.root, 'data/image-localization.json'), 'utf8')).cplus.entries['alcancia-test-1'];
  assert.equal(e.badgeClassification, 'CLEAN'); assert.equal(e.badgeDecision, 'ALLOW'); assert.equal(e.badgeReviewedBy, 'revisor');
  assert.equal(e.previousImageBadgeClassification, 'PRICE_BADGE');
  assert.equal(e.previousImage, '/images/products/alcancia-test-1.jpg');
  assert.deepEqual(C.verify(repo.root).problems, []);
  // verify detecta una entrada 1.1.0 manipulada para quitar la revisión
  const mf = path.join(repo.root, 'data/image-localization.json'); const M = JSON.parse(fs.readFileSync(mf, 'utf8'));
  M.cplus.entries['alcancia-test-1'].badgeDecision = 'BLOCK'; fs.writeFileSync(mf, toCRLF(JSON.stringify(M, null, 2) + '\n'));
  assert.ok(C.verify(repo.root).problems.some((p) => p.includes('BADGE_BLOCKED')));
});

test('dry-run con todos los productos bloqueados produce 0 cambios', async () => {
  const repo = await makeRepo();
  const before = tree(repo.root);
  const plan = [
    { ...PLAN_OK[0], badgeReview: review(repo, 'va-427.jpg', 'VA-427', { classification: 'ORIGIN_BADGE', decision: 'BLOCK' }) },
    { ...PLAN_OK[1], badgeReview: null },
  ];
  const r = await C.dryRun(ctxFor(repo, plan), { now: NOW });
  assert.deepEqual(r.assessed.map((x) => x.status), ['BADGE_BLOCKED', 'BADGE_REVIEW_MISSING']);
  assert.equal(r.result.ready, 0); assert.equal(r.diff.length, 0); assert.equal(r.realTreeUnchanged, true);
  assert.deepEqual(tree(repo.root), before);
});

// ------------------------------------------------- aprobación del propietario (tarea 34)
const noOwner = (r) => { const o = { ...r }; for (const k of ['ownerApprovedBy', 'ownerApprovedAt', 'ownerDecision', 'ownerScope', 'ownerReason']) delete o[k]; return o; };

test('propietario: ALLOW visual sin ownerApprovedBy queda bloqueado en apply real (CLI) y no escribe', async () => {
  const repo = await makeRepo();
  assert.equal((await one(repo, noOwner(review(repo, 'va-427.jpg', 'VA-427')))).status, 'OWNER_APPROVAL_MISSING');
  assert.equal((await one(repo, noOwner(review(repo, 'va-427.jpg', 'VA-427')), { mode: 'apply' })).status, 'OWNER_APPROVAL_MISSING');
  const planFile = path.join(repo.root, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify([{ ...PLAN_OK[0], badgeReview: noOwner(review(repo, 'va-427.jpg', 'VA-427')) }]));
  const before = treeNoTx(repo.root); const report = path.join(os.tmpdir(), `cplus-owner-${process.pid}.json`); TEMP_DIRS.push(report);
  const code = await C.main(['apply', '--apply', '--root', repo.root, '--plan', planFile, '--owner-checkout', repo.owner, '--report', report]);
  assert.equal(code, 0);
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).items[0].status, 'OWNER_APPROVAL_MISSING');
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).journal, null);
  assert.deepEqual(treeNoTx(repo.root), before);
});

test('propietario: aprobación incompleta o distinta de ALLOW se rechaza en todos los modos', async () => {
  const repo = await makeRepo();
  for (const mode of ['audit', 'dry-run', 'apply']) {
    assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { ownerDecision: 'BLOCK' }), { mode })).status, 'OWNER_APPROVAL_NOT_ALLOW', mode);
    assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { ownerApprovedAt: 'hoy' }), { mode })).status, 'OWNER_APPROVAL_INCOMPLETE', mode);
    assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { ownerApprovedBy: '' }), { mode })).status, 'OWNER_APPROVAL_INCOMPLETE', mode);
    assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { ownerReason: ' ' }), { mode })).status, 'OWNER_APPROVAL_INCOMPLETE', mode);
  }
});

test('propietario: una aprobación ligada a otro hash queda bloqueada', async () => {
  const repo = await makeRepo();
  for (const mode of ['audit', 'dry-run', 'apply']) {
    assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { ownerScope: 'b'.repeat(64) }), { mode })).status, 'OWNER_APPROVAL_MISMATCH', mode);
    assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { ownerScope: srcSha(repo, 'va-805.jpg') }), { mode })).status, 'OWNER_APPROVAL_MISMATCH', mode);
  }
  assert.equal(C.checkOwnerApproval({ ...OWNER('c'.repeat(64)), sourceSha256: 'c'.repeat(64) }, { sourceSha256: 'd'.repeat(64) }).status, 'OWNER_APPROVAL_MISMATCH');
});

test('propietario: un cambio de fuente exige nueva revisión visual y nueva aprobación', async () => {
  const repo = await makeRepo();
  const oldSha = srcSha(repo, 'va-427.jpg');
  const oldReview = review(repo, 'va-427.jpg', 'VA-427');
  let ctx = ctxFor(repo, [{ ...PLAN_OK[0], badgeReview: oldReview }]);
  await C.applyTransaction(ctx, await C.assess(ctx), { now: NOW });
  await makeImage(path.join(repo.owner, 'public/images/products/va-427.jpg'), { seed: 9 });
  const newSha = srcSha(repo, 'va-427.jpg'); assert.notEqual(newSha, oldSha);
  // la revisión y la aprobación antiguas no sirven para los bytes nuevos, ni con --accept-changed
  assert.equal((await one(repo, oldReview, { acceptChanged: true })).status, 'BADGE_REVIEW_MISMATCH');
  // nueva revisión visual, pero aprobación del propietario del hash anterior
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427', { ownerScope: oldSha }), { acceptChanged: true })).status, 'OWNER_APPROVAL_MISMATCH');
  // nueva revisión sin aprobación
  assert.equal((await one(repo, noOwner(review(repo, 'va-427.jpg', 'VA-427')), { acceptChanged: true })).status, 'OWNER_APPROVAL_MISSING');
  // con revisión y aprobación nuevas, sigue exigiendo --accept-changed
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427'))).status, 'SOURCE_CHANGED');
  assert.equal((await one(repo, review(repo, 'va-427.jpg', 'VA-427'), { acceptChanged: true })).status, 'READY_UPDATE');
});

test('propietario: dry-run y audit muestran READY_PENDING_OWNER_APPROVAL y no aplican nada', async () => {
  const repo = await makeRepo();
  const before = tree(repo.root);
  const plan = [{ ...PLAN_OK[0], badgeReview: noOwner(review(repo, 'va-427.jpg', 'VA-427')) }, PLAN_OK[1]];
  const r = await C.dryRun(ctxFor(repo, plan, { mode: 'dry-run' }), { now: NOW });
  assert.deepEqual(r.assessed.map((x) => x.status), ['READY_PENDING_OWNER_APPROVAL', 'READY']);
  assert.equal(r.result.ready, 1); assert.deepEqual(r.diff.map((d) => d.slug), ['bowl-test-2']);
  assert.equal(r.realTreeUnchanged, true); assert.deepEqual(tree(repo.root), before);
  const a = await C.assess(ctxFor(repo, plan, { mode: 'audit' }));
  assert.equal(a.items[0].status, 'READY_PENDING_OWNER_APPROVAL');
  assert.ok(a.items[0].optimizedSha256, 'la fila pendiente se evalúa completa');
  // y applyTransaction no la toma aunque se le pase ese resultado
  const res = await C.applyTransaction(ctxFor(repo, plan, { mode: 'audit' }), { ...a, items: [a.items[0]] }, { now: NOW });
  assert.equal(res.ready, 0); assert.deepEqual(tree(repo.root), before);
});

test('propietario: audit y manifest distinguen revisión visual de aprobación del propietario; verify lo exige', async () => {
  const repo = await makeRepo();
  const rv = review(repo, 'va-427.jpg', 'VA-427', { reviewedBy: 'claude (revisión visual)', visualReviewedBy: 'Claude, tarea 33', ownerApprovedBy: 'Dagon' });
  const a = await C.assess(ctxFor(repo, [{ ...PLAN_OK[0], badgeReview: rv }], { mode: 'audit' }));
  const it = a.items[0];
  assert.equal(it.status, 'READY');
  assert.equal(it.visualReviewedBy, 'Claude, tarea 33'); assert.equal(it.ownerApproval.status, 'APPROVED');
  assert.equal(it.ownerApproval.by, 'Dagon'); assert.equal(it.ownerApproval.scope, it.sourceSha256);
  const ctx = ctxFor(repo, [{ ...PLAN_OK[0], badgeReview: rv }]);
  await C.applyTransaction(ctx, await C.assess(ctx), { now: NOW });
  const mf = path.join(repo.root, 'data/image-localization.json');
  const e = JSON.parse(fs.readFileSync(mf, 'utf8')).cplus.entries['alcancia-test-1'];
  assert.equal(e.toolVersion, '1.2.0');
  assert.equal(e.badgeReviewedBy, 'claude (revisión visual)'); assert.equal(e.badgeVisualReviewedBy, 'Claude, tarea 33');
  assert.equal(e.ownerApprovedBy, 'Dagon'); assert.equal(e.ownerDecision, 'ALLOW'); assert.equal(e.ownerScope, e.sourceSha256);
  assert.deepEqual(C.verify(repo.root).problems, []);
  for (const [k, v, st] of [['ownerScope', 'e'.repeat(64), 'OWNER_APPROVAL_MISMATCH'], ['ownerApprovedBy', undefined, 'OWNER_APPROVAL_INCOMPLETE'], ['ownerDecision', 'BLOCK', 'OWNER_APPROVAL_NOT_ALLOW']]) {
    const M = JSON.parse(fs.readFileSync(mf, 'utf8')); const orig = M.cplus.entries['alcancia-test-1'][k];
    M.cplus.entries['alcancia-test-1'][k] = v; fs.writeFileSync(mf, toCRLF(JSON.stringify(M, null, 2) + '\n'));
    assert.ok(C.verify(repo.root).problems.some((p) => p.includes(st)), k);
    M.cplus.entries['alcancia-test-1'][k] = orig; fs.writeFileSync(mf, toCRLF(JSON.stringify(M, null, 2) + '\n'));
  }
  assert.deepEqual(C.verify(repo.root).problems, []);
});

test('policy.json real: la aprobación del propietario cubre solo las fuentes aprobadas (lote 1, VA-109, VA-805, VA-804 y OF-686) y conserva la revisión visual', () => {
  const pol = JSON.parse(fs.readFileSync(C.DEFAULT_POLICY, 'utf8'));
  const approved = Object.entries(pol.badgeReviews).filter(([, r]) => r.ownerApprovedBy != null);
  assert.deepEqual(approved.map(([, r]) => r.ref).sort(), ['HE-297', 'HO-231', 'HO-365', 'OF-686', 'TE-601', 'VA-109', 'VA-804', 'VA-805']);
  for (const [sha, r] of approved) {
    assert.equal(C.checkOwnerApproval(r, { sourceSha256: sha }), null, r.ref);
    assert.equal(r.ownerScope, sha); assert.equal(r.ownerApprovedBy, 'Dagon'); assert.equal(r.ownerApprovedAt, '2026-12-11');
    assert.equal(r.classification, 'CLEAN'); assert.equal(r.decision, 'ALLOW');
    assert.equal(r.reviewedBy, 'claude (revisión visual, tarea 33)'); assert.ok(typeof r.visualReviewedBy === 'string' && r.visualReviewedBy.startsWith('Claude'), r.ref);
  }
  for (const r of Object.values(pol.badgeReviews)) if (!approved.some(([, x]) => x === r)) assert.equal(C.checkOwnerApproval(r, { sourceSha256: r.sourceSha256 })?.status, 'OWNER_APPROVAL_MISSING', r.ref);
});

test('policy.json real: toda revisión de sellos es válida en forma y ninguna permite precio, stock, promoción u origen', () => {
  const pol = JSON.parse(fs.readFileSync(C.DEFAULT_POLICY, 'utf8'));
  const reviews = Object.entries(pol.badgeReviews || {});
  assert.ok(reviews.length >= 24, 'se esperan las 24 fuentes del mapa');
  for (const [sha, r] of reviews) {
    assert.match(sha, /^[0-9a-f]{64}$/); assert.equal(r.sourceSha256, sha);
    const res = C.checkBadgeReview(r, { sourceSha256: sha });
    if (r.decision === 'ALLOW') assert.equal(res, null, `${r.ref}: ${res?.reason}`);
    else assert.ok(res && res.status.startsWith('BADGE_'), r.ref);
    if (['PRICE_BADGE', 'STOCK_BADGE', 'COMMERCIAL_BADGE', 'ORIGIN_BADGE'].includes(r.classification)) assert.equal(r.decision, 'BLOCK', r.ref);
    if (r.classification === 'UNKNOWN_BADGE') assert.equal(r.decision, 'MANUAL_REVIEW', r.ref);
    assert.doesNotThrow(() => C.assertPortable({ slug: r.ref, ...r }));
  }
});

test('mapa V3: sin rutas absolutas ni URLs firmadas (si se proporciona con CPLUS_MAP_V3)', { skip: !process.env.CPLUS_MAP_V3 }, () => {
  const txt = fs.readFileSync(process.env.CPLUS_MAP_V3, 'utf8');
  assert.ok(!/(^|[^A-Za-z])[A-Za-z]:[\\/]|\\\\|\/Users\/|\/home\/|AppData|file:/.test(txt), 'ruta absoluta en el mapa');
  assert.ok(!/[?&](token|signature|x-amz-|alt=media)/i.test(txt), 'URL firmada en el mapa');
  assert.equal(txt.replace(/^\uFEFF/, '').trim().split(/\r?\n/).length, 25, '24 filas + cabecera');
});
