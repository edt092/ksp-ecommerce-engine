import Link from 'next/link';
import { displayName } from '@/lib/product-display';

// Productos de la categoría cuya foto está confirmada como rota (tarea57):
// no se muestran como tarjeta con imagen, pero siguen enlazados con un enlace
// de texto real a su ficha (200, en el sitemap y cotizable). Así el conteo y
// la paginación de la categoría no cambian y ninguna ficha queda huérfana.
// Vuelven a la grilla solos cuando reciben una foto válida
// (src/lib/product-visibility.ts).
export default function PendingImageProductList({ products, heading }: { products: { id: string; slug: string; name: string }[]; heading: string }) {
  if (!products.length) return null;
  return (
    <section className="mt-10" aria-label={heading}>
      <h2 className="text-base font-semibold text-[#0A0A23] mb-1">{heading}</h2>
      <p className="text-sm text-gray-500 mb-4">Fotografía en actualización. Puedes ver la ficha y cotizar el producto.</p>
      <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
        {products.map((p) => (
          <li key={p.id}>
            <Link
              href={`/productos/${p.slug}/`}
              className="flex items-center min-h-[44px] px-4 py-2 rounded-lg border border-gray-200 text-sm text-[#0F2178] hover:border-[#0F2178] transition-colors"
            >
              {displayName(p)}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
