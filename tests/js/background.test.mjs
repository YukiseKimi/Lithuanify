import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { loadBackground } from './harness.mjs'

const reply = (message) => ({
  available: true,
  results: message.blocks.map((b) => b.words.map((w) => 'G:' + w)),
  ok: message.blocks.map(() => true)
})

const deleteDatabase = () => new Promise((resolve) => {
  const request = indexedDB.deleteDatabase('lithuanify')
  request.onsuccess = request.onerror = request.onblocked = resolve
})

const opened = []

const load = (options) => {
  const bg = loadBackground(options)
  opened.push(bg)
  return bg
}

beforeEach(deleteDatabase)
afterEach(async () => {
  await Promise.all(opened.splice(0).map((bg) => bg.close()))
})

test('the same text with other words asks the model again', async () => {
  const bg = load({ native: reply })
  await bg.gloss([{ text: 'Vilniaus senamiestis.', words: ['vilniaus'] }])
  const other = await bg.gloss([{ text: 'Vilniaus senamiestis.', words: ['senamiestis'] }])

  assert.deepEqual(other.results, [{ senamiestis: 'G:senamiestis' }])
  assert.equal(bg.nativeCalls.length, 2)
})

test('a block whose model call failed comes back as null and is not cached', async () => {
  const bg = load({
    native: (message, call) => ({
      available: true,
      results: message.blocks.map((b) => b.words.map((w) => 'G:' + w)),
      ok: message.blocks.map((_, i) => !(call === 1 && i === 1))
    })
  })
  const blocks = [{ text: 'Aš skaitau.', words: ['skaitau'] }, { text: 'Karas tęsiasi.', words: ['karas'] }]

  const first = await bg.gloss(blocks)
  assert.deepEqual(first.results, [{ skaitau: 'G:skaitau' }, null])

  const second = await bg.gloss(blocks)
  assert.deepEqual(second.results, [{ skaitau: 'G:skaitau' }, { karas: 'G:karas' }])
  assert.deepEqual(bg.nativeCalls[1].blocks, [{ text: 'Karas tęsiasi.', words: ['karas'] }])
})

test('a lost native reply marks every block as failed', async () => {
  const bg = load({ native: () => { throw new Error('host gone') } })
  const result = await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }])
  assert.deepEqual(result.results, [null])
})

test('an old open cache version does not hang a request', async () => {
  const old = await new Promise((resolve) => {
    const request = indexedDB.open('lithuanify', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('glosses', { keyPath: 'k' })
    request.onsuccess = () => resolve(request.result)
  })
  try {
    const bg = load({ native: reply })
    const result = await bg.gloss([{ text: 'Labas pasauli.', words: ['pasauli'] }])
    assert.deepEqual(result.results, [{ pasauli: 'G:pasauli' }])
  } finally {
    old.close()
  }
})

test('the model being off is reported to the page', async () => {
  const bg = load({ native: () => ({ available: false, results: [] }) })
  const result = await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }])
  assert.deepEqual(result, { available: false, results: [] })
})

test('with site storage blocked, the oldest answer is dropped at 20000 and the newest is kept', async () => {
  const blocked = { open() { throw new Error('blocked') } }
  const bg = load({ native: reply, idb: blocked })
  const blocks = Array.from({ length: 20001 }, (_, i) => ({ text: `Sakinys ${i}.`, words: ['sakinys'] }))

  await bg.gloss(blocks)

  // Answers that wait to be saved are never seen from outside, so their bound is read directly.
  assert.equal(bg.state('dirty.size'), 20000)
  await bg.gloss([blocks[1], blocks[20000]])
  assert.equal(bg.nativeCalls.length, 1)
  await bg.gloss([blocks[0]])
  assert.deepEqual(bg.nativeCalls[1].blocks, [blocks[0]])
})

