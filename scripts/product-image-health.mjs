#!/usr/bin/env node
// Estado persistente de las imágenes principales externas de data/products.json
// (tarea57, fase 4). Fuente única de src/lib/product-visibility.ts.
//
//   node scripts/product-image-health.mjs audit          inventario por tipo de imagen
//   node scripts/product-image-health.mjs verify         coherencia del estado (falla con código 1)
//   node scripts/product-image-health.mjs probe          sondea URLs externas (solo muestra)
//   node scripts/product-image-health.mjs probe --write  añade la ronda al estado
//
// Política (no basta un fallo puntual de red):
// - CONFIRMED_BROKEN: >= minFailedChecks comprobaciones fallidas en >= minDistinctDays
//   días UTC distintos y ninguna correcta después de la primera fallida.
// - Una comprobación correcta (200 + Content-Type image/*) elimina la entrada.
// - Las URLs que ya no usa ningún producto se eliminan del estado.
// - Una ronda con más del 50 % de errores de red propios (sin DNS ni HTTP) no se registra.

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lookup } from 'node:dns/promises';
import { classifyPrimaryImage, confirmedBrokenSet, CONFIRMED_BROKEN } from '../src/lib/product-visibility-core.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PRODUCTS = join(ROOT, 'data', 'products.json');
const HEALTH = join(ROOT, 'data', 'product-image-health.json');
const SITE = 'https://www.kronosolopromocionales.com';

export function readJson(path) { return JSON.parse(readFileSync(path, 'utf-8')); }

export function evaluateEntry(checks, policy) {
  const sorted = [...checks].sort((a, b) => a.at.localeCompare(b.at));
  const lastOk = sorted.map((c) => c.ok).lastIndexOf(true);
  const failedAfter = sorted.slice(lastOk + 1).filter((c) => !c.ok);
  const days = new Set(failedAfter.map((c) => c.at.slice(0, 10)));
  if (lastOk === sorted.length - 1 && sorted.length) return null; // última correcta: se elimina
  return failedAfter.length >= policy.minFailedChecks && days.size >= policy.minDistinctDays ? CONFIRMED_BROKEN : 'PENDING';
}

export function externalPrimaryUrls(products) {
  return [...new Set(products.map((p) => p.images?.[0]).filter((u) => typeof u === 'string' && /^https?:\/\//.test(u)))].sort();
}

export function verifyHealth(health, products) {
  const errors = [];
  const used = new Set(externalPrimaryUrls(products));
  for (const [url, entry] of Object.entries(health.images || {})) {
    if (!/^https?:\/\//.test(url)) errors.push(`${url}: solo se registran URLs externas`);
    if (!used.has(url)) errors.push(`${url}: ningún producto la usa como imagen principal`);
    const expected = evaluateEntry(entry.checks || [], health.policy);
    if (expected !== entry.status) errors.push(`${url}: estado ${entry.status} no coincide con sus comprobaciones (${expected})`);
  }
  return errors;
}

export function inventory(products, health) {
  const broken = confirmedBrokenSet(health);
  const rows = {};
  for (const p of products) {
    const k = `${classifyPrimaryImage(p, broken)}${p.is_ai_optimized ? '' : ' (retenido, ya fuera de listados)'}`;
    rows[k] = (rows[k] || 0) + 1;
  }
  return rows;
}

async function probeUrl(url, dnsCache) {
  const host = new URL(url).hostname;
  if (!(host in dnsCache)) {
    try { await lookup(host); dnsCache[host] = true; } catch { dnsCache[host] = false; }
  }
  const at = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const get = async (u) => {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(25000), headers: { 'User-Agent': 'KSP-image-health/1.0' } });
      return { status: r.status, type: r.headers.get('content-type') || '' };
    } catch (e) { return { status: 0, type: e.name || 'Error' }; }
  };
  const direct = dnsCache[host] ? await get(url) : { status: 0, type: 'DNS_FAIL' };
  const cdn = await get(`${SITE}/.netlify/images?w=384&q=75&url=${encodeURIComponent(url)}`);
  const ok = (x) => x.status === 200 && x.type.startsWith('image/');
  return { at, ok: ok(direct) || ok(cdn), direct: `${direct.status} ${direct.type}`.trim(), cdn: cdn.status, ownNetworkError: direct.status === 0 && direct.type !== 'DNS_FAIL' && cdn.status === 0 };
}

async function main() {
  const [cmd = 'audit', ...flags] = process.argv.slice(2);
  const products = readJson(PRODUCTS);
  const health = readJson(HEALTH);
  if (cmd === 'audit') {
    console.log(JSON.stringify({ products: products.length, policy: health.policy, inventory: inventory(products, health) }, null, 2));
    return;
  }
  if (cmd === 'verify') {
    const errors = verifyHealth(health, products);
    errors.forEach((e) => console.error(`ERROR ${e}`));
    console.log(errors.length ? `verify: ${errors.length} errores` : `verify: OK (${Object.keys(health.images).length} URLs registradas)`);
    process.exit(errors.length ? 1 : 0);
  }
  if (cmd === 'probe') {
    const urls = externalPrimaryUrls(products);
    const dnsCache = {};
    const results = {};
    for (let i = 0; i < urls.length; i += 4) {
      const batch = await Promise.all(urls.slice(i, i + 4).map((u) => probeUrl(u, dnsCache)));
      batch.forEach((r, j) => { results[urls[i + j]] = r; });
    }
    const own = Object.values(results).filter((r) => r.ownNetworkError).length;
    console.log(JSON.stringify({ urls: urls.length, dns: dnsCache, ok: Object.values(results).filter((r) => r.ok).length, ownNetworkErrors: own }));
    if (!flags.includes('--write')) return;
    if (own > urls.length / 2) { console.error('ronda descartada: demasiados errores de red propios'); process.exit(2); }
    const next = {};
    for (const url of urls) {
      const { ownNetworkError, ...check } = results[url];
      if (ownNetworkError) { if (health.images[url]) next[url] = health.images[url]; continue; }
      const checks = [...(health.images[url]?.checks || []), check];
      const status = evaluateEntry(checks, health.policy);
      if (status) next[url] = { status, checks };
    }
    health.images = next;
    health.updatedAt = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    writeFileSync(HEALTH, JSON.stringify(health, null, 1) + '\n');
    console.log(`estado actualizado: ${Object.keys(next).length} URLs, ${[...confirmedBrokenSet(health)].length} CONFIRMED_BROKEN`);
    return;
  }
  console.error(`comando desconocido: ${cmd}`);
  process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
