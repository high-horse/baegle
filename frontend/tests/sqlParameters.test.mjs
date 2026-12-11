import assert from 'node:assert/strict';
import test from 'node:test';
import { findSQLParameters, findSQLParameterDependencies } from '../src/utils/sqlParameters.ts';

test('finds unique named parameters outside comments, literals and PostgreSQL casts', () => {
  const sql = `SELECT ':literal', col::text, :country, :min_age -- :comment\n/* :block */ WHERE x=:country`;
  assert.deepEqual(findSQLParameters(sql, 'pgx'), ['country', 'min_age']);
});

test('skips dialect quoted strings and recognizes MySQL dash comment rules', () => {
  assert.deepEqual(findSQLParameters("SELECT E'escaped\\':ignored' WHERE x=:ok", 'pgx'), ['ok']);
  assert.deepEqual(findSQLParameters("SELECT q'[ :ignored ]' FROM dual WHERE x=:ok", 'oracle'), ['ok']);
  assert.deepEqual(findSQLParameters('SELECT a--:still_a_parameter', 'mysql'), ['still_a_parameter']);
  assert.deepEqual(findSQLParameters('SELECT a -- :comment\nWHERE b=:value', 'mysql'), ['value']);
});

test('follows SQL Fragment variables to find values that still need binding', () => {
  const variables = {
    condition: { type: 'SQL Fragment', value: 'common_name LIKE :country' },
    country: { type: 'String', value: 'Nepal' },
  };
  assert.deepEqual(findSQLParameterDependencies('SELECT * FROM countries WHERE :condition', 'sqlite', variables), ['condition','country']);
  assert.throws(() => findSQLParameterDependencies(':condition', 'sqlite', {
    condition: { type: 'SQL Fragment', value: 'id IN (:condition)' },
  }), /Cyclic SQL Fragment/);
});
