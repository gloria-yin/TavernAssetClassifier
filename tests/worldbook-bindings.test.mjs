import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const functions = [
  'normalizeTag', 'uniqueTags', 'cloneData', 'dataMatches', 'stringSetsMatch', 'normalizeThemeNameKey',
  'normalizeMusicMode', 'normalizeMusicBindings', 'normalizePresetPromptEntries',
  'normalizeWorldBookEntryStates', 'normalizeWorldBookReference', 'captureWorldBookEntryStates',
  'patchWorldBookEntryStates', 'normalizeCharacterBindings', 'getCurrentCharacterContext',
  'getCurrentCharacterKey', 'getCurrentCharacterBindings', 'saveCurrentCharacterBindings',
  'getCurrentCharacterWorldBookSelection', 'getWorldBookBindingSummary', 'captureWorldBookBinding',
  'saveWorldBookBinding', 'updateWorldBookBinding', 'applyWorldBookBinding', 'applyStarredCharacterBindings',
  'getTransferableWorldBookBinding', 'getTransferredBindingSignature', 'mergeTransferredBindingBucket',
].map(name => {
  const found = source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\r?\\n\\}'));
  assert.ok(found, 'Missing function: ' + name);
  return found[0];
}).join('\n');

const copy = value => JSON.parse(JSON.stringify(value));
function makeBook(enabledCount) {
  return {
    metadata: { preserve: ['latest', 123] },
    entries: Object.fromEntries(Array.from({ length: 6 }, (_, uid) => [uid, {
      uid, comment: 'Entry ' + (uid + 1), disable: uid >= enabledCount,
      content: 'Original content ' + uid, key: ['key-' + uid], order: 100 - uid,
      probability: 75, extensions: { preserve: true },
    }])),
    originalData: { entries: Array.from({ length: 6 }, (_, uid) => ({ uid, enabled: uid < enabledCount, content: 'Imported ' + uid })) },
  };
}

function fixture() {
  const f = {
    characterId: 0, counter: 0, globals: ['Shared'], books: { Shared: makeBook(4) }, disk: {},
    characters: ['Alice', 'Bob'].map(name => ({ name, avatar: name + '.png', data: { extensions: {} } })),
    writes: [], saves: [], messages: [], reloads: [], failDisk: false,
  };
  f.disk = copy(f.books);
  const host = {
    get selected_world_info() { return f.globals; },
    world_info: { charLore: [] },
    require() {},
    getWorldInfoSettings: () => ({ globalSelect: f.globals }),
    reloadWorldInfoEditor: name => f.reloads.push(name),
  };
  const sandbox = vm.createContext({
    host, structuredClone, Date, console: { error() {}, warn() {} }, setTimeout, clearTimeout, EXTENSION_KEY: 'tavernAssetClassifier',
    state: { lastAppliedCharacterBindingKey: '', applyingCharacterBinding: false, characterBindingApplyPending: false },
    makeBindingId: () => 'binding-' + (++f.counter),
    getContext: () => ({ characterId: f.characterId, characters: f.characters }),
    getCharaFilename: id => f.characters[id].avatar.replace(/\.[^.]+$/, ''),
    assertCharacterContext: key => { if (key !== f.characterId + ':' + f.characters[f.characterId].avatar) throw new Error('character changed'); },
    loadWorldInfo: async name => { if (f.onLoad) await f.onLoad(name); return f.books[name] || null; },
    saveWorldInfo: async (name, data) => {
      f.books[name] = copy(data);
      f.saves.push(name);
      if (!f.failDisk) f.disk[name] = copy(data);
      if (f.onSave) await f.onSave(name);
    },
    readSavedWorldBook: async name => { if (f.onDiskRead) await f.onDiskRead(name); return copy(f.disk[name]); },
    readSavedCharacter: async avatar => copy(f.characters.find(character => character.avatar === avatar)),
    updateWorldInfoSettings: (_settings, names) => { f.globals = [...names]; },
    getWorldInfoSettings: () => ({}),
    updateWorldInfoList: async () => {},
    writeVerifiedExtensionField: async (id, key, data) => {
      f.characters[id].data.extensions[key] = copy(data);
      f.writes.push(id);
    },
    charSetAuxWorlds() {},
    notify: (type, message) => f.messages.push({ type, message }),
    scheduleCharacterBindingRender() {}, scheduleCharacterBindingApply() {},
    requestBindingName: (_title, defaultName) => { f.defaultName = defaultName; return new Promise(resolve => { f.confirm = resolve; }); },
    requestUpdateBindingConfirmation: (_title, message) => { f.confirmation = message; return new Promise(resolve => { f.confirm = resolve; }); },
  });
  vm.runInContext(functions, sandbox);
  const capture = async name => ({ ...copy(await sandbox.captureWorldBookBinding(name, { includeData: false })), referenceOnly: true });
  const save = async binding => sandbox.saveCurrentCharacterBindings({ worldBooks: { starredId: binding.id, items: [binding] } });
  return { f, sandbox, capture, save };
}

