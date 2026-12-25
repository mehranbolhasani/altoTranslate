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
  assert.ok(user.content.startsWith('<text>\nbank\n</text>\n'));

  assert.strictEqual((await translate('bank', park)).fromCache, true);
  assert.strictEqual((await translate('bank', 'De bank is dicht.')).fromCache, false);
  assert.strictEqual(worker.requests.length, 2);

  await translate('hallo', 'hallo');
  await translate('woord '.repeat(100), 'Een zin eromheen.');
  worker.requests.slice(2).forEach((r) => assert.ok(!r.messages[0].content.includes('Passage:')));
}

async function testBrokenPersianWordsAreRetried() {
  const { context } = createWorker();
  const flagged = (text, source) => context.hasScriptContamination(text, 'fa', source);
  assert.strictEqual(flagged('بی‌خیال بابا، پاشu بیا', 'Kom op joh'), true);
  assert.strictEqual(flagged('resident گرامی، آب قطع خواهد شد', 'Beste bewoner'), true);
  assert.strictEqual(flagged('با تأخیر افزایشی (exponential backoff)', 'with exponential backoff'), false);
  assert.strictEqual(flagged('همه PDFها پاک شد', 'all PDFs / every PDF is gone'), false);
  assert.strictEqual(flagged('مدیر محصول Notebook LM یه اپ ساخته', 'Notebook LM lead'), false);
  assert.strictEqual(flagged('مدیر محصول NotebookLM یه اپ ساخته', 'Notebook LM lead'), false);
}

async function testPersianStyleRuleIsSentForPersianOnly() {
  const worker = createWorker();
  await worker.call('handleTranslation', { text: 'hello there', targetLanguage: 'fa' });
  await worker.call('handleTranslation', { text: 'hello there', targetLanguage: 'nl' });
  const [fa, nl] = worker.requests.filter((r) => r.model === 'auto').map((r) => r.messages[0].content);
  assert.ok(fa.includes('spoken-style spelling'));
  assert.ok(!nl.includes('spoken-style spelling'));
}

async function testShortParagraphsAreTranslatedTogether() {
  const { context } = createWorker();
  const text = Array.from({ length: 12 }, (_, i) => `${i} ${'word '.repeat(60).trim()}.`).join('\n\n');
  const chunks = context.chunkText(text);
  assert.ok(chunks.length === 3 && chunks.every((c) => c.text.length <= 1500));
  assert.strictEqual(chunks.map((c) => c.text + c.joinAfter).join(''), text);
}

async function testTextTagsAreRemovedFromTheAnswer() {
  const { context } = createWorker();
  assert.strictEqual(context.sanitizeAltoCloudTranslation('<text>\nسلام\n\nخوبی؟\n</text>'), 'سلام\n\nخوبی؟');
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
  await testBrokenPersianWordsAreRetried();
  await testPersianStyleRuleIsSentForPersianOnly();
  await testShortParagraphsAreTranslatedTogether();
  await testTextTagsAreRemovedFromTheAnswer();
  await testPruneDropsExpiredThenOldest();
  await testWordIsSavedWhenStorageIsFull();
  await testCacheStaysBoundedAcrossRestarts();
  console.log('background tests: all passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
