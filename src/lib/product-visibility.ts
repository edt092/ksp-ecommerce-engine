// Visibilidad de productos en superficies visuales (tarea57, fase 4).
// La lógica vive en product-visibility-core.mjs (probada con node --test);
// aquí solo se enlaza con el estado persistente de imágenes.

import health from '@/data/product-image-health.json';
import {
  confirmedBrokenSet,
  displayableImages as displayableImagesCore,
  hasListableImage as hasListableImageCore,
  isVisuallyListable as isVisuallyListableCore,
  orderForListing as orderForListingCore,
  splitByImage as splitByImageCore,
} from './product-visibility-core.mjs';

const BROKEN: Set<string> = confirmedBrokenSet(health);

export function hasListableImage(product: { images?: string[] }): boolean {
  return hasListableImageCore(product, BROKEN);
}

export function isVisuallyListable(product: { images?: string[]; is_ai_optimized?: boolean }): boolean {
  return isVisuallyListableCore(product, BROKEN);
}

export function displayableImages(product: { images?: string[] }): string[] {
  return displayableImagesCore(product, BROKEN);
}

export function orderForListing<T extends { images?: string[] }>(products: T[]): T[] {
  return orderForListingCore(products, BROKEN);
}

export function splitByImage<T extends { images?: string[] }>(products: T[]): { withImage: T[]; pending: T[] } {
  return splitByImageCore(products, BROKEN);
}
