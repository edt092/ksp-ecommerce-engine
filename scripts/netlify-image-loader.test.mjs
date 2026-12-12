// Pruebas del loader de Netlify Image CDN (node --test, sin dependencias).
// Ejecutar: npm run images:loader:test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// El loader es un .js con sintaxis ESM en un paquete sin "type": "module";
// se importa como data: URL para no depender de la detección de módulos.
const source = readFileSync(new URL('../netlify-image-loader.js', import.meta.url), 'utf8');
const { default: loader } = await import(
  'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
);

const PROD = 'https://www.kronosolopromocionales.com';
let previousEnv;
before(() => {
  previousEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
});
after(() => {
  process.env.NODE_ENV = previousEnv;
});

function parse(result) {
  assert.ok(result.startsWith('/.netlify/images?'), `no apunta al CDN: ${result}`);
  const query = result.slice('/.netlify/images?'.length);
  return { query, params: new URLSearchParams(query) };
}

function assertRelativeLocal(result, expectedPath) {
  const { query, params } = parse(result);
  assert.equal(params.get('url'), expectedPath);
  assert.ok(query.startsWith(`url=/`), `url= debe empezar por "/" visible: ${query}`);
  assert.ok(!query.includes('kronosolopromocionales'), `contiene el dominio de producción: ${query}`);
  assert.ok(!params.get('url').includes(PROD));
  assert.ok(!/^[a-z]+:/i.test(params.get('url')), 'url= no debe llevar esquema');
  return params;
}

test('1. ruta local JPG → url relativa', () => {
  const r = loader({ src: '/images/products/provider/va-805.jpg', width: 640, quality: 75 });
  assert.equal(r, '/.netlify/images?url=/images/products/provider/va-805.jpg&w=640&q=75');
  assertRelativeLocal(r, '/images/products/provider/va-805.jpg');
});

test('2. ruta local PNG → url relativa', () => {
  const r = loader({ src: '/ksp-1.png', width: 256, quality: 75 });
  assert.equal(r, '/.netlify/images?url=/ksp-1.png&w=256&q=75');
  assertRelativeLocal(r, '/ksp-1.png');
});

test('3. ruta local WebP → url relativa', () => {
  const r = loader({ src: '/images/hero/hero-1.webp', width: 1920, quality: 80 });
  assert.equal(r, '/.netlify/images?url=/images/hero/hero-1.webp&w=1920&q=80');
  assertRelativeLocal(r, '/images/hero/hero-1.webp');
});

test('4. ruta local con espacios y caracteres escapables', () => {
  const src = '/images/catalogos-ksp/Catalogo Temporada nav 2025_page-0001.jpg';
  const r = loader({ src, width: 640 });
  assert.equal(
    r,
    '/.netlify/images?url=/images/catalogos-ksp/Catalogo%2520Temporada%2520nav%25202025_page-0001.jpg&w=640&q=75',
  );
  // El CDN recibe una URL-path válida, codificada una sola vez.
  assertRelativeLocal(r, '/images/catalogos-ksp/Catalogo%20Temporada%20nav%202025_page-0001.jpg');

  const special = loader({ src: '/images/a&b+c ñ#1?.jpg', width: 64 });
  const { query, params } = parse(special);
  assert.equal(params.get('url'), '/images/a&b+c%20%C3%B1#1?.jpg');
  assert.equal(params.get('w'), '64');
  assert.equal(params.get('q'), '75');
  // "&", "+", "#", "?" del nombre no rompen el query string.
  assert.equal([...params.keys()].join(','), 'url,w,q');
  assert.ok(!/[ #]/.test(query));
});

test('5. URL externa HTTPS → sin cambios respecto al loader anterior', () => {
  const src = 'https://cataprom.com/images/productos/123.jpg';
  const r = loader({ src, width: 640, quality: 75 });
  const legacy = `/.netlify/images?${new URLSearchParams({ url: src, w: '640', q: '75' })}`;
  assert.equal(r, legacy);
  assert.equal(r, '/.netlify/images?url=https%3A%2F%2Fcataprom.com%2Fimages%2Fproductos%2F123.jpg&w=640&q=75');
  assert.equal(parse(r).params.get('url'), src);
});

test('6. width válido se conserva', () => {
  for (const width of [16, 640, 750, 828, 1080, 1200, 1920]) {
    assert.equal(parse(loader({ src: '/a.jpg', width })).params.get('w'), String(width));
    assert.equal(parse(loader({ src: 'https://cataprom.com/a.jpg', width })).params.get('w'), String(width));
  }
});

test('7. quality válido se conserva', () => {
  for (const quality of [1, 50, 90, 100]) {
    assert.equal(parse(loader({ src: '/a.jpg', width: 640, quality })).params.get('q'), String(quality));
  }
});

test('8. sin quality → 75', () => {
  assert.equal(parse(loader({ src: '/a.jpg', width: 640 })).params.get('q'), '75');
  assert.equal(parse(loader({ src: '/a.jpg', width: 640, quality: undefined })).params.get('q'), '75');
  assert.equal(parse(loader({ src: 'https://cataprom.com/a.jpg', width: 640 })).params.get('q'), '75');
});

test('9. sin doble codificación: crudo y ya codificado producen lo mismo', () => {
  const raw = loader({ src: '/images/a b.jpg', width: 640 });
  const encoded = loader({ src: '/images/a%20b.jpg', width: 640 });
  const lower = loader({ src: '/images/a%2fb.jpg', width: 640 });
  assert.equal(raw, encoded);
  assert.equal(parse(encoded).params.get('url'), '/images/a%20b.jpg');
  assert.ok(!encoded.includes('%252520'));
  // Un escape reservado existente se conserva (no pasa a %252F en el valor decodificado).
  assert.equal(parse(lower).params.get('url'), '/images/a%2Fb.jpg');
  // "%" suelto (no es escape válido) se codifica como %25.
  assert.equal(parse(loader({ src: '/images/100%.jpg', width: 640 })).params.get('url'), '/images/100%25.jpg');
});

test('10. esquemas y formas no permitidas → error', () => {
  for (const src of [
    'http://insecure.example/a.jpg',
    '//evil.example/a.jpg',
    '/\\evil.example/a.jpg',
    'javascript:alert(1)',
    'ftp://x/a.jpg',
    'images/sin-barra.jpg',
    'HTTPS://cataprom.com/a.jpg',
  ]) {
    assert.throws(() => loader({ src, width: 640 }), /src no permitido/, src);
  }
});

test('ninguna imagen local lleva el dominio de producción en url=', () => {
  for (const src of ['/images/products/he-329.jpg', '/images/products/provider/of-686.jpg', '/logo.png']) {
    const r = loader({ src, width: 828, quality: 75 });
    assert.ok(!r.includes(`${PROD}/images`), r);
    assert.ok(!decodeURIComponent(r).includes(PROD), r);
  }
});

test('desarrollo: devuelve src sin cambios', () => {
  process.env.NODE_ENV = 'development';
  try {
    assert.equal(loader({ src: '/images/a b.jpg', width: 640 }), '/images/a b.jpg');
  } finally {
    process.env.NODE_ENV = 'production';
  }
});