test('a save on a closed cache connection keeps its entries for the next save', async () => {
  const bg = load({
    native: (message, call) => {
      if (call === 2) bg.dropCache()
      return reply(message)
    }
  })
  await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }])

  const result = await bg.gloss([{ text: 'Karas tęsiasi.', words: ['karas'] }])
  assert.deepEqual(result.results, [{ karas: 'G:karas' }])
  await bg.gloss([{ text: 'Tu rašai.', words: ['rašai'] }])
  await bg.close()

  const fresh = load({ native: reply })
  await fresh.gloss([{ text: 'Karas tęsiasi.', words: ['karas'] }])
  assert.equal(fresh.nativeCalls.length, 0)
})

const firsts = (found) => Object.fromEntries(Object.entries(found).map(([word, entry]) => [word, entry.m.join('|')]))

const sample = [
  'book\tknyga\tknygoje knygos knygą',
  'read\tskaityti\tskaitau skaito skaičiau\tne',
  'number\tskaičius\tskaičiaus skaičiau',
  'fire\tgaisras\tgaisro',
  'of the book\tknygos\t',
  'news\tžinia\tžinios',
  'common\tbendras\tbendro\tne',
  'cash register\tkasa\tkasos',
  'braid\tkasa\tkasų',
  ''
].join('\n')

test('a lookup finds the meaning of a lemma, an inflected form and a spelling without diacritics', async () => {
  const bg = load({ dictionary: sample })
  const found = firsts(await bg.lookup(['Knygoje', 'skaitau', 'knyga', 'zinios', 'nežinomas']))
  assert.deepEqual(found, { Knygoje: 'book', skaitau: 'read', knyga: 'book', zinios: 'news' })
})

test('a headword wins over the same spelling as a form of another word', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(firsts(await bg.lookup(['knygos'])), { knygos: 'of the book' })
})

test('the dictionary file is read once for many lookups', async () => {
  const bg = load({ dictionary: sample })
  await Promise.all([bg.lookup(['knyga']), bg.lookup(['gaisro'])])
  await bg.lookup(['skaito'])
  assert.deepEqual(bg.fetches, ['safari-web-extension://lithuanify/dictionary/lt-en.tsv'])
})

test('a missing dictionary file gives no meanings and no error', async () => {
  const bg = load({ dictionary: null })
  assert.deepEqual(firsts(await bg.lookup(['knyga'])), {})
})

test('a negated word gets "not" before the meaning of the word after ne or nebe', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(firsts(await bg.lookup(['neskaitau', 'nebeskaito'])), { neskaitau: 'not read', nebeskaito: 'not read' })
})

test('ne is read as "not" only before a word that Hunspell lets take it', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(firsts(await bg.lookup(['nežinios', 'negaisro'])), {})
})

test('a form of two lemmas gets the meanings of both, for the model to pick', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(firsts(await bg.lookup(['skaičiau', 'skaičiaus', 'skaito'])), { skaičiau: 'read|number', skaičiaus: 'number', skaito: 'read' })
})

test('a dictionary file that failed to load is read again on the next lookup', async () => {
  const bg = load({ dictionary: sample, fetchFailures: 1 })
  assert.deepEqual(firsts(await bg.lookup(['knyga'])), {})
  assert.deepEqual(firsts(await bg.lookup(['knyga'])), { knyga: 'book' })
})

test('a verb with a prefix the dictionary lacks gets the meaning of the verb without it, marked approximate', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(await bg.lookup(['perskaito', 'paskaitau']), {
    perskaito: { m: ['read'], l: 'perskaityti', r: 0, approx: true, from: 'skaityti' },
    paskaitau: { m: ['read'], l: 'paskaityti', r: 0, approx: true, from: 'skaityti' }
  })
})

test('a prefix is taken off only a word that Hunspell lets take ne, so nouns are not split', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(firsts(await bg.lookup(['pagaisro', 'sužinia'])), {})
})

test('ne or a verb prefix is not taken off when what is left is too short to tell', async () => {
  const bg = load({ dictionary: 'eat\tėsti\tės\tne\n' })
  assert.deepEqual(firsts(await bg.lookup(['ės', 'neės', 'paės'])), { ės: 'eat' })
})

