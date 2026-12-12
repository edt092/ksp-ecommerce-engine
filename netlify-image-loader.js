/**
 * Netlify Image CDN Loader para Next.js
 * Convierte automáticamente imágenes a WebP/AVIF y las redimensiona.
 * Docs: https://docs.netlify.com/image-cdn/overview/
 *
 * Imágenes locales (`/images/...`): se pasan al CDN como ruta RELATIVA
 * (`url=/images/...`), así cada deploy (producción o Deploy Preview) sirve
 * sus propios archivos. Una URL absoluta al dominio de producción hace que
 * el CDN responda 400 desde cualquier otro dominio.
 *
 * Imágenes externas `https://`: sin cambios; deben estar permitidas en
 * `[images] remote_images` de netlify.toml.
 */

// Ruta local codificada exactamente una vez: acepta tanto "a b.jpg" como
// "a%20b.jpg" y produce la misma URL, sin doble codificación. Los escapes
// %XX válidos se conservan; el resto se codifica con encodeURI.
function normalizeLocalPath(src) {
  return src
    .split(/(%[0-9A-Fa-f]{2})/)
    .map((part, i) => (i % 2 ? part.toUpperCase() : encodeURI(part)))
    .join('');
}

export default function netlifyImageLoader({ src, width, quality }) {
  // En desarrollo, devolver la URL original directamente
  if (process.env.NODE_ENV !== 'production') {
    return src;
  }

  const w = width.toString();
  const q = (quality || 75).toString();

  // Externa segura: mismo formato que antes (URLSearchParams).
  if (src.startsWith('https://')) {
    const params = new URLSearchParams({ url: src, w, q });
    return `/.netlify/images?${params.toString()}`;
  }

  // Local del mismo deploy: empieza por una sola "/" (no "//host" ni "/\host").
  if (src.startsWith('/') && !src.startsWith('//') && !src.startsWith('/\\')) {
    const url = encodeURIComponent(normalizeLocalPath(src)).replace(/%2F/g, '/');
    return `/.netlify/images?url=${url}&w=${encodeURIComponent(w)}&q=${encodeURIComponent(q)}`;
  }

  // http:, //host, javascript:, rutas sin "/" inicial, etc.
  throw new Error(`netlify-image-loader: src no permitido: ${JSON.stringify(src)}`);
}
