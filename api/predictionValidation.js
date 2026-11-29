const MAX_GOALS = 20;

/**
 * Valida el esquema de un objeto de pronósticos antes de persistirlo.
 * Formato esperado: { "<eventId>": { home: number|null, away: number|null } }
 * - home/away: enteros entre 0 y MAX_GOALS, o null (partido sin pronosticar)
 * - claves: ids numéricos de partidos del calendario (si se pasa validEventIds,
 *   cada clave debe estar en ese Set)
 */
export function validatePredictionsObject(predictions, validEventIds = null) {
  if (!predictions || typeof predictions !== 'object' || Array.isArray(predictions)) {
    return { ok: false, error: 'predictions debe ser un objeto de pronósticos' };
  }
  for (const [eventId, pred] of Object.entries(predictions)) {
    if (!/^\d+$/.test(eventId)) {
      return { ok: false, error: `Identificador de partido inválido: ${eventId}` };
    }
    if (validEventIds && !validEventIds.has(eventId)) {
      return { ok: false, error: `Partido desconocido: ${eventId}` };
    }
    if (!pred || typeof pred !== 'object' || Array.isArray(pred)) {
      return { ok: false, error: `Pronóstico inválido para el partido ${eventId}` };
    }
    for (const side of ['home', 'away']) {
      const value = pred[side];
      if (value === null || value === undefined) continue;
      if (!Number.isInteger(value) || value < 0 || value > MAX_GOALS) {
        return { ok: false, error: `Goles inválidos para el partido ${eventId} (${side})` };
      }
    }
  }
  return { ok: true };
}

/**
 * Comprueba si un pronóstico individual está completo y válido
 * (ambos marcadores como enteros 0-MAX_GOALS).
 */
export function isFilledPrediction(pred) {
  return !!pred &&
    Number.isInteger(pred.home) && pred.home >= 0 && pred.home <= MAX_GOALS &&
    Number.isInteger(pred.away) && pred.away >= 0 && pred.away <= MAX_GOALS;
}
