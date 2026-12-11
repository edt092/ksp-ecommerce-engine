# Migración C+ de imágenes de producto

Herramienta: `scripts/cplus-image-migration.mjs` · pruebas: `scripts/cplus-image-migration.test.mjs` · política: `scripts/cplus/policy.json`.

## Qué hace

Publica **una imagen canónica por referencia del proveedor** y apunta `images[0]` de la ficha a ella. Así se termina la convención mixta, en la que unas fichas usan `<slug>.jpg` y otras `<sku>.jpg`, y no se mezcla con nuevas URLs.

| Decisión | Valor |
| --- | --- |
| Ruta canónica | `/images/products/provider/<referencia-normalizada>.jpg` |
| Formato | JPEG, calidad 82, progresivo, Huffman optimizado, submuestreo 4:2:0 |
| Metadatos | ninguno: sin EXIF, ICC ni XMP (se aplica la orientación EXIF antes de quitarla) |
| Tamaño | lado mayor ≤ 1200 px, sin ampliar |
| Codificador | `sharp` 0.33.5 (libvips 8.15.3); la versión queda en `encoder` dentro del manifest |
| WebP / AVIF | ya los sirve el CDN de imágenes de Netlify al navegador. Publicar el original en WebP queda como opción futura; no está implementado |

**Normalización de la referencia:**
1. NFKD y quitar tildes.
2. Pasar a minúsculas.
3. Convertir espacios, `_`, `.`, `/` y `\` en `-`.
4. Quitar todo lo que no sea `[a-z0-9-]`.
5. Colapsar los guiones repetidos.

Una referencia vacía tras normalizar da `EMPTY_REF`. Ejemplos: `VA-136.` → `va-136` y `VA_136` → `va-136`. Si dos referencias distintas llegan al mismo valor normalizado, el resultado es `NORMALIZATION_COLLISION`.

## Modos

```bash
pnpm run images:cplus audit    --plan plan.json [opciones]   # solo lectura
pnpm run images:cplus dry-run  --plan plan.json [opciones]   # simula en un temporal; 0 escrituras reales
pnpm run images:cplus apply    --plan plan.json --apply      # máx. 20 productos; sin --apply sale con 2
pnpm run images:cplus rollback --journal .cplus-tx/<id>/journal.json [--delete-created]
pnpm run images:cplus verify                                  # solo lectura; sale con 1 si hay problemas
```

**Opciones:**

| Opción | Uso |
| --- | --- |
| `--root` | Raíz del repo |
| `--owner-checkout` | Raíz de otro checkout del que se leen las fuentes; solo lectura |
| `--provider-cache` | Carpeta con `cp-<ref>.jpg` |
| `--catalog-refs` | Otro `products.json` que tenga `referencia_proveedor`, para el escaneo global |
| `--policy` | Archivo de política; por defecto `scripts/cplus/policy.json` |
| `--accept-changed` | Acepta una fuente cuyo hash cambió desde la última migración |
| `--report <json>` | Escribe el resultado en un archivo JSON |
| `--keep-temp` | Conserva el temporal del dry-run |

**Plan:**

```json
[{ "slug": "alcancia-cerdito-produccion-nacional-5412", "ref": "VA-427", "source": "owner-checkout:images/products/va-427.jpg" }]
```

**Localizadores de fuente.** Son portables y no llevan rutas absolutas:
- `owner-checkout:<ruta bajo public/>`
- `repo:<ruta bajo public/>`
- `provider-cache:<REF>`

`provider-url:` se rechaza: la herramienta no hace peticiones de red.

**Códigos de salida:**

| Código | Significado |
| --- | --- |
| 0 | Correcto |
| 1 | `verify` encontró problemas, o el dry-run tocó el árbol real |
| 2 | Uso incorrecto, `apply` sin `--apply`, o `LIMIT_EXCEEDED` |
| 3 | Error o fallo transaccional (con rollback automático) |

## Validación previa (antes de escribir nada)

Se evalúa contra el catálogo completo (`data/products.json`, más `--catalog-refs` si se indica), el manifest y el plan.

Estado de cada ficha, en este orden de evaluación:

| Estado | Causa |
| --- | --- |
| `UNKNOWN_SLUG` | El slug no existe en el catálogo |
| `DUPLICATE_PLAN_ENTRY` | El slug aparece dos veces en el plan |
| `EMPTY_REF` | La referencia queda vacía tras normalizar |
| `EXCLUDED` | Par slug+referencia prohibido por `excludeRules` |
| `BLOCKED` | Slug bloqueado en la política (6B, duplicados, revisión, falta de ficha, contradicciones) |
| `DUPLICATE_PRODUCT_ID` | El `id` está repetido en el catálogo |
| `NO_IMAGE` | La ficha no tiene `images[0]` |
| `NORMALIZATION_COLLISION` | Dos referencias distintas normalizan igual |
| `DUPLICATE_REF` | La misma referencia está en varias fichas. Se bloquean **todas** y se listan en `involvedSlugs`; nunca se elige la primera |
| `REF_MISMATCH` | La referencia del plan no coincide con `referencia_proveedor` de la ficha |
| `SOURCE_CONFLICT` | Dos fuentes distintas para la misma referencia |
| `PATH_TRAVERSAL` | La ruta canónica sale de `/images/products/provider/` o no cumple el patrón |
| `CANONICAL_PATH_IN_USE` | Otra ficha ya usa esa ruta canónica |
| `SOURCE_LOCATOR_INVALID` | Localizador mal formado o con `..` |
| `SOURCE_ROOT_MISSING` | No existe la raíz de la fuente |
| `SOURCE_MISSING` | No existe el archivo fuente |
| `SOURCE_INVALID` | Los bytes no son JPEG, PNG ni WebP (por ejemplo, HTML) |
| `SOURCE_HAS_ALPHA` | La fuente tiene transparencia, que el JPEG perdería |
| `BADGE_REVIEW_MISSING` | La fuente no tiene revisión de sellos (ni en `policy.json` ni en el plan). Nunca hay ALLOW por defecto |
| `BADGE_REVIEW_INVALID` | Clasificación o decisión fuera de la lista, o `UNKNOWN_BADGE` sin `MANUAL_REVIEW` |
| `BADGE_REVIEW_INCOMPLETE` | Falta `decision`, `reviewedBy`, `reviewedAt` (fecha ISO) o `reason` |
| `BADGE_REVIEW_MISMATCH` | La revisión es de otros bytes (`sourceSha256`) o de otra referencia |
| `BADGE_REVIEW_CONFLICT` | El plan y `policy.json` clasifican distinto la misma fuente |
| `BADGE_BLOCKED` / `BADGE_MANUAL_REVIEW` / `BADGE_REPLACE_WITH_CLEAN_SOURCE` | La decisión registrada no es `ALLOW` |
| `BADGE_ALLOW_NOT_PERMITTED` | `ALLOW` sobre `PRICE_BADGE`, `STOCK_BADGE` o `COMMERCIAL_BADGE`: nunca se publican |
| `BADGE_EVIDENCE_REQUIRED` | `ALLOW` sobre `TECHNICAL_BADGE` u `ORIGIN_BADGE` sin `evidence` |
| `OWNER_APPROVAL_MISSING` | Falta la aprobación del propietario. `apply` bloquea; `audit` y `dry-run` muestran la fila como `READY_PENDING_OWNER_APPROVAL` |
| `OWNER_APPROVAL_INCOMPLETE` | Falta `ownerApprovedBy`, `ownerApprovedAt` (fecha ISO) u `ownerReason` |
| `OWNER_APPROVAL_NOT_ALLOW` | `ownerDecision` no es `ALLOW` |
| `OWNER_APPROVAL_MISMATCH` | La aprobación es de otros bytes: `ownerScope` ≠ `sourceSha256` |
| `SOURCE_CHANGED` | El `sourceSha256` difiere del manifest; hace falta `--accept-changed` |
| `CANONICAL_HASH_MISMATCH` | Ya existe el archivo canónico con otro hash. Solo se sustituye si es el que esta misma ficha publicó antes y además se pasó `--accept-changed` |
| `UNCHANGED` | Ya está migrada con los mismos hashes; no se hace nada |
| `READY` / `READY_UPDATE` | Lista para aplicar |
| `READY_PENDING_OWNER_APPROVAL` | Solo en `audit` y `dry-run`: todo correcto salvo la aprobación del propietario. No se aplica ni en la simulación |

Avisos que no bloquean: `OPTIMIZED_NOT_SMALLER`, cuando la fuente ya estaba más comprimida que el resultado.

## Revisión de sellos (desde 1.1.0)

Cada imagen fuente necesita una clasificación manual antes de quedar `READY`. La herramienta no usa visión artificial ni recorta ni edita imágenes: solo comprueba que la revisión exista, esté completa y permita migrar.

La revisión se registra en `scripts/cplus/policy.json` → `badgeReviews`, indexada por el `sourceSha256` de la fuente, o en el ítem del plan como `badgeReview`. Si están en los dos sitios y no coinciden, la ficha queda bloqueada.

Campos obligatorios:

- `classification`
- `decision`
- `reviewedBy`
- `reviewedAt` (fecha ISO)
- `reason`
- `sourceSha256`

Campos opcionales:

- `ref` (si está, debe coincidir con la referencia del plan);
- `evidence`;
- `text` (texto del sello);
- `currentClassification` / `currentText`: describen la imagen actual que se sustituiría; son informativos.

| Clasificación | Decisiones admitidas para migrar |
| --- | --- |
| `CLEAN` | `ALLOW` |
| `TECHNICAL_BADGE` | `ALLOW` solo con `evidence` específica del producto (ficha del proveedor) |
| `ORIGIN_BADGE` | `BLOCK` por defecto; `ALLOW` solo con evidencia específica de origen aplicable al mercado |
| `COMMERCIAL_BADGE`, `PRICE_BADGE`, `STOCK_BADGE` | Nunca `ALLOW` |
| `UNKNOWN_BADGE` | Solo `MANUAL_REVIEW` |

Decisiones posibles: `ALLOW`, `BLOCK`, `REPLACE_WITH_CLEAN_SOURCE` y `MANUAL_REVIEW`. Solo `ALLOW` deja pasar.

El manifest guarda en cada entrada `cplus`:

- `badgeClassification`
- `badgeDecision`
- `badgeReviewedBy`
- `badgeReviewedAt`
- `badgeReason`
- `badgeEvidence`, si existe
- `previousImageBadgeClassification`, si se registró

`verify` rechaza las entradas 1.1.0 cuya revisión no sea un `ALLOW` válido.

Una revisión depende de los bytes: si la fuente cambia (otro `sourceSha256`), hay que revisarla de nuevo.

## Aprobación del propietario (desde 1.2.0)

La revisión visual y la aprobación comercial son dos responsabilidades distintas y se registran por separado en la misma revisión (`policy.json` → `badgeReviews[sha]` o `badgeReview` del plan):

| Responsabilidad | Campos |
| --- | --- |
| Revisión visual (quién inspeccionó la imagen) | `reviewedBy` (se conserva tal cual), `visualReviewedBy`, `reviewedAt` |
| Aprobación del propietario | `ownerApprovedBy`, `ownerApprovedAt` (fecha ISO), `ownerDecision` (`ALLOW`), `ownerScope`, `ownerReason` |

- `ownerScope` es el `sourceSha256` exacto aprobado. Si la fuente cambia, la aprobación deja de valer y hacen falta una revisión visual y una aprobación nuevas, además de `--accept-changed` si la ficha ya estaba migrada.
- `apply` exige las dos. `audit` y `dry-run` marcan `READY_PENDING_OWNER_APPROVAL` cuando solo falta la aprobación; una aprobación incompleta, distinta de `ALLOW` o de otro hash bloquea en todos los modos.
- `audit` imprime por fila quién hizo la revisión visual y quién aprobó, con fecha, decisión y hash.
- El manifest guarda `badgeVisualReviewedBy`, `ownerApprovedBy`, `ownerApprovedAt`, `ownerDecision`, `ownerScope` y `ownerReason`. `verify` rechaza las entradas 1.2.0 sin aprobación válida o con `ownerScope` distinto de su `sourceSha256`.

## Transacción (`apply`)

1. Si el plan o las fichas listas superan 20, `LIMIT_EXCEEDED` antes de tocar nada.
2. Se crea `.cplus-tx/<txId>/` (ignorado por Git, en el mismo volumen que el repo) con `staging/` y `backup/`.
3. **Preparación.** Se escriben en staging las imágenes optimizadas y verificadas por SHA, y los nuevos `products.json` e `image-localization.json`, que conservan EOL, sangría y salto final. Se copian `products.json` y el manifest a `backup/` con verificación SHA. El journal queda en `PREPARED`. Un fallo aquí deja el árbol intacto (`ABORTED_BEFORE_COMMIT`).
4. **Commit.** Por `rename` atómico, en este orden: imágenes nuevas, manifest y `products.json`. Cada paso queda registrado en el journal.
5. **Fallo durante el commit.** Rollback automático: se restauran los backups y se borran solo los archivos que creó esta transacción, comprobando su hash. El journal queda en `FAILED_ROLLED_BACK` con `rollbackStatus`, y el proceso sale con 3.
6. **Éxito.** El journal queda en `COMMITTED`.

Puntos de fallo para pruebas: `CPLUS_FAIL_AT` o `ctx.failAt`, con los valores `before-commit`, `after-first-image`, `after-images`, `after-manifest` y `after-products`.

**Journal.** Campos de cabecera: `date`, `toolVersion`, `status` y `rollbackStatus`. Por ítem: `slug`, `ref`, `previousImage`, `canonicalImage`, `sourceSha256`, `optimizedSha256` y `status`. Por archivo: `createdFiles` y `replacedFiles`, con hash antes, después y ubicación del backup.

**Rollback manual.** Restaura `products.json` y el manifest desde el backup. El resultado es `RESTORED_EXACT` si nadie tocó los archivos después del apply. Si los tocaron, el resultado es `RESTORED_TARGETED`: solo se revierte lo que hizo la transacción, es decir, `images[0]` de cada ficha y las entradas `cplus` y `superseded`; el resto de cambios se conserva. Las imágenes creadas **no se borran** salvo con `--delete-created`, y solo si ya no las usa ninguna ficha.

## Manifest (`data/image-localization.json`)

- **`cplus.entries[slug]`** tiene estos campos: `schemaVersion`, `toolVersion`, `encoder`, `slug`, `productId`, `providerRefOriginal`, `providerRefNormalized`, `canonicalImage`, `previousImage`, `sourceKind`, `sourceLocator`, `sourceSha256`, `optimizedSha256`, `sourceBytes`, `optimizedBytes`, `sourceDimensions`, `optimizedDimensions`, `format`, `quality`, `progressive`, `subsampling`, `maxSide`, `ssim`, `psnr`, los campos `badge*` (desde 1.1.0), `badgeVisualReviewedBy` y `owner*` (desde 1.2.0), `migratedAt`, `lastVerifiedAt` y `status`.
- **`items[slug]`.** Si la ficha estaba localizada, su entrada pasa a `superseded[slug]`, con `supersededBy` y `supersededAt`. Así `images:validate`, que exige `items[slug].local === images[0]`, sigue en verde.
- **Portabilidad.** No admite rutas absolutas (`C:\`, UNC, `/Users`, `/home`, `AppData`) ni URLs firmadas (parámetros `token`, `signature`, `sig`, `x-amz-*`, `expires`, `alt=media`). Esto se comprueba al escribir y otra vez en `verify`.

## Calidad

- **SSIM.** Es compatible con `skimage.metrics.structural_similarity`: ventana uniforme de 7×7, covarianza muestral, K1 = 0.01, K2 = 0.03, rango 255, media de los canales RGB. Se verificó con skimage: coincide a 4 decimales.
- **PSNR.** Sobre RGB de 8 bits.
- **Determinismo.** La misma fuente, con el mismo `sharp`/libvips, da el mismo `optimizedSha256`. Si cambia la versión de sharp, pueden cambiar los hashes: `verify` lo detecta y hay que regenerar en un lote propio.

## Dependencia

`sharp` 0.33.5 se usa en devDependencies. Es la última línea compatible con Node 18, la versión de `netlify.toml`; 0.34 y posteriores exigen Node ≥ 20.9. Trae binarios precompilados (`@img/sharp-*`), por lo que no necesita el script de instalación. En `pnpm-workspace.yaml` está `allowBuilds.sharp: false`, para que pnpm no lo ejecute ni bloquee `pnpm run`. El build del sitio no importa `sharp`: solo lo usan esta herramienta y sus pruebas.

## Pruebas

`pnpm run images:cplus:test` ejecuta 46 pruebas (25 de la 1.0.0, 14 de la política de sellos y 7 de la aprobación del propietario) con fixtures mínimas en `scripts/fixtures/cplus/` e imágenes sintéticas en un temporal. Nunca usa el catálogo real; solo lee `scripts/cplus/policy.json` para validar la forma de sus revisiones. La prueba del mapa V3 solo corre si se define `CPLUS_MAP_V3` con la ruta del CSV.
