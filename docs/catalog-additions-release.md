# Altas de catálogo por lotes (`catalog:additions`)

Herramienta: `scripts/catalog-additions-release.mjs`. Tests: `pnpm run catalog:additions:test`.

Sirve para incorporar a `main` altas de producto ya revisadas, **por lotes de 20 como máximo**, sin tocar los productos existentes. Es la estrategia D de la auditoría TAREA43: rama limpia desde `main` más un delta semántico determinista.

## Lote aprobado

Cada lote es un archivo `scripts/catalog-additions/releases/<lote>.json` con:

**Campos del lote**
- `status`: `APPROVED_FOR_DRY_RUN`, `APPROVED_FOR_LOCAL_APPLY` (apply local autorizado; sin push de productos ni PR) o `APPROVED_FOR_APPLY`.
- `auditedMain`: SHA de `main` contra el que se auditó el lote.
- `sourceDataCommit`, `verifyCommit`, `imageCommit`: los commits de origen de datos, de verificación y de imágenes.
- `noAutomaticSubstitution: true`.

**Campos de cada item, en orden posicional**
- `candidateId`, `referencia`, `slug`.
- `productSha256`: hash del JSON canónico del producto normalizado (claves ordenadas, sin espacios).
- `image.path` y `image.blob`: ruta y SHA del blob en `imageCommit`.
- `imageReview.status`: `PENDING_VISUAL_REVIEW`, `CLEAN` o `REJECTED`.
- `categoryId.before` y `categoryId.after`: solo constancia documental. El mapeo se recalcula siempre desde `data/categories.json`, de slug a id; cualquier caso ambiguo o desconocido se rechaza y no hay excepciones por producto.

Si un producto falla, el lote se detiene. **Nunca** se sustituye por otro candidato.

## Modos

| Modo | Escribe | Requisitos |
|---|---|---|
| `audit` | nada | — |
| `dry-run` (por defecto) | solo fuera del repo: `--out <dir>` y, opcionalmente, `--tree <copia exportada>` | — |
| `apply` | `data/products.json` (append al final), los WebP del lote y el diario `.catalog-additions-tx/<lote>.json` | `APPROVED_FOR_LOCAL_APPLY` o `APPROVED_FOR_APPLY`, todas las imágenes `CLEAN`, `--confirm <lote>`, árbol limpio, `HEAD` descendiente de `auditedMain` |
| `verify` | nada | — |
| `rollback` | restaura `products.json` byte a byte y borra los WebP del lote | `--confirm <lote>`; el hash del archivo y los blobs deben seguir iguales a los del diario |

## Qué rechaza

- Más de 75 productos (MAX_BATCH; hasta la versión 1.1.0 el límite era 20).
- ID, slug, referencia, imagen principal o nombre normalizado ya presentes, tanto en `main` como dentro del lote. Cuenta como referencia ya presente la que aparece en el slug o en el nombre de imagen de un producto existente.
- `categoryId` desconocido o ambiguo.
- Un producto que no está en el lote, o cuyo hash o blob de imagen no coincide.
- Un producto de la fuente distinto de verificación + normalización.
- Un WebP inválido o que no sea WebP. La validación cubre cabecera RIFF, tamaño y decodificación completa con sharp.
- Imágenes de menos de **800 × 800 px**.
- Imágenes con revisión visual `REJECTED`, por ejemplo con sello comercial. `apply` exige además `CLEAN`.
- Cualquier cambio o reordenación de productos existentes: el `products.json` del destino debe ser el de `auditedMain`.
- Commits de origen inesperados o un `main` distinto del auditado.
- Un árbol sucio antes de `apply`.

## Ejemplo

```
pnpm run catalog:additions -- audit   --approved scripts/catalog-additions/releases/kronosolo-l1a.json
pnpm run catalog:additions -- dry-run --approved scripts/catalog-additions/releases/kronosolo-l1a.json --out <tmp>/sim
```

Los commits se separan así: primero la herramienta; después, en cada lote, las imágenes y por último los datos. Las correcciones editoriales van siempre en un commit aparte.

## Versiones de un lote

Un lote aprobado no se reescribe. Si cambia la selección, se crea `<lote>-v2.json` con `supersedes` y `excludedFromV1` (motivo por producto); el archivo anterior se conserva como histórico. Nunca hay sustitución automática de los excluidos.