test('a negated verb with a prefix gets "not" before the meaning of the verb', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(await bg.lookup(['neperskaito']), {
    neperskaito: { m: ['not read'], l: 'perskaityti', r: 0, approx: true, from: 'skaityti' }
  })
})

test('a negated verb the dictionary knows with its prefix keeps its own meaning, not the plain verb\'s', async () => {
  const bg = load({ dictionary: 'understand\tsuprasti\tsuprantu\nget used to\tprasti\tprantu\tne\n' })
  assert.deepEqual(await bg.lookup(['nesuprantu']), { nesuprantu: { m: ['not understand'], l: 'suprasti', r: 0 } })
})

test('nesu, nesi, nėra and the other merged ne- forms of būti mean "not be", not a word spelled like them', async () => {
  const bg = load({ dictionary: 'be\tbūti\tesu esi yra esame esate\tne\ncarry\tnešti\tnešu neši\tne\n' })
  const found = await bg.lookup(['nesu', 'nesi', 'nėra', 'nesame', 'nesate', 'nešu'])
  assert.deepEqual(firsts(found), {
    nesu: 'not be', nesi: 'not be', nėra: 'not be', nesame: 'not be', nesate: 'not be', nešu: 'carry'
  })
  assert.equal(found.nėra.l, 'būti')
})

test('a reflexive verb with a prefix gets the plain verb as a hint only, for the model', async () => {
  const bg = load({ dictionary: 'speak\tkalbėti\tkalba kalbėjo\tne\nmeet up\tsusitikti\tsusitiko\n' })
  assert.deepEqual(await bg.lookup(['pasikalbėti', 'nesikalba', 'susitiko']), {
    pasikalbėti: { m: ['speak'], l: 'pasikalbėti', r: 0, approx: true, from: 'kalbėti', hintOnly: true },
    nesikalba: { m: ['not speak'], l: 'kalbėtis', r: 0, approx: true, from: 'kalbėti', hintOnly: true },
    susitiko: { m: ['meet up'], l: 'susitikti', r: 0 }
  })
})

test('a word that starts with nebe but negates with ne still gets "not"', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(firsts(await bg.lookup(['nebendras'])), { nebendras: 'not common' })
})

test('a word with diacritics never takes the meaning of another word spelled without them', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(firsts(await bg.lookup(['kasa', 'kąsa'])), { kasa: 'cash register|braid' })
})

test('a word typed without diacritics gets the meanings of every word it can stand for, lemmas first', async () => {
  const bg = load({ dictionary: 'carry\tnešti\tnėša\t\t30\nitch\tniežti\tnęša\nnose\tnešą\t\t\t20\n' })
  assert.deepEqual(await bg.lookup(['nesa', 'nėša']), {
    nesa: { m: ['nose', 'carry', 'itch'], l: null, r: 20 },
    nėša: { m: ['carry'], l: 'nešti', r: 30 }
  })
})

test('a phrase is found whole, with or without diacritics, and not by its first word', async () => {
  const bg = load({ dictionary: 'Merry Christmas\tlinksmų kalėdų\t\nbook\tknyga\tknygos' })
  assert.deepEqual(firsts(await bg.lookup(['linksmų kalėdų', 'linksmu kaledu', 'linksmų', 'knygos'])), {
    'linksmų kalėdų': 'Merry Christmas', 'linksmu kaledu': 'Merry Christmas', knygos: 'book'
  })
})

test('an English word that names a JavaScript built-in has no meaning and does not break the lookup', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(firsts(await bg.lookup(['constructor', 'knyga'])), { knyga: 'book' })
})

test('two lemmas with the same headword give it both meanings', async () => {
  const bg = load({ dictionary: sample })
  assert.deepEqual(firsts(await bg.lookup(['kasa', 'kasos', 'kasų'])), { kasa: 'cash register|braid', kasos: 'cash register', kasų: 'braid' })
})

