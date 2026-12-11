// Imagen social (og:image / twitter:image) de una ficha de producto.
//
// Regla conservadora: solo se publica una foto alojada en el propio sitio
// (ruta local "/images/..."). Una URL remota del proveedor (p. ej. cataprom.com,
// que ya no resuelve) no se publica: devolvería un recurso roto a redes y
// buscadores. Tampoco se sustituye por el fallback "Imagen no disponible" ni por
// una imagen corporativa: sin foto localizada, la ficha no declara imagen social.
//
// Función pura, sin acceso al filesystem: se evalúa en build (generateMetadata).
// La existencia real de cada ruta local la garantiza `images:validate` en
// prebuild (scripts/image-localization.mjs), que bloquea el build si falta.
// Pruebas: scripts/run-seo-tests.mjs, sección "Imagen social de fichas".

export function isSelfHostedImage(src: unknown): src is string {
  return typeof src === 'string' && src.startsWith('/') && !src.startsWith('//') && !src.includes('\\');
}

export function socialImageForProduct(product: { images?: unknown } | null | undefined): string | null {
  const images = product?.images;
  const first = Array.isArray(images) ? images[0] : undefined;
  return isSelfHostedImage(first) ? first : null;
}
