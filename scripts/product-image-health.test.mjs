// Pruebas del criterio central de visibilidad por imagen (tarea57, fase 4).
// node --test scripts/product-image-health.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyPrimaryImage, confirmedBrokenSet, displayableImages, hasListableImage,
  isVisuallyListable, orderForListing, splitByImage,
} from '../src/lib/product-visibility-core.mjs';
import { evaluateEntry, inventory, readJson, verifyHealth } from './product-image-health.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BROKEN_URL = 'https://cataprom.com/images/productos-s/1.jpg';
const OTHER_URL = 'https://cdn.example.com/2.jpg';
const broken = new Set([BROKEN_URL, '/images/products/local.jpg']);
const policy = { minFailedChecks: 3, minDistinctDays: 2 };
const fail = (at) => ({ at, ok: false });
const ok = (at) => ({ at, ok: true });

test('una foto local nunca se oculta, aunque figure por error en el estado', () => {
  const p = { is_ai_optimized: true, images: ['/images/products/local.jpg'] };
  assert.equal(classifyPrimaryImage(p, broken), 'LOCAL');
  assert.equal(isVisuallyListable(p, broken), true);
});

test('externa confirmada rota: fuera de superficies visuales', () => {
  const p = { is_ai_optimized: true, images: [BROKEN_URL] };
  assert.equal(classifyPrimaryImage(p, broken), 'EXTERNAL_CONFIRMED_BROKEN');
  assert.equal(isVisuallyListable(p, broken), false);
});

test('externa sin confirmar: se sigue mostrando (un fallo puntual no oculta)', () => {
  const p = { is_ai_optimized: true, images: [OTHER_URL] };
  assert.equal(classifyPrimaryImage(p, broken), 'EXTERNAL_NOT_CONFIRMED');
  assert.equal(isVisuallyListable(p, broken), true);
});

test('sin imagen o retenido: no listable', () => {
  assert.equal(isVisuallyListable({ is_ai_optimized: true, images: [] }, broken), false);
  assert.equal(isVisuallyListable({ is_ai_optimized: true }, broken), false);
  assert.equal(isVisuallyListable({ is_ai_optimized: false, images: ['/images/products/a.jpg'] }, broken), false);
});

test('vuelve solo al recibir una foto válida', () => {
  const p = { is_ai_optimized: true, images: [BROKEN_URL] };
  assert.equal(isVisuallyListable(p, broken), false);
  p.images = ['/images/products/nueva.webp'];
  assert.equal(isVisuallyListable(p, broken), true);
});

test('la ficha no pide la foto rota', () => {
  assert.deepEqual(displayableImages({ images: [BROKEN_URL, '/images/products/b.jpg'] }, broken), ['/images/products/b.jpg']);
  assert.deepEqual(displayableImages({ images: [BROKEN_URL] }, broken), []);
});

test('orden de categoría: mismo conjunto, foto válida primero, orden estable', () => {
  const list = [
    { id: 'a', images: [BROKEN_URL] }, { id: 'b', images: ['/x.jpg'] },
    { id: 'c', images: [OTHER_URL] }, { id: 'd', images: [] }, { id: 'e', images: ['/y.jpg'] },
  ];
  assert.deepEqual(orderForListing(list, broken).map((p) => p.id), ['b', 'c', 'e', 'a', 'd']);
  const { withImage, pending } = splitByImage(list, broken);
  assert.equal(withImage.length + pending.length, list.length);
  assert.deepEqual(pending.map((p) => p.id), ['a', 'd']);
});

test('política: 3 fallos en un solo día no confirman', () => {
  assert.equal(evaluateEntry([fail('2026-12-12T01:00:00Z'), fail('2026-12-12T02:00:00Z'), fail('2026-12-12T03:00:00Z')], policy), 'PENDING');
});

test('política: 3 fallos en 2 días confirman', () => {
  assert.equal(evaluateEntry([fail('2026-12-12T01:00:00Z'), fail('2026-12-12T02:00:00Z'), fail('2026-12-13T03:00:00Z')], policy), 'CONFIRMED_BROKEN');
});

test('política: una comprobación correcta al final elimina la entrada', () => {
  assert.equal(evaluateEntry([fail('2026-12-12T01:00:00Z'), fail('2026-12-13T01:00:00Z'), fail('2026-12-14T01:00:00Z'), ok('2026-12-15T01:00:00Z')], policy), null);
});

test('política: solo cuentan los fallos posteriores a la última correcta', () => {
  assert.equal(evaluateEntry([fail('2026-12-10T01:00:00Z'), fail('2026-12-11T01:00:00Z'), ok('2026-12-12T01:00:00Z'), fail('2026-12-13T01:00:00Z')], policy), 'PENDING');
});

test('estado real: coherente con products.json y con su política', () => {
  const products = readJson(join(ROOT, 'data', 'products.json'));
  const health = readJson(join(ROOT, 'data', 'product-image-health.json'));
  assert.deepEqual(verifyHealth(health, products), []);
  const set = confirmedBrokenSet(health);
  for (const p of products) {
    if (typeof p.images?.[0] === 'string' && p.images[0].startsWith('/')) assert.equal(hasListableImage(p, set), true, p.slug);
  }
  const inv = inventory(products, health);
  assert.ok(inv.LOCAL > 1800, JSON.stringify(inv));
});
