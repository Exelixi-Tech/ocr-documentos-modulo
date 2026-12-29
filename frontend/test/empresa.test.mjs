import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const API = 'https://nexusqa.exelixitech.com/nexus-api';

async function cargar(t) {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent', ssr: { external: ['react', 'react-dom'] } });
  t.after(() => vite.close());
  const empresaMod = await vite.ssrLoadModule('/src/empresa/empresa.ts');
  const provider = await vite.ssrLoadModule('/src/empresa/EmpresaProvider.tsx');
  const marca = await vite.ssrLoadModule('/src/empresa/MarcaEmpresa.tsx');
  return { ...empresaMod, ...provider, ...marca, createElement, renderToStaticMarkup };
}

test('resolverEmpresa: La Mundial (7), sin verify y modos dev se ven como siempre', async (t) => {
  const m = await cargar(t);
  for (const e of [null, undefined, { id: 7, nombre: 'La Mundial de Seguros' }, { id: 0, nombre: 'La Mundial de Seguros' }, { id: 0, nombre: 'Exélixi' }]) {
    const r = m.resolverEmpresa(e, { logoUrl: '/api/access/marca/7/logo?v=1', colorPrincipal: '#FF0000' }, API);
    assert.equal(r.esPrincipal, true);
    assert.equal(r.nombre, 'La Mundial');
    assert.equal(r.nombreLargo, 'La Mundial de Seguros');
    assert.equal(r.logo, null);
  }
});

test('resolverEmpresa: Demo (14) con logo, sin logo, sin nombre y color inválido', async (t) => {
  const m = await cargar(t);
  const conLogo = m.resolverEmpresa({ id: 14, nombre: ' Demo ' }, { logoUrl: '/api/access/marca/14/logo?v=3', colorPrincipal: '#12ab34' }, API + '/');
  assert.equal(conLogo.esPrincipal, false);
  assert.equal(conLogo.nombre, 'Demo');
  assert.equal(conLogo.logo, `${API}/api/access/marca/14/logo?v=3`);
  assert.equal(conLogo.colorPrincipal, '#12ab34');
  const sinLogo = m.resolverEmpresa({ id: 14, nombre: 'Demo' }, { logoUrl: null, colorPrincipal: 'rojo' }, API);
  assert.equal(sinLogo.logo, null);
  assert.equal(sinLogo.colorPrincipal, null);
  const sinNombre = m.resolverEmpresa({ id: 14, nombre: '  ' }, null, API);
  assert.equal(sinNombre.nombre, 'La aseguradora');
  assert.doesNotMatch(JSON.stringify(sinNombre), /mundial/i);
  assert.equal(m.urlLogoNexus(API, 'https://cdn.x/logo.png'), 'https://cdn.x/logo.png');
  assert.equal(m.tituloPagina(conLogo), 'OCR de Documentos · Demo');
  assert.equal(m.inicialEmpresa('  demo'), 'D');
});

const html = (m, props, hijo) => m.renderToStaticMarkup(m.createElement(m.EmpresaProvider, props, hijo));

test('EmpresaProvider + IsotipoEmpresa/NombreEmpresa: La Mundial igual que hoy', async (t) => {
  const m = await cargar(t);
  const hijo = m.createElement('div', null, m.createElement(m.IsotipoEmpresa, { className: 'w-6' }), m.createElement(m.NombreEmpresa, { acento: m.createElement('i', null, 'de Seguros') }));
  for (const props of [{}, { empresa: { id: 7, nombre: 'La Mundial de Seguros' } }, { empresa: { id: 0, nombre: 'x' } }]) {
    const out = html(m, props, hijo);
    assert.match(out, /logo-isotipo-transparente\.png/);
    assert.match(out, /alt="La Mundial de Seguros"/);
    assert.match(out, /La Mundial <!-- --><i>de Seguros<\/i>|La Mundial <i>de Seguros<\/i>/);
  }
});

test('EmpresaProvider: Demo con logo de Nexus y sin logo, nunca La Mundial', async (t) => {
  const m = await cargar(t);
  const hijo = m.createElement('div', null, m.createElement(m.IsotipoEmpresa, { className: 'w-6' }), m.createElement(m.NombreEmpresa, { acento: m.createElement('i', null, 'de Seguros') }));
  const con = html(m, { empresa: { id: 14, nombre: 'Demo' }, marca: { logoUrl: '/api/access/marca/14/logo?v=1' }, nexusApiUrl: API }, hijo);
  assert.ok(con.includes(`src="${API}/api/access/marca/14/logo?v=1"`));
  assert.match(con, /alt="Demo"/);
  assert.match(con, />Demo</);
  assert.doesNotMatch(con, /mundial|de Seguros/i);
  const sin = html(m, { empresa: { id: 14, nombre: 'Demo' }, marca: {}, nexusApiUrl: API }, hijo);
  assert.match(sin, /aria-label="Demo"[^>]*>D</);
  assert.doesNotMatch(sin, /mundial|de Seguros|<img/i);
  const anonima = html(m, { empresa: { id: 14 }, marca: {} }, hijo);
  assert.match(anonima, /La aseguradora/);
  assert.doesNotMatch(anonima, /mundial/i);
});
