// Lithuanify background script.
// Bridges the content script to the on-device model (Apple's FoundationModels)
// in the native app extension. Everything runs locally unless the reader turns
// on Google Translate (see below).
//
// The content script renders dictionary glosses itself, then sends the words
// that context can improve here, batched by viewport. Results are cached per
// word and sentence in IndexedDB so revisits never touch the model.

const NATIVE_APP_ID = "application.id"; // Safari routes this to the native handler.

// --- On-device model status -------------------------------------------------

const RECHECK_MS = 60 * 1000;
let modelAvailable = null;
let checkedAt = 0;

async function checkModel() {
    if (modelAvailable === true) return true;
    if (modelAvailable === false && Date.now() - checkedAt < RECHECK_MS) return false;
    try {
        const resp = await browser.runtime.sendNativeMessage(NATIVE_APP_ID, { command: "modelStatus" });
        modelAvailable = !!(resp && resp.available);
    } catch (e) {
        modelAvailable = false;
    }
    checkedAt = Date.now();
    return modelAvailable;
}

// --- Gloss cache (IndexedDB) ------------------------------------------------

const DB_NAME = "lithuanify";
const DB_VERSION = 6;
const STORE = "glosses";
const CACHE_MAX = 20000;

const memCache = new Map();
const dirty = new Map();
let dbPromise = null;
let openedDb = null;

function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
        let req;
        try {
            req = indexedDB.open(DB_NAME, DB_VERSION);
        } catch (e) {
            resolve(null);
            return;
        }
        req.onupgradeneeded = () => {
            const db = req.result;
            if (db.objectStoreNames.contains(STORE)) db.deleteObjectStore(STORE);
            const store = db.createObjectStore(STORE, { keyPath: "k" });
            store.createIndex("t", "t");
        };
        req.onsuccess = () => {
            const db = req.result;
            openedDb = db;
            db.onversionchange = () => {
                db.close();
                if (openedDb === db) dbPromise = null;
            };
            dbPromise = Promise.resolve(db);
            resolve(db);
            flushCache();
        };
        req.onblocked = () => resolve(null);
        req.onerror = () => resolve(null); // fall back to memory-only
    });
    return dbPromise;
}

// Look up several keys at once. Returns Map(key -> value) for the hits.
async function cacheGetMany(keys) {
    const hits = new Map();
    const missing = [];
    for (const k of keys) {
        if (memCache.has(k)) hits.set(k, memCache.get(k));
        else missing.push(k);
    }
    if (!missing.length) return hits;

    const db = await openDb();
    if (!db) return hits;
    await transact(db, "readonly", (store) => {
        for (const k of missing) {
            const req = store.get(k);
            req.onsuccess = () => {
                if (req.result) {
                    remember(k, req.result.v);
                    hits.set(k, req.result.v);
                }
            };
        }
    });
    return hits;
}

