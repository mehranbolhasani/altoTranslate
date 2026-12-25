// Loads the real service worker (with its importScripts files) in a vm and
// drives it through a fake chrome API.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const BACKGROUND_DIR = path.join(__dirname, '..', 'background');
const DAY = 24 * 60 * 60 * 1000;

function createWorker({ quota = 10 * 1024 * 1024, local = {} } = {}) {
  const store = { ...local };
  const requests = [];
  const bytes = (obj) =>
    Object.entries(obj).reduce((n, [k, v]) => n + Buffer.byteLength(k + JSON.stringify(v)), 0);
  const pick = (source, keys) => {
    if (keys == null) return { ...source };
    if (typeof keys === 'string') keys = [keys];
    if (!Array.isArray(keys)) return { ...keys, ...source };
    return Object.fromEntries(keys.filter((k) => k in source).map((k) => [k, source[k]]));
  };
  const event = { addListener() {} };
  const chrome = {
    action: { onClicked: event },
    commands: { onCommand: event },
    tabs: { onCreated: event },
    runtime: { onInstalled: event, onStartup: event, onMessage: event },
    storage: {
      sync: { get: async (keys) => pick({}, keys), set: async () => {} },
      local: {
        get: async (keys) => structuredClone(pick(store, keys)),
        set: async (items) => {
          if (bytes({ ...store, ...items }) > quota) throw new Error('quota exceeded');
          Object.assign(store, structuredClone(items));
        },
        remove: async (keys) => [].concat(keys).forEach((k) => delete store[k]),
        getBytesInUse: async () => bytes(store)
      }
    }
  };
  const context = vm.createContext({
    chrome,
    crypto: globalThis.crypto,
    TextEncoder,
    setTimeout,
    console: { log() {}, warn() {}, error() {} },
    fetch: async (url, options) => {
      requests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    }
  });
  const load = (file) =>
    vm.runInContext(fs.readFileSync(path.resolve(BACKGROUND_DIR, file), 'utf8'), context, { filename: file });
  context.importScripts = (...files) => files.forEach(load);
  load('background.js');

  const call = (handler, request) =>
    new Promise((resolve) => context[handler](request, resolve));
  return { context, store, requests, call, bytes: () => bytes(store) };
}

const cached = (timestamp, size) => ({ timestamp, result: { success: true, translatedText: 'a'.repeat(size) } });
const cacheKeys = (store) => Object.keys(store).filter((k) => k.startsWith('translation_cache_'));

async function testContextIsSentAndCachedPerSentence() {
  const worker = createWorker();
  const translate = (text, contextSnippet) =>
    worker.call('handleTranslation', { text, targetLanguage: 'en', contextSnippet });
  const park = 'Ik zat op de "bank" in het park.';

  await translate('bank', park);
  const [system, user] = worker.requests[0].messages;
  assert.ok(system.content.endsWith(`Passage: ${JSON.stringify(park)}`));
  assert.strictEqual(user.content, 'bank');

  assert.strictEqual((await translate('bank', park)).fromCache, true);
  assert.strictEqual((await translate('bank', 'De bank is dicht.')).fromCache, false);
  assert.strictEqual(worker.requests.length, 2);

  await translate('hallo', 'hallo');
  await translate('woord '.repeat(100), 'Een zin eromheen.');
  worker.requests.slice(2).forEach((r) => assert.ok(!r.messages[0].content.includes('Passage:')));
}

async function testPruneDropsExpiredThenOldest() {
  const now = Date.now();
  const worker = createWorker({
    local: {
      altoVocabulary: [{ id: '1', original: 'bank', translation: 'bench' }],
      translation_cache_expired: cached(now - 8 * DAY, 10),
      translation_cache_old: cached(now - 3 * DAY, 4000),
      translation_cache_new: cached(now - DAY, 4000)
    }
  });
  await worker.context.pruneTranslationCache();
  assert.deepStrictEqual(cacheKeys(worker.store).sort(), ['translation_cache_new', 'translation_cache_old']);
  await worker.context.pruneTranslationCache(6000);
  assert.deepStrictEqual(cacheKeys(worker.store), ['translation_cache_new']);
  assert.strictEqual(worker.store.altoVocabulary.length, 1);
}

async function testWordIsSavedWhenStorageIsFull() {
  const local = {};
  for (let i = 0; i < 20; i++) local[`translation_cache_${i}`] = cached(Date.now() - i, 500000);
  const worker = createWorker({ local });
  const free = 10 * 1024 * 1024 - worker.bytes();
  const res = await worker.call('handleSaveVocabularyEntry', {
    entry: { original: 'fiets', translation: 'b'.repeat(free) }
  });
  assert.strictEqual(res.success, true);
  assert.ok(res.entry.id);
  assert.strictEqual(worker.store.altoVocabulary[0].original, 'fiets');
  assert.ok(cacheKeys(worker.store).length > 0);
}

async function testCacheStaysBoundedAcrossRestarts() {
  let local = {};
  for (let i = 0; i < 30; i++) {
    const worker = createWorker({ local }); // empty memory, as after a worker restart
    await worker.context.setCachedTranslation(`translation_cache_${i}`, { translatedText: 'a'.repeat(500000) });
    assert.ok(worker.bytes() <= 8 * 1024 * 1024);
    assert.ok(`translation_cache_${i}` in worker.store);
    local = worker.store;
  }
}

(async () => {
  await testContextIsSentAndCachedPerSentence();
  await testPruneDropsExpiredThenOldest();
  await testWordIsSavedWhenStorageIsFull();
  await testCacheStaysBoundedAcrossRestarts();
  console.log('background tests: all passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
