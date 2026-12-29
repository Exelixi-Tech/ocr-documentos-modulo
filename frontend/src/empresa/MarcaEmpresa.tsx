import type { CSSProperties, ReactNode } from 'react';
import { publicAsset } from '../lib/app-base';
import { useEmpresa } from './EmpresaProvider';

/**
 * Isotipo de la empresa: La Mundial → isotipo local; otra empresa → su logo de Nexus;
 * sin logo, su inicial. Nunca muestra la marca de La Mundial a otra empresa.
 */
export function IsotipoEmpresa({ className, style, alt, asset = 'logo-isotipo-transparente.png' }: {
  className?: string;
  style?: CSSProperties;
  alt?: string;
  asset?: string;
}) {
  const e = useEmpresa();
  if (e.esPrincipal) {
    return <img src={publicAsset(asset)} alt={alt ?? e.nombreLargo} className={className} style={style} draggable={false} />;
  }
  if (e.logo) {
    return <img src={e.logo} alt={e.nombreLargo} className={className} style={style} draggable={false} />;
  }
  return (
    <span
      role="img"
      aria-label={e.nombreLargo}
      className={`${className ?? ''} grid place-items-center font-black text-[#0F1A5A] select-none`}
      style={{ ...style, ...(e.colorPrincipal ? { color: e.colorPrincipal } : {}) }}
    >
      {e.nombre.trim().charAt(0).toUpperCase()}
    </span>
  );
}

/** Nombre de la empresa: La Mundial conserva el wordmark con «de Seguros»; las demás, solo su nombre. */
export function NombreEmpresa({ acento }: { acento: ReactNode }) {
  const e = useEmpresa();
  if (e.esPrincipal) return <>La Mundial{' '}{acento}</>;
  return <>{e.nombre}</>;
}