async function dialog(f) {
  for (let i = 0; i < 25 && !f.confirm; i++) await Promise.resolve();
  assert.equal(typeof f.confirm, 'function');
}

test('two cards restore four/five enabled entries from one shared book while keeping its latest contents', async () => {
  const { f, sandbox, capture, save } = fixture();
  const first = await capture('Four');
  assert.equal(await save(first), true);
  f.characterId = 1;
  f.books.Shared = makeBook(5);
  f.disk.Shared = copy(f.books.Shared);
  const second = await capture('Five');
  assert.equal(await save(second), true);
  const stored = f.characters[0].data.extensions.tavernAssetClassifier.worldBooks.items[0].books[0];
  assert.deepEqual(Object.keys(stored), ['name', 'entryStates']);
  assert.deepEqual(Object.keys(stored.entryStates[0]), ['uid', 'name', 'enabled']);
  assert.deepEqual(stored.entryStates.map(entry => entry.enabled), [true, true, true, true, false, false]);

  // Content and every setting other than enable switches can change after binding.
  f.books.Shared.entries[0].content = 'LATEST edited text';
  f.books.Shared.entries[0].key = ['latest keyword'];
  f.books.Shared.entries[0].probability = 37;
  f.books.Shared.entries[0].order = 888;
  f.books.Shared.originalData.entries[0].content = 'LATEST imported text';
  const latest = copy(f.books.Shared);
  for (const id of [0, 1, 0, 1]) {
    f.characterId = id;
    await sandbox.applyStarredCharacterBindings();
    const expected = Object.values(latest.entries).map((_, index) => index >= (id === 0 ? 4 : 5));
    assert.deepEqual(Object.values(f.disk.Shared.entries).map(entry => entry.disable), expected);
    assert.deepEqual(f.disk.Shared.originalData.entries.map(entry => entry.enabled), expected.map(disabled => !disabled));
    const withoutSwitches = book => {
      const value = copy(book);
      Object.values(value.entries).forEach(entry => delete entry.disable);
      value.originalData.entries.forEach(entry => delete entry.enabled);
      return value;
    };
    assert.deepEqual(withoutSwitches(f.disk.Shared), withoutSwitches(latest));
  }
  assert.equal(f.reloads.length, 4, 'The native editor is refreshed after restoring entry switches');
});

test('saving captures entry switches before the naming dialog and stores no entry bodies', async () => {
  const { f, sandbox } = fixture();
  const pending = sandbox.saveWorldBookBinding();
  await dialog(f);
  f.books.Shared = makeBook(5);
  f.confirm('Saved four');
  await pending;
  const saved = f.characters[0].data.extensions.tavernAssetClassifier.worldBooks.items[0];
  assert.equal(saved.name, 'Saved four');
  assert.equal(saved.books[0].entryStates.filter(entry => entry.enabled).length, 4);
  assert.equal(JSON.stringify(saved).includes('Original content'), false);
});

test('updating a binding records new switches and preserves concurrent binding changes', async () => {
  const { f, sandbox, capture, save } = fixture();
  const first = await capture('Four');
  await save(first);
  f.books.Shared = makeBook(5);
  const pending = sandbox.updateWorldBookBinding(first.id);
  await dialog(f);
  f.books.Shared = makeBook(1);
  f.characters[0].data.extensions.tavernAssetClassifier.worldBooks.starredId = '';
  f.characters[0].data.extensions.tavernAssetClassifier.worldBooks.items.push({ ...first, id: 'another' });
  f.confirm(true);
  await pending;
  const bucket = f.characters[0].data.extensions.tavernAssetClassifier.worldBooks;
  assert.equal(bucket.items[0].books[0].entryStates.filter(entry => entry.enabled).length, 5);
  assert.equal(bucket.items[0].id, first.id);
  assert.equal(bucket.items[0].name, 'Four');
  assert.equal(bucket.starredId, '');
  assert.equal(bucket.items[1].id, 'another');
});

for (const action of ['save', 'update']) {
  for (const outcome of ['cancel', 'switch']) {
    test(`${action} does not write when the dialog is cancelled or the character changes: ${outcome}`, async () => {
      const { f, sandbox, capture, save } = fixture();
      const first = await capture('Existing');
      await save(first);
      f.writes = [];
      const pending = action === 'save' ? sandbox.saveWorldBookBinding() : sandbox.updateWorldBookBinding(first.id);
      await dialog(f);
      if (outcome === 'switch') f.characterId = 1;
      f.confirm(outcome === 'cancel' ? (action === 'save' ? '' : false) : (action === 'save' ? 'New' : true));
      await pending;
      assert.deepEqual(f.writes, []);
    });
  }
}

test('old reference bindings without entry states keep current switches unchanged', async () => {
  const { f, sandbox } = fixture();
  const before = copy(f.books.Shared);
  await sandbox.applyWorldBookBinding({ referenceOnly: true, globalBooks: ['Shared'], books: [{ name: 'Shared' }] }, { automatic: true });
  assert.deepEqual(f.books.Shared, before);
  assert.deepEqual(f.saves, []);
});