test('a lookup gives every meaning of a word, its lemma and its frequency rank', async () => {
  const bg = load({ dictionary: 'braid|pancreas|cash register\tkasa\tkasos\t\t40\n' })
  assert.deepEqual(await bg.lookup(['kasos']), { kasos: { m: ['braid', 'pancreas', 'cash register'], l: 'kasa', r: 40 } })
})

test('answers cached before the model could pick are not reused', async () => {
  const old = await new Promise((resolve) => {
    const request = indexedDB.open('lithuanify', 3)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('glosses', { keyPath: 'k' })
      store.createIndex('t', 't')
      store.put({ k: 'Kasa uždaryta.\u0001kasa', v: { kasa: 'old free answer' }, t: 1 })
    }
    request.onsuccess = () => resolve(request.result)
  })
  old.close()
  const bg = load({ native: reply })
  const result = await bg.gloss([{ text: 'Kasa uždaryta.', words: ['kasa'] }])
  assert.deepEqual(result.results, [{ kasa: 'G:kasa' }])
})

test('a paragraph that gains a sentence asks the model only for the new sentence', async () => {
  const bg = load({ native: reply })
  await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }])
  const result = await bg.gloss([{ text: 'Aš skaitau. Karas tęsiasi.', words: ['skaitau', 'karas'] }])
  assert.deepEqual(result.results, [{ skaitau: 'G:skaitau', karas: 'G:karas' }])
  assert.deepEqual(bg.nativeCalls[1].blocks, [{ text: 'Aš skaitau. Karas tęsiasi.', words: ['karas'] }])
})

test('the same sentence in another paragraph comes from the cache', async () => {
  const bg = load({ native: reply })
  await bg.gloss([{ text: 'Labas. Aš skaitau.', words: ['skaitau'] }])
  const result = await bg.gloss([{ text: 'Aš skaitau. Viso gero.', words: ['skaitau'] }])
  assert.deepEqual(result.results, [{ skaitau: 'G:skaitau' }])
  assert.equal(bg.nativeCalls.length, 1)
})

test('after a rate limit the model is not asked for a minute, and the page is told to wait', async () => {
  const bg = load({
    native: (message, call) => (call === 1
      ? { available: true, rateLimited: true, results: message.blocks.map(() => []), ok: message.blocks.map(() => false) }
      : reply(message))
  })
  const first = await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }])
  assert.equal(first.paused, true)
  const second = await bg.gloss([{ text: 'Karas tęsiasi.', words: ['karas'] }])
  assert.equal(second.paused, true)
  assert.equal(bg.nativeCalls.length, 1)

  bg.advance(59_000)
  assert.equal((await bg.gloss([{ text: 'Karas tęsiasi.', words: ['karas'] }])).paused, true)
  bg.advance(1_000)
  const third = await bg.gloss([{ text: 'Karas tęsiasi.', words: ['karas'] }])
  assert.deepEqual(third.results, [{ karas: 'G:karas' }])
  assert.equal(bg.nativeCalls.length, 2)
})

const translate = (body) => ({ status: 200, json: { data: { translations: body.q.map((text) => ({ translatedText: 'EN: ' + text })) } } })
// Google with a fixed translation for each text; other texts come back as they are.
const english = (table) => (body) => ({ status: 200, json: { data: { translations: body.q.map((text) => ({ translatedText: table[text] ?? text })) } } })
// The model with a fixed answer for each word.
const answers = (table) => (message) => ({ available: true, results: message.blocks.map((b) => b.words.map((w) => table[w] ?? '')) })
const googleOn = { google: true, googleKey: 'test-key' }

test('with Google Translate on, each sentence goes to the model with its English translation', async () => {
  const bg = load({
    settings: googleOn, google: translate,
    native: (message) => ({ available: true, results: message.blocks.map((b) => b.words.map(() => 'm')) })
  })
  await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }, { text: 'Tu rašai.', words: ['rašai'] }])
  assert.deepEqual(bg.googleCalls, [{
    url: 'https://translation.googleapis.com/language/translate/v2', key: 'test-key',
    body: { q: ['Aš skaitau.', 'Tu rašai.', 'skaitau', 'rašai'], source: 'lt', target: 'en', format: 'text' }
  }])
  assert.deepEqual(bg.nativeCalls[0].blocks.map((b) => b.translation), ['EN: Aš skaitau.', 'EN: Tu rašai.'])
})