function transact(db, mode, work) {
    return new Promise((resolve) => {
        let tx;
        try {
            tx = db.transaction(STORE, mode);
            work(tx.objectStore(STORE));
        } catch (e) {
            if (openedDb === db) dbPromise = null;
            resolve(false);
            return;
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
    });
}

function remember(key, value) {
    memCache.delete(key);
    memCache.set(key, value);
    while (memCache.size > CACHE_MAX) {
        const oldest = memCache.keys().next().value;
        memCache.delete(oldest);
        dirty.delete(oldest);
    }
}

function cachePut(key, value) {
    dirty.set(key, value);
    remember(key, value);
}

async function flushCache() {
    if (!dirty.size) return;
    const db = await openDb();
    if (!db) return;
    const entries = [...dirty];
    dirty.clear();
    const now = Date.now();
    const saved = await transact(db, "readwrite", (store) => {
        for (const [k, v] of entries) store.put({ k, v, t: now });
    });
    if (!saved) {
        for (const [k, v] of entries) {
            if (!dirty.has(k) && memCache.has(k)) dirty.set(k, v);
        }
        return;
    }
    evictIfNeeded(db);
}

// Drop the oldest entries once the store grows past CACHE_MAX.
function evictIfNeeded(db) {
    transact(db, "readwrite", (store) => {
        const countReq = store.count();
        countReq.onsuccess = () => {
            let excess = countReq.result - CACHE_MAX;
            if (excess <= 0) return;
            store.index("t").openCursor().onsuccess = (event) => {
                const cursor = event.target.result;
                if (!cursor || excess <= 0) return;
                memCache.delete(cursor.value.k);
                cursor.delete();
                excess--;
                cursor.continue();
            };
        };
    });
}

// One-time cleanup of the old storage.local caches (old format, and the
// removed cloud path's word cache).
browser.storage.local.remove(["glossCache", "translationCache"]).catch(() => {});

// --- Gloss requests ---------------------------------------------------------

// blocks: [{ text, words: [lowercased words], hints?: [{ lemma, options, keep? } | null] }]
// `keep` marks a word with one dictionary meaning: only a translation of the
// sentence can correct it, so without one it is not sent to the model.
// Answers are cached per word and the sentence it is in.
const keyOf = (sentence, word) => sentence + "\u0001" + word;

// Abbreviations whose full stop does not end a sentence (1990 m. kovo 11 d.).
// A single letter never does. content.js has the same rule; keep them in step.
const ABBREVIATIONS = new Set(["pr", "tūkst", "mln", "mlrd", "žr", "pvz", "kt", "pan", "vad", "nr", "šv", "dr", "prof", "doc", "gen", "kun", "vysk", "pav", "psl", "angl", "lot", "vok", "rus", "lenk", "pranc", "liet", "red", "sud", "val", "min", "proc", "vnt", "apsk", "sav", "raj", "mst", "gyv"]);
const SENTENCE_END_RE = /[!?;\n]+|\.+(?=(?:\[\d+\])*(?:\s+["„“(]?[\p{Lu}\d]|\s*$))/gu;

function splitSentences(text) {
    const sentences = [];
    let start = 0;
    for (const end of text.matchAll(SENTENCE_END_RE)) {
        const before = /(\p{L}+)$/u.exec(text.slice(start, end.index));
        const at = end.index + end[0].length;
        const abbreviation = before && (before[1].length === 1 || ABBREVIATIONS.has(before[1].toLowerCase()));
        if (end[0] === "." && abbreviation && at < text.trimEnd().length) continue;
        sentences.push(text.slice(start, at));
        start = at;
    }
    if (text.slice(start).trim()) sentences.push(text.slice(start));
    return sentences.length ? sentences : [text];
}

function sentenceOf(text, word) {
    const lower = word.toLowerCase();
    const first = lower.split(" ")[0];
    const sentences = splitSentences(text);
    const found = sentences.find((sentence) =>
        (sentence.toLowerCase().match(/\p{L}+/gu) || []).includes(first));
    return (found || text).trim();
}

// --- Google Translate (opt-in) -----------------------------------------------
// Off by default. When the reader turns it on and gives an API key in the
// popup, Google's English sentence decides the meanings:
//   1. "translate": a dictionary meaning that is in the English sentence is
//      settled at once. A word the dictionary lacks is translated on its own, so
//      it always shows something.
//   2. "gloss": the model finds the words still open in the English sentence.
// Only the sentences on screen, and the words in them that the dictionary
// lacks, go to Google. After any error the page goes on with the model alone.

const GOOGLE_URL = "https://translation.googleapis.com/language/translate/v2";

async function googleKey() {
    try {
        const { google, googleKey: key } = await browser.storage.local.get(["google", "googleKey"]);
        return google === true && typeof key === "string" && key.trim() ? key.trim() : null;
    } catch (e) {
        return null;
    }
}

// Returns one English string per text, or null when Google gave none.
async function translateAll(texts, key) {
    try {
        const response = await fetch(GOOGLE_URL, {
            method: "POST",
            // The key goes in a header, so it never shows in a URL or a log of one.
            headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key },
            body: JSON.stringify({ q: texts, source: "lt", target: "en", format: "text" })
        });
        if (!response.ok) {
            console.warn(`[Lithuanify] Google Translate: HTTP ${response.status}`);
            return null;
        }
        const data = await response.json();
        const translations = data && data.data && data.data.translations;
        if (!Array.isArray(translations) || translations.length !== texts.length) return null;
        return translations.map((t) => (t && typeof t.translatedText === "string" ? t.translatedText : ""));
    } catch (e) {
        console.warn("[Lithuanify] Google Translate failed", e);
        return null;
    }
}

// Google takes at most 128 texts in a request.
const GOOGLE_MAX_TEXTS = 100;
const GOOGLE_MAX_CHARS = 10000;

// Google's English is cached like the answers, so a revisit, or a background page
// that Safari restarted, does not pay for a text twice.
const englishKeyOf = (text) => "en\u0002" + text;

// Returns a Map of each text → its English, or null when Google gave no answer.
async function translated(texts, key) {
    const wanted = [...new Set(texts)];
    const cached = await cacheGetMany(wanted.map(englishKeyOf));
    const english = new Map();
    const requests = [];
    let chars = Infinity;
    for (const text of wanted) {
        if (cached.has(englishKeyOf(text))) {
            english.set(text, cached.get(englishKeyOf(text)));
            continue;
        }
        if (chars + text.length > GOOGLE_MAX_CHARS || requests.at(-1).length >= GOOGLE_MAX_TEXTS) {
            requests.push([]);
            chars = 0;
        }
        requests.at(-1).push(text);
        chars += text.length;
    }
    const replies = await Promise.all(requests.map((request) => translateAll(request, key)));
    replies.forEach((reply, i) => (reply || []).forEach((result, j) => {
        english.set(requests[i][j], result);
        if (result) cachePut(englishKeyOf(requests[i][j]), result);
    }));
    return replies.every(Boolean) ? english : null;
}

const FUNCTION_WORDS = new Set(("a an the and or but if that this these those it its he she they them his her their we us our you your i me my " +
    "who whom whose which what of to in on at by for from with as is are was were be been being am do does did has have had " +
    "not no so than then there one's own").split(" "));
const BE = new Set(["be", "is", "are", "was", "were", "been", "being", "am"]);
const englishWords = (text) => text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) || [];
const onlyFunctionWords = (text) => englishWords(text).every((word) => FUNCTION_WORDS.has(word.toLowerCase()));

// The word and what it may be a form of: names → name, studied → study.
function baseForms(word) {
    const w = word.toLowerCase().replace(/’/g, "'").replace(/'s$/, "");
    if (BE.has(w)) return ["be"];
    const bases = [w];
    if (w.length < 4) return bases;
    if (/i(es|ed)$/.test(w)) bases.push(w.slice(0, -3) + "y");
    for (const ending of ["s", "es", "d", "ed", "ing"]) {
        if (!w.endsWith(ending) || w.length - ending.length < 3) continue;
        const stem = w.slice(0, -ending.length);
        bases.push(stem);
        if (ending === "ing") bases.push(stem + "e");
        if (/([^aeiou])\1$/.test(stem)) bases.push(stem.slice(0, -1));
    }
    return bases;
}

const sameWord = (a, b) => {
    const bases = baseForms(a);
    return baseForms(b).some((base) => bases.includes(base));
};

// `phrase` as the English sentence writes it (name → names), or null when the
// sentence does not have it. The very same words win over another form; when the
// sentence has several other forms (was, am), only the model can tell which.
function findIn(sentence, phrase) {
    const same = (a, b) => a.toLowerCase() === b.toLowerCase();
    const exact = findAll(same, sentence, phrase);
    if (exact.length) return exact[0];
    const forms = findAll(sameWord, sentence, phrase);
    return new Set(forms.map((form) => form.toLowerCase())).size === 1 ? forms[0] : null;
}

function findAll(matches, sentence, phrase) {
    const words = englishWords(sentence);
    const wanted = englishWords(phrase);
    const all = [];
    for (let i = 0; wanted.length && i + wanted.length <= words.length; i++) {
        if (!wanted.every((word, j) => matches(word, words[i + j]))) continue;
        const found = words.slice(i, i + wanted.length);
        // The first word of a sentence has a capital that is not its own.
        if (i === 0 && wanted[0] === wanted[0].toLowerCase()) found[0] = found[0].toLowerCase();
        all.push(found.join(" "));
    }
    return all;
}

const MAX_GLOSS_WORDS = 3;

// Google's meaning of a word on its own, or "" when it gave the word back.
function wordAlone(word, translations) {
    const english = englishWords(translations.get(word) || "").slice(0, MAX_GLOSS_WORDS).join(" ");
    return english.toLowerCase() === word ? "" : english;
}

const optionsOf = (hint) => (hint && Array.isArray(hint.options) ? hint.options : []);
// The dictionary's meaning shows only when it is not approximate: a hint-only
// entry (`hidden`) is no gloss, so it needs a meaning from Google like a word
// with no entry.
const hasGloss = (hint) => !!hint && !hint.hidden;
const textsOf = (asks) => asks.map((ask) => ask.sentence)
    .concat(asks.filter((ask) => !hasGloss(ask.hint)).map((ask) => ask.word));
const translatedKeyOf = (sentence, word) => keyOf(sentence, word) + "\u0001en";

const validBlocks = (blocks) => blocks.filter((b) =>
    b && typeof b.text === "string" && Array.isArray(b.words) && b.words.length);

const asksOf = (block) => block.words.map((word, i) => {
    const sentence = sentenceOf(block.text, word);
    const hint = (Array.isArray(block.hints) && block.hints[i]) || null;
    return { word, sentence, hint, key: translatedKeyOf(sentence, word) };
});

// Settles what the English sentences can settle without the model. Each result
// maps a word to { gloss, done }: a gloss replaces the one on the page ("" keeps
// it), and a word that is not done goes on to the model.
async function handleTranslate(blocks) {
    const key = await googleKey();
    if (!key) return { on: false };
    const asks = new Map(validBlocks(blocks).map((b) => [b, asksOf(b)]));
    const all = [...asks.values()].flat();
    const cached = await cacheGetMany([...new Set(all.map((ask) => ask.key))]);
    const open = all.filter((ask) => !cached.has(ask.key));
    const translations = await translated(textsOf(open), key);
    if (!translations) return { on: false };
    const taken = await readTaken(open);

    const settle = ({ word, sentence, hint, key }) => {
        if (cached.has(key)) return { gloss: cached.get(key), done: true };
        const english = translations.get(sentence) || "";
        const alone = hasGloss(hint) ? "" : wordAlone(word, translations);
        const options = optionsOf(hint);
        let found = [...options, alone].map((meaning) => findIn(english, meaning)).find(Boolean);
        // "97 m." is a year when the English sentence has no metres.
        if (!found && word === "m" && english && !/(?<!\p{L})(k?m|(kilo)?met(re|er)s?)(?!\p{L})/iu.test(english)) found = "year";
        // "and" or "with" that the English sentence words differently is still
        // right. A form of "be" is not: it follows the subject (is, am, was).
        const keep = !!hint && !!hint.keep && options.every(onlyFunctionWords)
            && !options.some((option) => englishWords(option).some((w) => BE.has(w.toLowerCase())));
        if (!found && !keep) return { gloss: alone, done: !english };
        if (found) take(taken, sentence, found);
        cachePut(key, found || "");
        return { gloss: found || "", done: true };
    };
    const results = blocks.map((b) => (asks.has(b)
        ? Object.fromEntries(asks.get(b).map((ask) => [ask.word, settle(ask)])) : {}));
    flushCache();
    return { on: true, results };
}

// The English words that settled words of a sentence took: sentence → words.
// Cached, because the model answers later, maybe to a restarted background page.
const takenKeyOf = (sentence) => "taken\u0002" + sentence;

async function readTaken(asks) {
    const sentences = [...new Set(asks.map((ask) => ask.sentence))];
    const cached = await cacheGetMany(sentences.map(takenKeyOf));
    return new Map(sentences.map((sentence) => [sentence, cached.get(takenKeyOf(sentence)) || []]));
}

function take(taken, sentence, found) {
    taken.set(sentence, taken.get(sentence).concat(englishWords(found).map((w) => w.toLowerCase())));
    cachePut(takenKeyOf(sentence), taken.get(sentence));
}

// The model copies neighbours along ("first inhabitants" for gyventojai). Drops
// the words that other Lithuanian words already took, and small words at the ends.
function withoutNeighbours(found, english, used, word) {
    const count = (list, w) => list.filter((other) => other === w).length;
    const all = englishWords(english).map((w) => w.toLowerCase());
    const words = englishWords(found).filter((w) => {
        const lower = w.toLowerCase();
        return FUNCTION_WORDS.has(lower) || count(used, lower) < count(all, lower);
    });
    const droppable = (w) => FUNCTION_WORDS.has(w.toLowerCase()) && !(w === "not" && word.startsWith("ne"));
    if (words.every((w) => FUNCTION_WORDS.has(w.toLowerCase()))) return words.length === englishWords(found).length ? found : "";
    while (droppable(words[0])) words.shift();
    while (droppable(words.at(-1))) words.pop();
    return words.join(" ");
}

// The model's answer for a word, checked against the English sentence it was
// asked to copy from. "" keeps what the page shows.
function checkedAnswer(answer, { word, sentence, hint }, translations, taken) {
    const english = translations.get(sentence);
    const alone = hasGloss(hint) ? "" : wordAlone(word, translations);
    const copied = findIn(english, answer);
    const found = copied && withoutNeighbours(copied, english, taken.get(sentence), word);
    if (!found) return alone;
    const expected = [...optionsOf(hint), alone].filter(Boolean);
    if (onlyFunctionWords(found) && expected.length && !expected.some(onlyFunctionWords)) return alone;
    return found;
}

const PAUSE_MS = 60 * 1000;
let pausedUntil = 0;

const pausedReply = (blocks) => ({
    available: true,
    paused: true,
    retryInMs: Math.max(pausedUntil - Date.now(), 0),
    results: blocks.map(() => null)
});

// What to ask the model: a list of { request, asks, blocks }. With Google's
// translations each request is one sentence and its English, whichever blocks
// its words are in; without them it is a block.
function modelRequests(asksFor, cached, translations) {
    const need = new Map();
    for (const [b, all] of asksFor) {
        const missing = all.filter((ask) => !cached.has(ask.key));
        if (!missing.length) continue;
        if (translations) {
            for (const ask of missing) {
                const entry = need.get(ask.sentence) || { asks: [], blocks: [] };
                if (!entry.asks.some((other) => other.word === ask.word)) entry.asks.push(ask);
                if (!entry.blocks.includes(b)) entry.blocks.push(b);
                need.set(ask.sentence, entry);
            }
            continue;
        }
        const request = { text: b.text, words: missing.map((ask) => ask.word) };
        if (Array.isArray(b.hints)) request.hints = missing.map((ask) => ask.hint);
        const signature = JSON.stringify(request);
        const entry = need.get(signature) || { request, asks: missing, blocks: [] };
        entry.blocks.push(b);
        need.set(signature, entry);
    }
    return [...need].map(([sentence, entry]) => (entry.request ? entry : {
        ...entry, request: { text: sentence, words: entry.asks.map((ask) => ask.word), translation: translations.get(sentence) }
    }));
}

async function handleGloss(blocks) {
    const valid = validBlocks(blocks);
    const asksFor = new Map(valid.map((b) => [b, asksOf(b)]));
    const all = [...asksFor.values()].flat();
    const googleApiKey = await googleKey();
    let cached = googleApiKey ? await cacheGetMany([...new Set(all.map((ask) => ask.key))]) : new Map();
    const open = all.filter((ask) => !cached.has(ask.key));
    let translations = googleApiKey ? await translated(textsOf(open), googleApiKey) : null;
    if (translations && !open.every((ask) => translations.get(ask.sentence))) translations = null;
    const taken = translations ? await readTaken(open) : null;
    if (!translations) {
        for (const [b, asks] of asksFor) {
            asksFor.set(b, asks.filter((ask) => !(ask.hint && ask.hint.keep))
                .map((ask) => ({ ...ask, key: keyOf(ask.sentence, ask.word) })));
        }
        cached = await cacheGetMany([...new Set([...asksFor.values()].flat().map((ask) => ask.key))]);
    }
    const entries = modelRequests(asksFor, cached, translations);

    const failed = new Set();
    if (entries.length && Date.now() < pausedUntil) return pausedReply(blocks);
    if (entries.length) {
        let resp = null;
        try {
            resp = await browser.runtime.sendNativeMessage(NATIVE_APP_ID, {
                command: "gloss",
                blocks: entries.map((e) => e.request)
            });
        } catch (e) {
            resp = null;
        }

        if (resp && resp.available === false) {
            modelAvailable = false;
            checkedAt = Date.now();
            return { available: false, results: [] };
        }
        if (resp && Array.isArray(resp.results)) {
            const ok = Array.isArray(resp.ok) ? resp.ok : [];
            entries.forEach((e, i) => {
                if (ok[i] === false) {
                    e.blocks.forEach((b) => failed.add(b));
                    return;
                }
                const glosses = Array.isArray(resp.results[i]) ? resp.results[i] : [];
                e.asks.forEach((ask, j) => {
                    const answer = typeof glosses[j] === "string" ? glosses[j] : "";
                    const value = translations ? checkedAnswer(answer, ask, translations, taken) : answer;
                    cached.set(ask.key, value);
                    // A word left with no meaning at all is asked again next time.
                    if (value || hasGloss(ask.hint)) cachePut(ask.key, value);
                });
            });
            flushCache();
            if (resp.rateLimited) {
                pausedUntil = Date.now() + PAUSE_MS;
                return pausedReply(blocks);
            }
        } else {
            entries.forEach((e) => e.blocks.forEach((b) => failed.add(b)));
        }
    }

    return {
        available: true,
        results: blocks.map((b) => {
            if (!asksFor.has(b)) return {};
            if (failed.has(b)) return null;
            return Object.fromEntries(asksFor.get(b).map((ask) => [ask.word, cached.get(ask.key) ?? ""]));
        })
    };
}

const DIACRITICS = { "ą": "a", "č": "c", "ę": "e", "ė": "e", "į": "i", "š": "s", "ų": "u", "ū": "u", "ž": "z" };
const MARKED = /[ąčęėįšųūž]/;
const foldWord = (word) => word.replace(/[ąčęėįšųūž]/g, (c) => DIACRITICS[c]);
let dictionaryPromise = null;

const MAX_OPTIONS = 4;

function merge(a, b) {
    if (a === b) return a;
    return {
        m: [...new Set([...a.m, ...b.m])].slice(0, MAX_OPTIONS),
        l: a.l === b.l ? a.l : null,
        ne: a.ne && b.ne,
        r: a.r && b.r ? Math.min(a.r, b.r) : a.r || b.r
    };
}

// The dictionary stays in memory as the bytes of its file. An index over them
// is all that a load builds: a hash table of where each lemma and form starts,
// keyed by the word without its marks. A lookup reads the lines it needs, so
// waking the background page doesn't cost an object for each of 460,000 forms.
const TAB = 9, NEWLINE = 10, SPACE = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Code point → its plain letter, for the marked letters. In UTF-8 each is two
// bytes, the first 0xC4 or 0xC5.
const PLAIN = new Uint8Array(0x180);
for (const [marked, plain] of Object.entries(DIACRITICS)) PLAIN[marked.charCodeAt(0)] = plain.charCodeAt(0);

// The plain letter of the marked letter at `at`, or 0 when there is none.
const plainAt = (bytes, at) => ((bytes[at] & 0xFE) === 0xC4 ? PLAIN[((bytes[at] & 0x1F) << 6) | (bytes[at + 1] & 0x3F)] : 0);

const HASH_SEED = 0x811C9DC5; // FNV-1a
const hashByte = (hash, byte) => Math.imul(hash ^ byte, 0x01000193);
const firstSlot = (hash, slots) => (hash ^ (hash >>> 15)) & (slots.length - 1);

function parseDictionary(buffer) {
    const bytes = new Uint8Array(buffer);
    let separators = 1;
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === SPACE || bytes[i] === TAB || bytes[i] === NEWLINE) separators++;
    }
    // At least a third of the slots stay empty, so a search soon ends. A slot
    // holds a word's offset × 2, plus 1 for a form; 0 is empty (no word is at
    // offset 0, where the first line's meanings are).
    let slotCount = 2;
    while (slotCount < separators * 1.5) slotCount *= 2;
    const slots = new Uint32Array(slotCount);
    let size = 0;
    // Columns: meanings, lemma, forms, ne, rank.
    let column = 0, start = 0, hash = HASH_SEED;
    for (let i = 0; i <= bytes.length; i++) {
        const byte = i < bytes.length ? bytes[i] : NEWLINE;
        if (byte === TAB || byte === NEWLINE || (byte === SPACE && column === 2)) {
            if (i > start && (column === 1 || column === 2)) {
                let slot = firstSlot(hash, slots);
                while (slots[slot]) slot = (slot + 1) & (slotCount - 1);
                slots[slot] = start * 2 + (column - 1);
                size++;
            }
            if (byte === TAB) column++;
            if (byte === NEWLINE) column = 0;
            start = i + 1;
            hash = HASH_SEED;
        } else if (column === 1 || column === 2) {
            const plain = plainAt(bytes, i);
            hash = hashByte(hash, plain || byte);
            if (plain) i++;
        }
    }
    return { bytes, slots, size };
}

// Where the word at `start` ends, if without its marks it is `plain`; else -1.
function endOfMatch(bytes, start, isForm, plain) {
    let at = start;
    for (const byte of plain) {
        const letter = plainAt(bytes, at);
        if ((letter || bytes[at]) !== byte) return -1;
        at += letter ? 2 : 1;
    }
    const after = bytes[at];
    const ends = at >= bytes.length || after === TAB || after === NEWLINE || (isForm && after === SPACE);
    return ends ? at : -1;
}

function readEntry(bytes, wordStart) {
    const start = bytes.lastIndexOf(NEWLINE, wordStart) + 1;
    const end = bytes.indexOf(NEWLINE, wordStart);
    const text = (from, to) => decoder.decode(bytes.subarray(from, to));
    const lineEnd = end < 0 ? bytes.length : end;
    const nextTab = (from) => {
        const tab = bytes.indexOf(TAB, from);
        return tab < 0 || tab > lineEnd ? lineEnd : tab;
    };
    const glossesEnd = nextTab(start);
    const lemmaEnd = nextTab(glossesEnd + 1);
    const formsEnd = nextTab(lemmaEnd + 1);
    const [ne, rank] = text(formsEnd + 1, lineEnd).split("\t");
    return {
        m: text(start, glossesEnd).split("|"), l: text(glossesEnd + 1, lemmaEnd), ne: ne === "ne", r: Number(rank) || 0
    };
}

function entryOf({ bytes, slots }, word) {
    const plain = encoder.encode(foldWord(word));
    const found = [];
    for (let slot = firstSlot(plain.reduce(hashByte, HASH_SEED), slots); slots[slot]; slot = (slot + 1) & (slots.length - 1)) {
        const isForm = slots[slot] % 2 === 1;
        const start = (slots[slot] - isForm) / 2;
        const end = endOfMatch(bytes, start, isForm, plain);
        if (end >= 0) found.push({ start, isForm, spelling: decoder.decode(bytes.subarray(start, end)) });
    }
    // Meanings merge in this order: lemmas first, then forms, each in file order.
    found.sort((a, b) => a.isForm - b.isForm || a.start - b.start);
    const read = (matches) => matches.map(({ start }) => readEntry(bytes, start)).reduce(merge);
    // A spelling that is a lemma is never read as a form of another lemma.
    const meaning = (spelling) => {
        const same = found.filter((match) => match.spelling === spelling);
        return read(same[0].isForm ? same : same.filter((match) => !match.isForm));
    };
    const spellings = [...new Set(found.map((match) => match.spelling))];
    if (spellings.includes(word)) return meaning(word);
    // Typed without marks, a word stands for every marked spelling of it.
    if (MARKED.test(word) || !spellings.length) return null;
    return spellings.map(meaning).reduce(merge);
}

function loadDictionary() {
    if (!dictionaryPromise) {
        dictionaryPromise = fetch(browser.runtime.getURL("dictionary/lt-en.tsv"))
            .then((response) => (response.ok ? response.arrayBuffer() : new ArrayBuffer(0)))
            .then(parseDictionary)
            .catch(() => parseDictionary(new ArrayBuffer(0)))
            .then((meanings) => {
                if (meanings.size === 0) dictionaryPromise = null;
                return meanings;
            });
    }
    return dictionaryPromise;
}

const NEGATIONS = ["nebe", "ne"];

// Verb prefixes, longest first (Hunspell lt_LT's PFX flags a–l). Wiktionary
// lacks many prefixed verbs (sukurti, užimti) whose plain verb it has
// (kurti, imti). The plain verb's meaning is close but not exact, so it is
// marked approximate for the model to confirm or replace.
const VERB_PREFIXES = ["api", "ati", "par", "per", "pra", "pri", "ap", "at", "iš", "nu", "pa", "su", "už", "į"];
const MIN_STEM = 3;

// Only a word that Hunspell lets take ne- (a verb or adjective form) is
// split, so a noun that happens to start like a prefix is left alone.
function prefixedMeaning(meanings, word) {
    for (const prefix of VERB_PREFIXES) {
        if (!word.startsWith(prefix) || word.length < prefix.length + MIN_STEM) continue;
        const base = entryOf(meanings, word.slice(prefix.length));
        // `from` names the plain verb, for the word card: "the meaning of važiuoti".
        if (base && base.ne) return { m: base.m, l: base.l && prefix + base.l, r: 0, approx: true, from: base.l };
    }
    return null;
}

// A reflexive verb puts -si- after its prefix or after ne-: pa-si-kalbėti,
// ne-si-jaudink. Its meaning can drift far from the plain verb (susitikti
// "meet", tikti "suit"), so the plain verb's meaning is a hint for the
// model only: `hintOnly` entries never show as a gloss on their own.
const REFLEXIVE_PREFIXES = [...VERB_PREFIXES.filter((p) => p !== "api" && p !== "ati").map((p) => p + "si"), "nesi"];

function reflexiveMeaning(meanings, word) {
    for (const prefix of REFLEXIVE_PREFIXES) {
        if (!word.startsWith(prefix) || word.length < prefix.length + MIN_STEM) continue;
        const base = entryOf(meanings, word.slice(prefix.length));
        if (!base || !base.ne) continue;
        const hint = { m: base.m, r: 0, approx: true, from: base.l, hintOnly: true };
        if (prefix === "nesi") return negated({ ...hint, l: base.l && base.l + "s" });
        return { ...hint, l: base.l && prefix + base.l };
    }
    return null;
}

const NEGATED_IS = { is: "is not", "there is": "there is no" };
const negated = (entry) => ({
    ...entry, m: entry.m.map((meaning) => NEGATED_IS[meaning] || "not " + meaning)
});

// ne- merges with the forms of būti that start with a vowel: ne + esu is
// nesu, ne + yra is nėra. These come before any other lookup: spelled
// without its marks, nesu would otherwise read as nešu ("I carry").
const NEGATED_BE = new Map(Object.entries({ nesu: "esu", nesi: "esi", nesame: "esame", nesate: "esate", nesam: "esam", nesat: "esat", nėra: "yra" }));

function meaningOf(meanings, word) {
    if (NEGATED_BE.has(word)) {
        const be = entryOf(meanings, NEGATED_BE.get(word));
        if (be) return negated({ m: be.m, l: be.l || "būti", r: 0 });
    }
    const entry = entryOf(meanings, word);
    if (entry) return { m: entry.m, l: entry.l, r: entry.r };
    for (const prefix of NEGATIONS) {
        if (!word.startsWith(prefix) || word.length <= prefix.length + 2) continue;
        const rest = word.slice(prefix.length);
        const base = entryOf(meanings, rest);
        const prefixed = prefixedMeaning(meanings, rest);
        // Hunspell makes most prefixed verbs (suprasti) from the plain verb, so
        // only the plain verb carries ne; a prefixed verb takes ne all the same.
        if (base && (base.ne || prefixed)) return negated({ m: base.m, l: base.l, r: 0 });
        if (!base && prefixed) return negated(prefixed);
    }
    return prefixedMeaning(meanings, word) || reflexiveMeaning(meanings, word);
}

async function handleLookup(words) {
    const meanings = await loadDictionary();
    const found = {};
    for (const word of words) {
        if (typeof word !== "string") continue;
        const lower = word.toLowerCase();
        const entry = meaningOf(meanings, lower);
        if (entry) found[word] = entry;
    }
    return found;
}

// --- Message routing --------------------------------------------------------

browser.runtime.onMessage.addListener((request) => {
    if (!request) return;
    if (request.command === "modelStatus") {
        return checkModel().then((available) => ({ available }));
    }
    if (request.command === "lookup" && Array.isArray(request.words)) {
        return handleLookup(request.words);
    }
    if (request.command === "translate" && Array.isArray(request.blocks)) {
        return handleTranslate(request.blocks);
    }
    if (request.command === "gloss" && Array.isArray(request.blocks)) {
        return handleGloss(request.blocks);
    }
});
