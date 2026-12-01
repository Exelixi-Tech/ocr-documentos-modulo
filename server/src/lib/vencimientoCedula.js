'use strict';

const calendarioCaracas = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Caracas', year: 'numeric', month: '2-digit', day: '2-digit',
});

function validarVencimientoCedula({ detected, fields }, ahora = new Date()) {
  if (!fields || fields.paisEmisor === 'CO' || fields.tipoDoc === 'P') return null;
  const pareceCedula = detected === 'desconocido' && !fields.rif && ['V', 'E'].includes(fields.tipoDoc);
  if (detected !== 'cedula' && !pareceCedula) return null;

  const fecha = String(fields.fechaVencimiento ?? '').trim();
  // Gemini conserva la precision impresa: YYYY-MM (vigente todo el mes) o YYYY-MM-DD.
  const dia = fecha.length === 7 ? fecha + '-01' : fecha;
  const valor = new Date(dia + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || !Number.isFinite(valor.getTime()) ||
      valor.toISOString().slice(0, 10) !== dia) {
    return { code: 'DOC_EXPIRY_UNREADABLE', message: 'No se pudo leer el vencimiento de la cédula. Adjunta una imagen legible.' };
  }
  const hoy = calendarioCaracas.format(ahora);
  if (fecha < hoy.slice(0, fecha.length)) {
    return { code: 'DOC_EXPIRED', fechaVencimiento: fecha, message: 'La cédula está vencida. Adjunta una cédula vigente.' };
  }
  return null;
}

module.exports = { validarVencimientoCedula };