test('entry matching supports changed IDs, duplicate or renamed titles and preserves new entries', async () => {
  const { sandbox } = fixture();
  const book = { entries: {
    50: { uid: 50, comment: 'Same', disable: false, content: 'keep-a' },
    51: { uid: 51, comment: 'Same', disable: true, content: 'keep-b' },
    52: { uid: 52, comment: 'Renamed', disable: true },
    90: { uid: 90, comment: 'Reimported', disable: true },
    99: { uid: 99, comment: 'New', disable: false },
  } };
  const patched = sandbox.patchWorldBookEntryStates(book, [
    { uid: '50', name: 'Same', enabled: false },
    { uid: '51', name: 'Same', enabled: true },
    { uid: '52', name: 'Original title', enabled: true },
    { uid: '3', name: 'Reimported', enabled: true },
    { uid: '4', name: 'Deleted', enabled: false },
  ]);
  assert.deepEqual(copy(Object.values(patched.data.entries).map(entry => entry.disable)), [true, false, false, false, false]);
  assert.equal(patched.data.entries[50].content, 'keep-a');
  assert.equal(book.entries[50].disable, false, 'The live cache is not mutated before saving');
});

test('a failed disk write is detected and can be retried even if the host cache already changed', async () => {
  const { f, sandbox, capture } = fixture();
  const binding = await capture('Four');
  f.books.Shared = makeBook(5);
  f.disk.Shared = copy(f.books.Shared);
  f.failDisk = true;
  await assert.rejects(sandbox.applyWorldBookBinding(binding, { automatic: true }), /未确认世界书条目开关已保存/);
  assert.equal(f.books.Shared.entries[4].disable, true);
  assert.equal(f.disk.Shared.entries[4].disable, false);
  f.failDisk = false;
  await sandbox.applyWorldBookBinding(binding, { automatic: true });
  assert.equal(f.disk.Shared.entries[4].disable, true);
  assert.equal(f.saves.length, 2);
});

test('switching character while loading states stops writes to the shared world book', async () => {
  const { f, sandbox, capture } = fixture();
  const binding = await capture('Four');
  f.books.Shared = makeBook(5);
  f.onDiskRead = () => { f.characterId = 1; };
  await assert.rejects(sandbox.applyWorldBookBinding(binding, { automatic: true }), /character changed/);
  assert.deepEqual(f.saves, []);
});

test('edits made during the disk check are retained when saving entry switches', async () => {
  const { f, sandbox, capture } = fixture();
  const binding = await capture('Four');
  f.books.Shared = makeBook(5);
  f.onDiskRead = () => {
    f.books.Shared.entries[2].content = 'Edited during loading';
    f.books.Shared.entries[2].key = ['New keyword'];
  };
  await sandbox.applyWorldBookBinding(binding, { automatic: true });
  assert.equal(f.disk.Shared.entries[4].disable, true);
  assert.equal(f.disk.Shared.entries[2].content, 'Edited during loading');
  assert.deepEqual(f.disk.Shared.entries[2].key, ['New keyword']);
});

test('a character change during one book save prevents applying the old switches to the next book', async () => {
  const { f, sandbox, capture } = fixture();
  f.globals.push('Other');
  f.books.Other = makeBook(4);
  f.disk.Other = copy(f.books.Other);
  const binding = await capture('Two books');
  f.books.Shared = makeBook(5);
  f.books.Other = makeBook(5);
  f.disk.Other = copy(f.books.Other);
  f.onSave = () => { f.characterId = 1; };
  await assert.rejects(sandbox.applyWorldBookBinding(binding, { automatic: true }), /character changed/);
  assert.deepEqual(f.saves, ['Shared']);
  assert.equal(f.disk.Other.entries[4].disable, false);
});

test('updating does not recreate a binding removed while confirmation is open', async () => {
  const { f, sandbox, capture, save } = fixture();
  const binding = await capture('Four');
  await save(binding);
  const pending = sandbox.updateWorldBookBinding(binding.id);
  await dialog(f);
  f.characters[0].data.extensions.tavernAssetClassifier.worldBooks.items = [];
  f.writes = [];
  f.confirm(true);
  await pending;
  assert.deepEqual(f.writes, []);
});

test('transfers keep global entry switches but leave the destination character books alone', async () => {
  const { sandbox, capture } = fixture();
  const binding = await capture('Four');
  binding.characterBooks = { primary: 'Personal', additional: [] };
  binding.books.push({ name: 'Personal', entryStates: [{ uid: '0', name: 'Personal entry', enabled: false }] });
  const transferred = copy(sandbox.getTransferableWorldBookBinding(binding));
  assert.equal(transferred.preserveCharacterBooks, true);
  assert.deepEqual(transferred.books.map(book => book.name), ['Shared']);
  assert.deepEqual(transferred.books[0].entryStates, binding.books[0].entryStates);
  const bucket = { starredId: '', items: [binding] };
  const five = copy(binding);
  five.books[0].entryStates[4].enabled = true;
  assert.equal(sandbox.mergeTransferredBindingBucket('worldBooks', { starredId: '', items: [five] }, bucket), 1,
    'Different switch combinations for the same books are distinct bindings');
});
