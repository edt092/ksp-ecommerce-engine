// Criterio central de visibilidad de productos en superficies visuales
// (tarea57, fase 4). Funciones puras: no leen archivos ni red. El estado de
// las imágenes viene de data/product-image-health.json, generado y verificado
// por scripts/product-image-health.mjs (nunca de un fallo puntual del
// navegador). Lo importan src/lib/product-visibility.ts (build de Next) y
// scripts/product-image-health.test.mjs (pruebas con node --test).
//
// Reglas:
// - Una foto local ("/images/...") nunca se oculta.
// - Una URL externa solo se oculta si figura como CONFIRMED_BROKEN.
// - Producto sin imagen: no se muestra en grillas con foto.
// - La URL de la ficha no cambia: sigue en 200, en el sitemap y enlazada
//   (en las categorías, como enlace de texto «foto en actualización»).
// - Cuando el producto recibe una foto válida, vuelve solo: el criterio mira
//   la imagen actual, no una lista de productos.

export const CONFIRMED_BROKEN = 'CONFIRMED_BROKEN';

export function isSelfHostedImageSrc(src) {
  return typeof src === 'string' && src.startsWith('/') && !src.startsWith('//') && !src.includes('\\');
}

export function confirmedBrokenSet(health) {
  const images = (health && health.images) || {};
  return new Set(Object.keys(images).filter((url) => images[url] && images[url].status === CONFIRMED_BROKEN));
}

// Clasificación de la imagen principal de un producto.
export function classifyPrimaryImage(product, broken) {
  const first = Array.isArray(product?.images) ? product.images[0] : undefined;
  if (typeof first !== 'string' || first.trim() === '') return 'NO_IMAGE';
  if (isSelfHostedImageSrc(first)) return 'LOCAL';
  if (broken.has(first)) return 'EXTERNAL_CONFIRMED_BROKEN';
  return 'EXTERNAL_NOT_CONFIRMED';
}

export function hasListableImage(product, broken) {
  const kind = classifyPrimaryImage(product, broken);
  return kind === 'LOCAL' || kind === 'EXTERNAL_NOT_CONFIRMED';
}

// Elegible para home, relacionados, búsqueda, landings, Quick View y grillas.
export function isVisuallyListable(product, broken) {
  return Boolean(product?.is_ai_optimized) && hasListableImage(product, broken);
}

// Imágenes que la ficha puede pedir sin mostrar un recurso roto.
export function displayableImages(product, broken) {
  const images = Array.isArray(product?.images) ? product.images : [];
  return images.filter((src) => typeof src === 'string' && src !== '' && !broken.has(src));
}

// Orden estable para listados de categoría: primero los que tienen foto
// válida (en su orden original) y al final los que esperan foto. No quita
// ninguno, así que el conteo y la paginación no cambian.
export function orderForListing(products, broken) {
  const withImage = [];
  const pending = [];
  for (const p of products) (hasListableImage(p, broken) ? withImage : pending).push(p);
  return withImage.concat(pending);
}

export function splitByImage(products, broken) {
  const withImage = [];
  const pending = [];
  for (const p of products) (hasListableImage(p, broken) ? withImage : pending).push(p);
  return { withImage, pending };
}
