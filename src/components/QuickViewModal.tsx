'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { displayName } from '@/lib/product-display';
import ProductImageFallback, { reportImageError } from '@/components/ProductImageFallback';
import { buildProductQuoteMessage, buildWhatsAppUrl, productReference, trackWhatsAppClick } from '@/lib/whatsapp';

export default function QuickViewModal({ product, category, isOpen, onClose }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  // Un fallo de imagen pertenece a una apertura concreta: al abrir de nuevo el
  // modal o cambiar de producto se vuelve a intentar la carga.
  useEffect(() => {
    setFailedSrc(null);
  }, [product?.slug, isOpen]);

  // Diálogo accesible (docs/ux-improvement-2026-10-09, UX-08): foco inicial
  // en el botón de cierre, Tab contenido dentro del diálogo y retorno del foco
  // al elemento que lo abrió. Escape y bloqueo de scroll se conservan.
  useEffect(() => {
    if (!isOpen) return undefined;
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e) => {
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const focusable = dialogRef.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (opener && typeof opener.focus === 'function') opener.focus();
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = 'unset';
    }

    return () => {
      document.body.style.overflow = 'unset';
    };
  }, [isOpen]);

  useEffect(() => {
    const handleEscape = (e) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    if (isOpen) {
      window.addEventListener('keydown', handleEscape);
    }

    return () => {
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isOpen, onClose]);

  if (!isOpen || !product) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/60"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Modal */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-view-title"
        className="relative bg-white w-full max-w-4xl max-h-[90vh] overflow-y-auto animate-scale-in rounded-2xl"
      >
        {/* Close Button */}
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          aria-label="Cerrar vista rápida"
          className="absolute top-4 right-4 z-10 w-11 h-11 bg-white border border-gray-200 rounded-lg flex items-center justify-center text-gray-600 hover:bg-gray-100 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F2178]"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>

        <div className="grid md:grid-cols-2">
          {/* Image */}
          <div className="relative aspect-square bg-gray-50">
            {product.images && product.images.length > 0 && failedSrc !== product.images[0] ? (
              <Image
                src={product.images[0]}
                alt={displayName(product)}
                fill
                className="object-contain p-8"
                onError={() => { reportImageError(product.slug, product.images[0]); setFailedSrc(product.images[0]); }}
              />
            ) : (
              <ProductImageFallback name={displayName(product)} slug={product.slug} failedSrc={failedSrc || ''} />
            )}
          </div>

          {/* Content */}
          <div className="p-6 md:p-8">
            {/* Category */}
            {category && (
              <Link
                href={`/categorias/${category.slug}/`}
                className="text-xs text-gray-500 uppercase tracking-wider hover:text-secondary transition-colors"
              >
                {category.name}
              </Link>
            )}

            {/* Product Name */}
            <h2 id="quick-view-title" className="font-serif text-2xl md:text-3xl text-secondary mt-2 mb-4">
              {displayName(product)}
            </h2>

            {/* Badges */}
            <div className="flex gap-2 mb-4">
              {product.bestseller && (
                <span className="bg-primary text-white text-xs font-bold px-3 py-1">
                  POPULAR
                </span>
              )}
              {product.featured && (
                <span className="bg-secondary text-white text-xs font-bold px-3 py-1">
                  DESTACADO
                </span>
              )}
            </div>

            {/* Description */}
            <p className="text-gray-600 mb-6 leading-relaxed">
              {product.shortDescription}
            </p>

            {/* Features */}
            {product.features && product.features.length > 0 && (
              <div className="mb-6">
                <h4 className="font-semibold text-secondary text-sm uppercase tracking-wider mb-3">
                  Características
                </h4>
                <ul className="space-y-2">
                  {product.features.slice(0, 4).map((feature, idx) => (
                    <li key={idx} className="flex items-start gap-2 text-sm text-gray-600">
                      <svg className="w-4 h-4 text-primary mt-0.5 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
                        <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                      </svg>
                      {feature}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Actions */}
            <div className="flex flex-col sm:flex-row gap-3">
              <Link
                href={`/productos/${product.slug}/`}
                className="flex-1 text-center py-3 bg-primary text-white font-semibold hover:bg-primary-dark transition-colors"
              >
                Ver Detalles Completos
              </Link>
              <a
                href={buildWhatsAppUrl(buildProductQuoteMessage(product))}
                onClick={() => trackWhatsAppClick({ label: displayName(product), pageType: 'home', placement: 'quick_view', productRef: productReference(product), category: product.categoryId })}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 flex items-center justify-center gap-2 py-3 bg-green-500 text-white font-semibold hover:bg-green-600 transition-colors"
              >
                <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
                </svg>
                Cotizar
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
