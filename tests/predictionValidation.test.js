import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePredictionsObject, isFilledPrediction } from '../api/predictionValidation.js';

test('validatePredictionsObject acepta un objeto de pronósticos válido', () => {
  const result = validatePredictionsObject({
    '14566909': { home: 2, away: 1 },
    '14566910': { home: 0, away: 0 },
    '14566911': { home: null, away: null }
  });
  assert.equal(result.ok, true);
});

test('validatePredictionsObject acepta null/undefined como partido sin pronosticar', () => {
  const result = validatePredictionsObject({
    '1': { home: null, away: null },
    '2': { home: 3 }
  });
  assert.equal(result.ok, true);
});

test('validatePredictionsObject rechaza predictions que no es objeto plano', () => {
  assert.equal(validatePredictionsObject(null).ok, false);
  assert.equal(validatePredictionsObject(undefined).ok, false);
  assert.equal(validatePredictionsObject('hola').ok, false);
  assert.equal(validatePredictionsObject(5).ok, false);
  assert.equal(validatePredictionsObject([1, 2]).ok, false);
});

test('validatePredictionsObject rechaza claves que no son ids de partidos', () => {
  const result = validatePredictionsObject({ 'abc': { home: 1, away: 1 } });
  assert.equal(result.ok, false);
  assert.match(result.error, /abc/);
});

test('validatePredictionsObject rechaza claves fuera del calendario con validEventIds', () => {
  const valid = new Set(['100', '101']);
  const bad = validatePredictionsObject({ '999': { home: 1, away: 1 } }, valid);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /999/);
  assert.equal(validatePredictionsObject({ '100': { home: 1, away: 1 } }, valid).ok, true);
});

test('validatePredictionsObject rechaza valores que no son objetos', () => {
  assert.equal(validatePredictionsObject({ '1': 5 }).ok, false);
  assert.equal(validatePredictionsObject({ '1': '2-1' }).ok, false);
  assert.equal(validatePredictionsObject({ '1': [1, 2] }).ok, false);
  assert.equal(validatePredictionsObject({ '1': null }).ok, false);
});

test('validatePredictionsObject rechaza goles no enteros, negativos, NaN o absurdos', () => {
  assert.equal(validatePredictionsObject({ '1': { home: 1.5, away: 0 } }).ok, false);
  assert.equal(validatePredictionsObject({ '1': { home: -1, away: 0 } }).ok, false);
  assert.equal(validatePredictionsObject({ '1': { home: NaN, away: 0 } }).ok, false);
  assert.equal(validatePredictionsObject({ '1': { home: '2', away: 0 } }).ok, false);
  assert.equal(validatePredictionsObject({ '1': { home: 1e9, away: 0 } }).ok, false);
  assert.equal(validatePredictionsObject({ '1': { home: 0, away: 21 } }).ok, false);
});

test('validatePredictionsObject acepta el límite superior de goles (20)', () => {
  assert.equal(validatePredictionsObject({ '1': { home: 20, away: 20 } }).ok, true);
});

test('isFilledPrediction distingue pronósticos completos de vacíos o corruptos', () => {
  assert.equal(isFilledPrediction({ home: 2, away: 1 }), true);
  assert.equal(isFilledPrediction({ home: 0, away: 0 }), true);
  assert.equal(isFilledPrediction({ home: null, away: 1 }), false);
  assert.equal(isFilledPrediction({}), false);
  assert.equal(isFilledPrediction(null), false);
  assert.equal(isFilledPrediction({ home: NaN, away: 1 }), false);
  assert.equal(isFilledPrediction({ home: -3, away: 1 }), false);
  assert.equal(isFilledPrediction({ home: 2.5, away: 1 }), false);
});
