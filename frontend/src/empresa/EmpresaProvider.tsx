import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import {
  EMPRESA_POR_DEFECTO, descripcionPagina, inicialEmpresa, resolverEmpresa, tituloPagina,
  type Empresa, type EmpresaNexus, type MarcaNexus,
} from './empresa';

const EmpresaCtx = createContext<Empresa>(EMPRESA_POR_DEFECTO);

/** Empresa actual (nombre, logo). Sin provider (p. ej. sin Nexus en desarrollo): La Mundial. */
export const useEmpresa = (): Empresa => useContext(EmpresaCtx);

function fijarIcono(href: string) {
  document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"], link[rel="manifest"]').forEach((l) => l.remove());
  const link = document.createElement('link');
  link.rel = 'icon';
  link.href = href;
  document.head.appendChild(link);
}

function faviconInicial(e: Empresa): string | null {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = e.colorPrincipal ?? '#0F1A5A';
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = '#FFFFFF';
  ctx.font = '700 38px Poppins, "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(inicialEmpresa(e.nombre), 32, 35);
  try { return canvas.toDataURL('image/png'); } catch { return null; }
}

/** Título, descripción, favicon y theme-color de la pestaña. Solo para empresas distintas de la principal. */
function aplicarCabecera(e: Empresa) {
  document.title = tituloPagina(e);
  document.querySelector('meta[name="description"]')?.setAttribute('content', descripcionPagina(e));
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', e.nombre);
  document.querySelector('meta[name="application-name"]')?.setAttribute('content', e.nombreLargo);
  if (e.colorPrincipal) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', e.colorPrincipal);
  const icono = e.logo ?? faviconInicial(e);
  if (icono) fijarIcono(icono);
}

export function EmpresaProvider({ empresa, marca, nexusApiUrl = '', children }: {
  empresa?: EmpresaNexus | null;
  marca?: MarcaNexus | null;
  nexusApiUrl?: string;
  children: ReactNode;
}) {
  const id = empresa?.id;
  const nombre = empresa?.nombre;
  const logoUrl = marca?.logoUrl;
  const color = marca?.colorPrincipal;
  const valor = useMemo(
    () => resolverEmpresa(id == null ? null : { id, nombre }, { logoUrl, colorPrincipal: color }, nexusApiUrl),
    [id, nombre, logoUrl, color, nexusApiUrl],
  );
  useEffect(() => {
    // La Mundial conserva el HTML estático tal cual: no se reescribe nada.
    if (!valor.esPrincipal) aplicarCabecera(valor);
  }, [valor]);
  return <EmpresaCtx.Provider value={valor}>{children}</EmpresaCtx.Provider>;
}
