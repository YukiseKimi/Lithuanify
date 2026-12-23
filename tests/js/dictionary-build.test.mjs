import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildDictionary } from '../../scripts/build-dictionary.mjs'

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

// The dumps write JSON with a space after each colon and comma.
const dumpLine = (entry) => JSON.stringify(entry, null, 1).replace(/\n\s*/g, ' ')
const lithuanian = (word, glosses, forms = []) => dumpLine({
  word, lang_code: 'lt', pos: 'noun', senses: glosses.map((gloss) => ({ glosses: [gloss] })), forms: forms.map((form) => ({ form }))
})
const english = (word, translations, more = {}) => dumpLine({
  word, lang_code: 'en', pos: 'noun', translations: translations.map((t) => ({ lang_code: 'lt', word: t })), ...more
})

// Builds the dictionary from small sources; returns its text and, by lemma, its columns.
async function build(sources) {
  const built = await buildDictionary({ wiktionary: [], english: [], dic: '', aff: fixture('lt.aff'), frequency: '', ...sources })
  const rows = built.tsv.split('\n').filter(Boolean).map((line) => line.split('\t'))
  return {
    ...built,
    of: (lemma) => {
      const row = rows.find((columns) => columns[1] === lemma)
      return row && { meanings: row[0].split('|'), forms: row[2].split(' ').filter(Boolean), rank: row[4] }
    }
  }
}

test('the dictionary has one line per lemma or short phrase: up to 3 meanings, lemma, other forms, and ne when it takes ne-', async () => {
  const { tsv, lemmas } = await build({ wiktionary: fixture('wiktionary.jsonl').split('\n'), dic: fixture('lt.dic') })
  assert.equal(tsv, [
    'fire|conflagration|burning\tgaisras\tgaisro gaisrui gaisrą',
    'book|volume|ledger\tknyga\tknygoje knygomis knygos knygą\tne',
    'read\tskaityti\tskaitau',
    'nevertheless\tvis dėlto\t',
    ''
  ].join('\n'))
  assert.equal(lemmas, 4)
})

test('a meaning is the first short part of its gloss', async () => {
  const glosses = {
    'book (written work)': 'book',
    'to read; to count': 'read',
    'fire, blaze': 'fire',
    'a very long meaning of many words': 'a very long'
  }
  for (const [gloss, meaning] of Object.entries(glosses)) {
    const built = await build({ wiktionary: [lithuanian('žodis', [gloss])] })
    assert.deepEqual(built.of('žodis').meanings, [meaning])
  }
})

test('a Hunspell suffix rule makes a form only where its condition matches', async () => {
  const built = await build({ wiktionary: [lithuanian('gaisras', ['fire']), lithuanian('lagas', ['lag'])], dic: fixture('lt.dic') })
  assert.deepEqual(built.of('gaisras').forms, ['gaisro', 'gaisrui'])
  assert.deepEqual(built.of('lagas').forms, ['lago'])
})

test('a lemma takes the best frequency rank of any of its forms, and none when no form is listed', async () => {
  const built = await build({
    wiktionary: [lithuanian('knyga', ['book'], ['knygą']), lithuanian('gaisras', ['fire']), lithuanian('skaityti', ['to read'])],
    frequency: 'ir 900\nknygą 500\ngaisras 10\nknyga 3\n'
  })
  assert.deepEqual(['knyga', 'gaisras', 'skaityti'].map((lemma) => built.of(lemma).rank), ['2', '3', undefined])
})

test('a form with a stressed i keeps its word: the dot Wiktionary puts over a stressed i goes, the dot of ė stays', async () => {
  const built = await build({ wiktionary: [lithuanian('gimti', ['to be born'], ['gi̇̀msta', 'gi̇̀mė'])] })
  assert.deepEqual(built.of('gimti').forms, ['gimsta', 'gimė'])
})

test('an English entry gives its one-word Lithuanian translations, from the entry and its senses, unless it is a name or a long headword', async () => {
  const built = await build({
    dic: 'paveldas\npalikimas\nmantojums\nlondonas\nilgas\nles\n',
    english: [
      english('heritage', ['pa\u0303veldas', 'kultūros paveldas'], {
        senses: [{ glosses: ['x'], translations: [{ lang_code: 'lt', word: 'palikimas' }, { lang_code: 'lv', word: 'mantojums' }] }]
      }),
      english('London', ['londonas'], { pos: 'name' }),
      english('a very long English headword', ['ilgas']),
      english('le', ['les'], { lang_code: 'fr' })
    ]
  })
  assert.equal(built.tsv, 'heritage\tpalikimas\t\nheritage\tpaveldas\t\n')
})

test('a translation adds a lemma only where Lithuanian Wiktionary has none and Hunspell knows the word, commonest meaning first', async () => {
  const built = await build({
    wiktionary: [lithuanian('knyga', ['book'])],
    dic: 'knyga\npaveldas\npalikimas\n',
    english: [
      english('volume', ['knyga']), english('legacy', ['paveldas', 'palikimas']),
      english('heritage', ['paveldas']), english('heritage', ['paveldas']), english('free', ['nemokama'])
    ]
  })
  assert.equal(built.translated, 2)
  assert.equal(built.tsv, 'book\tknyga\t\nlegacy\tpalikimas\t\nheritage|legacy\tpaveldas\t\n')
})

test('a gloss that only names another word gives no meaning, and its word becomes a form of that word', async () => {
  const built = await build({
    wiktionary: [
      lithuanian('vienas', ['one']), lithuanian('būti', ['to be']),
      lithuanian('vienam', ['alternative form of vienamè: locative singular masculine of vienas']),
      lithuanian('būdamas', ['adverbial pusdalyvis participle of būti']),
      lithuanian('bvp', ['initialism of bendrasis vidaus produktas (gross domestic product)'])
    ]
  })
  assert.deepEqual(built.of('vienas').forms, ['vienam'])
  assert.deepEqual(built.of('būti').forms, ['būdamas'])
  assert.deepEqual([built.of('vienam'), built.of('būdamas')], [undefined, undefined])
  assert.deepEqual(built.of('bvp').meanings, ['gross domestic product'])
})

test('a cut meaning does not end in a small word, and a whole one keeps it', async () => {
  const built = await build({ wiktionary: [lithuanian('šilas', ['coniferous forest on sandy soil', 'to take care of'])] })
  assert.deepEqual(built.of('šilas').meanings, ['coniferous forest', 'take care of'])
})

test('a negative form is not a form of the plain word, whose meaning is the opposite', async () => {
  const negative = dumpLine({ word: 'nedidelis', lang_code: 'lt', pos: 'adj', senses: [{ glosses: ['negative form of didelis; not large'], form_of: [{ word: 'didelis' }] }] })
  const built = await build({ wiktionary: [lithuanian('didelis', ['big']), negative] })
  assert.deepEqual(built.of('didelis').forms, [])
})
