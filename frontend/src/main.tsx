import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { OcrConfigPanel } from './config/OcrConfigPanel.tsx'
import './lib/bridge'
import type { ReactNode } from 'react'
import { NexusGuard, useNexus } from './nexus/NexusGuard'
import { EmpresaProvider } from './empresa/EmpresaProvider'
import { resolveNexusApiUrl } from './nexus/nexus-core'
import { applyExelixiBranding } from './lib/exelixi-branding'
import { applyMetadataFromNexusToken, getNexusTokenFromUrl } from './lib/nexus-token-client'
import { mergeMarketplaceActorMetadata, rememberMarketplaceActorFromToken } from './lib/sso-metadata'
import { useWizardStore } from './store/wizardStore'

// Identidad Exélixi (colores + favicon) solo si el flujo activo es el catálogo.
applyExelixiBranding('OCR de Documentos');

rememberMarketplaceActorFromToken(getNexusTokenFromUrl());

applyMetadataFromNexusToken('nexus_access_token_ocr', (metadata) => {
  const store = useWizardStore.getState();
  store.setMetadataCanal(
    mergeMarketplaceActorMetadata({ ...(store.metadataCanal || {}), ...metadata }),
  );
});

/** Pasa la empresa y la marca del nexus_token (verify de Nexus) a toda la app. */
function ConEmpresa({ children }: { children: ReactNode }) {
  const { empresa, marca } = useNexus()
  return (
    <EmpresaProvider
      empresa={empresa}
      marca={marca}
      nexusApiUrl={resolveNexusApiUrl(import.meta.env.VITE_NEXUS_API_URL)}
    >
      {children}
    </EmpresaProvider>
  )
}

// /config (dev) o /ocr/config (prod con prefijo Apache)
const isConfigRoute = /\/config\/?$/.test(window.location.pathname);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isConfigRoute
      ? <OcrConfigPanel />
      : (
        <NexusGuard recheckInterval={30}>
          <ConEmpresa><App /></ConEmpresa>
        </NexusGuard>
      )
    }
  </StrictMode>,
)
