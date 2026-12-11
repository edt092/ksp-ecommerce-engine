// Estado "Imagen no disponible" para fotos de producto que no cargan o no existen.
//
// - Es HTML + SVG en línea: no pide ningún archivo, así que no puede fallar ni
//   provocar un bucle de onError.
// - No es una foto del producto: no se usa en metadata (og:image) ni en datos
//   estructurados, que siguen leyendo product.images.
// - data-image-unavailable / data-failed-src permiten auditar en el navegador
//   qué productos muestran el fallback (p. ej. con Playwright):
//   document.querySelectorAll('[data-image-unavailable]').
// - reportImageError deja constancia en la consola una sola vez por par
//   producto + imagen durante la vida de la página (Set en memoria), aunque la
//   misma tarjeta aparezca varias veces o el modal se reabra.

const reportedImageErrors = new Set<string>();

export function reportImageError(slug: string | undefined, src: unknown) {
  if (typeof window === 'undefined') return;
  const key = `${slug ?? ''}\u0000${String(src ?? '')}`;
  if (reportedImageErrors.has(key)) return;
  reportedImageErrors.add(key);
  console.warn('[product-image] no se pudo cargar la imagen', { slug, src: String(src ?? '') });
}

export default function ProductImageFallback({
  name,
  slug,
  failedSrc,
  compact = false,
}: {
  name?: string;
  slug?: string;
  failedSrc?: string;
  compact?: boolean;
}) {
  const label = name ? `Imagen no disponible: ${name}` : 'Imagen no disponible';
  return (
    <div
      role="img"
      aria-label={label}
      data-image-unavailable={slug || ''}
      data-failed-src={failedSrc || ''}
      className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gray-50 text-gray-400"
    >
      <svg
        className={compact ? 'w-10 h-10' : 'w-16 h-16'}
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1}
          d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
        />
      </svg>
      <span className={compact ? 'text-[11px] font-medium' : 'text-sm font-medium'} aria-hidden="true">
        Imagen no disponible
      </span>
    </div>
  );
}