for (const [name, settings] of [['off', { google: false, googleKey: 'test-key' }], ['on with no key', { google: true, googleKey: '' }]]) {
  test(`with Google Translate ${name}, nothing goes to Google`, async () => {
    const bg = load({ settings, google: translate, native: reply })
    await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }])
    assert.deepEqual(bg.googleCalls, [])
    assert.equal(bg.nativeCalls[0].blocks[0].translation, undefined)
  })
}

test('a block whose words all come from the cache is not sent to Google again', async () => {
  const google = english({ 'Aš skaitau.': 'I read.', 'Tu rašai.': 'You write.' })
  const bg = load({ settings: googleOn, google, native: answers({ skaitau: 'read', rašai: 'write' }) })
  await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }])
  const again = await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }, { text: 'Tu rašai.', words: ['rašai'] }])
  assert.deepEqual(again.results, [{ skaitau: 'read' }, { rašai: 'write' }])
  assert.deepEqual(bg.googleCalls.map((call) => call.body.q), [['Aš skaitau.', 'skaitau'], ['Tu rašai.', 'rašai']])
})

const only = (...options) => ({ lemma: null, options, keep: true })

test('a dictionary meaning that is in the English sentence is settled as written there, without the model', async () => {
  const text = 'Upių pavadinimai žinomi.'
  const bg = load({ settings: googleOn, native: reply, google: english({ [text]: 'The names of rivers are known.' }) })
  const { results } = await bg.translate([{
    text, words: ['upių', 'pavadinimai', 'žinomi'],
    hints: [only('river'), only('name'), { lemma: 'žinomas', options: ['prominent', 'known'] }]
  }])
  assert.deepEqual(results, [{
    upių: { gloss: 'rivers', done: true }, pavadinimai: { gloss: 'names', done: true }, žinomi: { gloss: 'known', done: true }
  }])
  assert.equal(bg.nativeCalls.length, 0)
})

test('the exact meaning in the English sentence wins over another form of it', async () => {
  const text = 'Upių vardai ir vardas.'
  const bg = load({ settings: googleOn, google: english({ [text]: 'The names of rivers and the name.' }) })
  const { results } = await bg.translate([{ text, words: ['vardas'], hints: [only('name')] }])
  assert.deepEqual(results, [{ vardas: { gloss: 'name', done: true } }])
})

test('a sole dictionary meaning that the English sentence contradicts is corrected by the model', async () => {
  const text = 'Baltų gentys negalėjo.'
  const bg = load({
    settings: googleOn, google: english({ [text]: 'The Baltic tribes could not.' }),
    native: answers({ baltų: 'Baltic tribes', negalėjo: 'could not' })
  })
  const { results } = await bg.translate([{ text, words: ['baltų', 'gentys', 'negalėjo'], hints: [only('white'), only('tribe'), only('be ill')] }])
  assert.deepEqual(results, [{ baltų: { gloss: '', done: false }, gentys: { gloss: 'tribes', done: true }, negalėjo: { gloss: '', done: false } }])
  // "tribes" is already the meaning of gentys, so it is not part of baltų's.
  const left = { text, words: ['baltų', 'negalėjo'], hints: [only('white'), only('be ill')] }
  assert.deepEqual((await bg.gloss([left])).results, [{ baltų: 'Baltic', negalėjo: 'could not' }])
})

