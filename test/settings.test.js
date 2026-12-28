import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, getSettings, setSettings } from '../lib/db.js';

test('a settings change with one bad value changes nothing', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const good = { maxRunning: 9, maxPerRepo: 3, machineLimits: { pc: 2 }, accountPriority: [{ driver: 'codex', label: 'A', until: null }], manager: 'single', paused: true };
  const was = getSettings(db);
  for (const bad of [{ maxRunning: 0 }, { maxPerRepo: 0 }, { machineLimits: { pc: 0 } }, { accountPriority: 'x' }, { manager: 'nobody' }]) {
    assert.throws(() => setSettings(db, { ...good, ...bad }));
    assert.deepEqual(getSettings(db), was, JSON.stringify(bad));
  }
  setSettings(db, good);
  assert.deepEqual(getSettings(db), good);
});

test('a write that fails part way leaves the earlier settings', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const was = getSettings(db);
  db.exec("CREATE TRIGGER full BEFORE INSERT ON settings WHEN NEW.key = 'maxPerRepo' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.throws(() => setSettings(db, { maxRunning: 9, maxPerRepo: 3 }), /disk full/);
  assert.deepEqual(getSettings(db), was);
  setSettings(db, { maxRunning: 9 }); // and the next change still works
  assert.equal(getSettings(db).maxRunning, 9);
});
