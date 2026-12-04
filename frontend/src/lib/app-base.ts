/** Base normalizada del módulo (Vite `base`). Ej. `/` o `/ocr/`. */
function normalizedBase(): string {
  return (import.meta.env.BASE_URL ?? '/').replace(/\/?$/, '/');
}

/** Base URL del módulo (Vite `base`). Ej. `/ocr/` → API en `/ocr/api`. */
export function moduleApiBase(): string {
  const base = normalizedBase();
  if (base === './' && typeof window !== 'undefined') {
    let path = window.location.pathname;
    if (path.endsWith('/index.html')) path = path.slice(0, -'/index.html'.length);
    // /ocr/config es una ruta de la SPA: bajo ella Apache responde index.html con 200.
    path = path.replace(/\/config\/?$/, '/');
    if (!path.endsWith('/')) path += '/';
    return `${path}api`;
  }
  return `${base}api`;
}

/**
 * URL pública de un upload OCR (`/files/empresa/archivo`).
 * En cierrelmds/nexusqa la app vive bajo `/ocr/`; sin prefijo Apache responde 404 en `/files/...`.
 * Idempotente: no duplica `/ocr/` si ya viene prefijada (api + modal).
 */
export function resolveUploadFileUrl(url: string | undefined | null): string {
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;

  const base = normalizedBase();
  const baseRoot = base === './' ? '' : base.replace(/\/$/, '');
  let path = url.startsWith('/') ? url : `/${url}`;

  if (baseRoot) {
    const segment = baseRoot.replace(/^\//, '');
    const dupPrefix = `${baseRoot}/${segment}/`;
    if (path.startsWith(dupPrefix)) {
      path = `${baseRoot}/${path.slice(dupPrefix.length)}`;
    }
  }

  if (baseRoot && (path === baseRoot || path.startsWith(`${baseRoot}/`))) {
    return path;
  }

  const clean = path.startsWith('/') ? path.slice(1) : path;
  return `${base}${clean}`;
}

/**
 * Ruta de un archivo en `public/` respetando el prefijo de despliegue.
 * Ej. publicAsset('logo.png') → `/ocr/logo.png` cuando base es `/ocr/`.
 */
export function publicAsset(path: string): string {
  const clean = path.replace(/^\//, '');
  return `${normalizedBase()}${clean}`;
}

/**
 * URL para previsualizar / descargar un upload: `/files` exige autenticación y un <img> o <iframe> no manda
 * cabeceras, así que el token de Nexus va en la query; sin token (flujo tarjeta) se usa la URL firmada del backend.
 */
export function authedUploadFileUrl(file: { url?: string | null; previewUrl?: string | null } | null | undefined): string {
  const base = resolveUploadFileUrl(file?.url);
  if (!base) return '';
  let token = '';
  try { token = sessionStorage.getItem('nexus_access_token_ocr') || ''; } catch { /* ignore */ }
  if (!token) {
    try { token = new URL(window.location.href).searchParams.get('nexus_token') || ''; } catch { /* ignore */ }
  }
  if (token) return `${base}${base.includes('?') ? '&' : '?'}nexus_token=${encodeURIComponent(token)}`;
  return file?.previewUrl ? resolveUploadFileUrl(file.previewUrl) : base;
}