test('a word the dictionary lacks shows its own translation at once, and keeps it when the model finds nothing', async () => {
  const text = 'Jie atsikėlė čia.'
  const bg = load({ settings: googleOn, google: english({ [text]: 'They moved here.', atsikėlė: 'got up' }), native: answers({ atsikėlė: '-' }) })
  const block = { text, words: ['atsikėlė'] }
  assert.deepEqual((await bg.translate([block])).results, [{ atsikėlė: { gloss: 'got up', done: false } }])
  assert.deepEqual((await bg.gloss([block])).results, [{ atsikėlė: 'got up' }])
})

test('an answer of the model that is not in the English sentence does not replace the dictionary', async () => {
  const text = 'Ši prielaida.'
  const bg = load({ settings: googleOn, google: english({ [text]: 'This assumption.' }), native: answers({ prielaida: 'feature' }) })
  assert.deepEqual((await bg.gloss([{ text, words: ['prielaida'], hints: [only('premise')] }])).results, [{ prielaida: '' }])
})

test('answers from before Google Translate was on are not reused, and a revisit with it on asks nobody', async () => {
  const text = 'Siejamas su upe.'
  const words = ['siejamas']
  const before = load({ native: reply })
  await before.gloss([{ text, words }])
  await before.close()
  const google = english({ [text]: 'Associated with a river.', siejamas: 'linked' })
  const on = load({ settings: googleOn, google, native: answers({ siejamas: 'associated' }) })
  assert.deepEqual((await on.gloss([{ text, words }])).results, [{ siejamas: 'associated' }])
  await on.close()
  const later = load({ settings: googleOn, google })
  assert.deepEqual((await later.translate([{ text, words }])).results, [{ siejamas: { gloss: 'associated', done: true } }])
  assert.equal(later.googleCalls.length, 0)
})

test('a full stop after an abbreviation does not cut the sentence that goes to Google', async () => {
  const text = 'Apie 97 m. Tacitas aprašė aisčius. Jie gyveno čia.'
  const bg = load({ settings: googleOn, google: translate })
  await bg.translate([{ text, words: ['aprašė', 'gyveno'], hints: [only('describe'), only('live')] }])
  assert.deepEqual(bg.googleCalls[0].body.q, ['Apie 97 m. Tacitas aprašė aisčius.', 'Jie gyveno čia.'])
})

test('m. is a year when the English sentence has no metres', async () => {
  const google = english({ 'Apie 97 m. rašė.': 'He wrote around 97 AD.', 'Ilgis 97 m.': 'The length is 97 m.' })
  const bg = load({ settings: googleOn, google })
  const hints = [{ lemma: 'metras', options: ['metre', 'ruler'] }]
  const { results } = await bg.translate([{ text: 'Apie 97 m. rašė.', words: ['m'], hints }, { text: 'Ilgis 97 m.', words: ['m'], hints }])
  assert.deepEqual(results.map((r) => r.m.gloss), ['year', ''])
})

test('one sentence in several blocks goes to the model once, with the words of all of them', async () => {
  const text = 'Vardas siejamas su upe.'
  const google = english({ [text]: 'The name is associated with a river.', vardas: 'x', siejamas: 'y' })
  const bg = load({ settings: googleOn, google, native: answers({ vardas: 'name', siejamas: 'associated' }) })
  const { results } = await bg.gloss([{ text, words: ['vardas'] }, { text, words: ['siejamas'] }])
  assert.deepEqual(results, [{ vardas: 'name' }, { siejamas: 'associated' }])
  assert.deepEqual(bg.nativeCalls[0].blocks, [{ text, words: ['vardas', 'siejamas'], translation: 'The name is associated with a river.' }])
})

test('a meaning that the English sentence has in two forms goes to the model', async () => {
  const text = 'Anksčiau buvau studentas, o dabar esu mokytojas.'
  const bg = load({ settings: googleOn, google: english({ [text]: 'I was a student before, and now I am a teacher.' }) })
  const { results } = await bg.translate([{ text, words: ['esu'], hints: [only('be')] }])
  assert.deepEqual(results, [{ esu: { gloss: '', done: false } }])
})

