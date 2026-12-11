import assert from 'node:assert/strict';
import test from 'node:test';

test('keeps session values in memory and persists global values', async () => {
  const data = new Map();
  globalThis.localStorage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const scope = await import('../src/utils/variableScopes.ts');
  scope.putScopedVariable('session_only', { type: 'String', value: 'here', scope: 'session', set: true });
  scope.putScopedVariable('shared', { type: 'Integer', value: '3', scope: 'global', set: true });
  assert.equal(scope.getScopedVariable('session_only').value, 'here');
  assert.equal(JSON.parse(data.get('baegle.sql-variables.global')).shared.value, '3');
  scope.deleteScopedVariable('session_only', 'session');
  assert.equal(scope.getScopedVariable('session_only'), undefined);
});