test('a negated "be" keeps its verb', async () => {
  const text = 'Jis nebuvo ten.'
  const bg = load({ settings: googleOn, google: english({ [text]: 'He was not there.' }), native: answers({ nebuvo: 'was not' }) })
  assert.deepEqual((await bg.gloss([{ text, words: ['nebuvo'], hints: [only('not be')] }])).results, [{ nebuvo: 'was not' }])
})

test('m. stays metre when the English writes the number and the unit as one', async () => {
  const text = 'Ilgis 5 m. Jis aukštas.'
  const bg = load({ settings: googleOn, google: english({ [text]: 'The length is 5m high.', 'Ilgis 5 m.': 'The length is 5m.' }) })
  const { results } = await bg.translate([{ text, words: ['m'], hints: [{ lemma: 'metras', options: ['metre', 'ruler'] }] }])
  assert.equal(results[0].m.gloss, '')
})

test('a sole "there is" that the English sentence does not have goes to the model', async () => {
  const text = 'Jis yra mokytojas.'
  const bg = load({ settings: googleOn, google: english({ [text]: 'He is a teacher.' }) })
  assert.deepEqual((await bg.translate([{ text, words: ['yra'], hints: [only('there is')] }])).results, [{ yra: { gloss: '', done: false } }])
})

test('yra is "is" and nėra is "is not", each with "there is" as its second meaning', async () => {
  const bg = load({ dictionary: 'is|there is\tyra\t\tne\n' })
  const found = await bg.lookup(['yra', 'nėra'])
  assert.deepEqual([found.yra.m, found.nėra.m], [['is', 'there is'], ['is not', 'there is no']])
})

test('a background page that Safari restarts between the two steps asks Google nothing again and gives the same answer', async () => {
  const text = 'Baltų gentys.'
  const google = english({ [text]: 'The Baltic tribes.' })
  const first = load({ settings: googleOn, google })
  await first.translate([{ text, words: ['baltų', 'gentys'], hints: [only('white'), only('tribe')] }])
  await first.close()
  const second = load({ settings: googleOn, google, native: answers({ baltų: 'Baltic tribes' }) })
  assert.deepEqual((await second.gloss([{ text, words: ['baltų'], hints: [only('white')] }])).results, [{ baltų: 'Baltic' }])
  assert.equal(second.googleCalls.length, 0)
})

test('more texts than Google takes in one request go in several', async () => {
  const bg = load({ settings: googleOn, google: translate })
  const letter = (n) => String.fromCharCode(97 + n)
  const words = Array.from({ length: 150 }, (_, i) => 'ž' + letter(i % 26) + letter(Math.floor(i / 26)))
  await bg.translate([{ text: words.join(' '), words }])
  assert.deepEqual(bg.googleCalls.map((call) => call.body.q.length), [100, 51])
})

test('a sole dictionary meaning is not sent to the model when Google gives no translation', async () => {
  const bg = load({ settings: googleOn, native: reply })
  const block = { text: 'Baltų gentys.', words: ['baltų', 'gentys'], hints: [only('white'), null] }
  assert.deepEqual(await bg.translate([block]), { on: false })
  await bg.gloss([block])
  assert.deepEqual(bg.nativeCalls.map((call) => call.blocks[0].words), [['gentys']])
})

const googleFailures = [
  ['an HTTP error', () => ({ status: 403, json: { error: { message: 'API key not valid' } } })],
  ['no connection', () => new TypeError('Load failed')],
  ['a reply with the wrong number of translations', () => ({ status: 200, json: { data: { translations: [] } } })]
]
for (const [name, google] of googleFailures) {
  test(`after ${name} from Google, the blocks go to the model without a translation`, async () => {
    const bg = load({ settings: googleOn, google, native: reply })
    const result = await bg.gloss([{ text: 'Aš skaitau.', words: ['skaitau'] }])
    assert.equal(bg.googleCalls.length, 1)
    assert.deepEqual(result.results, [{ skaitau: 'G:skaitau' }])
    assert.equal(bg.nativeCalls[0].blocks[0].translation, undefined)
  })
}
