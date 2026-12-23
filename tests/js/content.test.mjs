import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { closeAll, loadContent, waitFor } from './harness.mjs'

afterEach(closeAll)

const lt = (body) => `<!doctype html><html lang="lt"><body>${body}</body></html>`

test('dictionary words show before the model answers, and only unknown words go to it', async () => {
  let answer
  const reply = new Promise((resolve) => { answer = resolve })
  const page = await loadContent(lt('<p id="p">Aš skaitau knygą.</p>'), { gloss: () => reply })

  await waitFor(() => page.glossCalls() === 1)
  assert.deepEqual(page.glosses(), [['Aš', 'I'], ['knygą', 'book']])
  assert.deepEqual(page.sent, [[{ text: 'Aš skaitau knygą.', words: ['skaitau'] }]])

  answer([{ skaitau: 'G:skaitau' }])
  await page.settle()
  assert.deepEqual(page.glosses(), [['Aš', 'I'], ['skaitau', 'G:skaitau'], ['knygą', 'book']])
})

// An app that has not yet said whether the on-device model can be used.
function slowModelStatus() {
  let answer
  const status = new Promise((resolve) => { answer = resolve })
  return { modelStatus: () => status, answer: (available) => answer({ available }) }
}

test('dictionary words show before the app says whether the model is available, and the model refines them after', async () => {
  const { modelStatus, answer } = slowModelStatus()
  const page = await loadContent(lt('<p>Kasa uždaryta.</p>'), {
    dictionary: { kasa: ['cash register', 'braid'] }, modelStatus,
    gloss: () => [{ kasa: 'braid', uždaryta: 'closed' }]
  })
  await waitFor(() => page.glosses().length > 0)
  assert.deepEqual(page.glosses(), [['Kasa', 'cash register']])
  assert.equal(page.glossCalls(), 0)

  answer(true)
  await page.settle()
  assert.deepEqual(page.sent, [[{
    text: 'Kasa uždaryta.', words: ['kasa', 'uždaryta'],
    hints: [{ lemma: null, options: ['cash register', 'braid'] }, null]
  }]])
  assert.deepEqual(page.glosses(), [['Kasa', 'braid'], ['uždaryta', 'closed']])
})

test('a late answer that the model is unavailable leaves the dictionary meanings, and nothing goes to the model', async () => {
  const { modelStatus, answer } = slowModelStatus()
  const page = await loadContent(lt('<p>Aš skaitau knygą.</p>'), { modelStatus })
  await waitFor(() => page.glosses().length > 0)

  answer(false)
  await page.settle()
  page.document.body.insertAdjacentHTML('beforeend', '<p>Tu turi knygą.</p>')
  await page.advance(1000)
  assert.deepEqual(page.glosses(), [['Aš', 'I'], ['knygą', 'book'], ['knygą', 'book']])
  assert.equal(page.glossCalls(), 0)
})

test('an answer about the model that comes after a restart does not count for the new run', async () => {
  const first = slowModelStatus()
  const second = slowModelStatus()
  const answers = [first, second]
  const page = await loadContent(lt('<p>Aš skaitau knygą.</p>'), { modelStatus: () => answers.shift().modelStatus() })
  await waitFor(() => page.glosses().length > 0)
  page.changeSettings({ enabled: false })
  await waitFor(() => page.glosses().length === 0)
  page.changeSettings({ enabled: true })
  await waitFor(() => page.glosses().length > 0 && answers.length === 0)

  first.answer(false)
  await new Promise((resolve) => setTimeout(resolve, 20))
  second.answer(true)
  await page.settle()
  assert.deepEqual(page.glosses(), [['Aš', 'I'], ['skaitau', 'G:skaitau'], ['knygą', 'book']])
})

test('a page that is not Lithuanian gets no glosses', async () => {
  const page = await loadContent('<!doctype html><html lang="en"><body><p>This is a book.</p></body></html>')
  await page.settle()
  assert.equal(page.glosses().length, 0)
  assert.equal(page.glossCalls(), 0)
})

test('a selected part of a word glosses only that word, with the whole sentence as context', async () => {
  const page = await loadContent(lt('<p id="p">Vilniaus senamiestis yra gražus.</p>'), { mode: 'select' })
  await page.settle()
  assert.equal(page.glosses().length, 0)

  page.select('#p', 10, 17)
  await page.advance(500)

  assert.deepEqual(page.glosses(), [['senamiestis', 'G:senamiestis']])
  assert.deepEqual(page.sent, [[{ text: 'Vilniaus senamiestis yra gražus.', words: ['senamiestis'] }]])
  assert.equal(page.plainText('#p'), 'Vilniaus senamiestis yra gražus.')
})

test('a block whose model call failed is asked again once, after a pause', async () => {
  const page = await loadContent(lt('<p id="a">Aš skaitau.</p><p id="b">Vilniaus senamiestis.</p>'), {
    gloss: (blocks, call) => blocks.map((b) =>
      call === 1 && b.text.startsWith('Vilniaus') ? null : Object.fromEntries(b.words.map((w) => [w, 'G:' + w])))
  })
  await page.settle()
  assert.equal(page.glossCalls(), 1)

  await page.advance(1000)
  assert.equal(page.glossCalls(), 2)
  assert.deepEqual(page.sent[1], [{ text: 'Vilniaus senamiestis.', words: ['vilniaus', 'senamiestis'] }])
  assert.deepEqual(page.glosses().map(([word]) => word), ['Aš', 'skaitau', 'Vilniaus', 'senamiestis'])
})

test('a block that keeps failing is retried only once', async () => {
  const page = await loadContent(lt('<p id="b">Vilniaus senamiestis.</p>'), {
    gloss: (blocks) => blocks.map(() => null)
  })
  await page.advance(1000)
  assert.equal(page.glossCalls(), 2)
  await page.advance(1000)
  assert.equal(page.glossCalls(), 2)
  assert.equal(page.glosses().length, 0)
})

test('hover mode glosses a paragraph again after its text changes', async () => {
  const page = await loadContent(lt('<p id="p">Aš skaitau.</p>'), { mode: 'hover' })
  await page.settle()
  const hover = () => page.document.querySelector('#p').dispatchEvent(new page.window.MouseEvent('mouseover', { bubbles: true }))

  hover()
  await page.advance(300)
  assert.deepEqual(page.glosses(), [['Aš', 'I'], ['skaitau', 'G:skaitau']])

  page.document.querySelector('#p').textContent = 'Karas tęsiasi.'
  hover()
  await page.advance(300)
  assert.deepEqual(page.glosses(), [['Karas', 'G:karas'], ['tęsiasi', 'G:tęsiasi']])
})

test('a batch of paragraphs makes one lookup, with a repeated word in it once', async () => {
  const page = await loadContent(lt('<p>Aš skaitau knygoje.</p><p>Knygoje gaisras.</p>'))
  await page.settle()
  assert.equal(page.lookups.length, 1)
  assert.deepEqual(page.lookups[0].filter((w) => !w.includes(' ')), ['aš', 'skaitau', 'knygoje', 'gaisras'])
  assert.deepEqual(page.sent[0].map((b) => b.words), [['skaitau'], ['gaisras']])
})

test('a batch whose lookup failed waits and asks again before it renders, and so does text that arrives meanwhile', async () => {
  const page = await loadContent(lt('<p>Aš skaitau knygą.</p>'), { modelAvailable: false, lookupFailures: 1 })
  await page.settle()
  assert.equal(page.lookups.length, 1)
  assert.deepEqual(page.glosses(), [])

  page.document.body.insertAdjacentHTML('beforeend', '<p>Tu turi knygą.</p>')
  await page.advance(1000)
  assert.equal(page.lookups.length, 2)
  assert.deepEqual(page.glosses(), [['Aš', 'I'], ['knygą', 'book'], ['knygą', 'book']])
})

test('a very long page forgets words after 20000 and looks them up again, but not the latest ones', async () => {
  const word = (n) => 'w' + [...n.toString(26).padStart(4, '0')].map((d) => String.fromCharCode(97 + parseInt(d, 26))).join('')
  const words = Array.from({ length: 20050 }, (_, i) => word(i))
  const html = Array.from({ length: 401 }, (_, p) => `<p>${words.slice(p * 50, p * 50 + 50).join(' ')}</p>`).join('')
  const page = await loadContent(lt(html), { modelAvailable: false })
  await page.settle()

  page.document.body.insertAdjacentHTML('beforeend', `<p>${words[0]}, ${words.at(-1)}.</p>`)
  await page.advance(300)
  assert.deepEqual(page.lookups.at(-1), [words[0]])
})

test('a word with several meanings shows the first, and the model may replace it', async () => {
  let answer
  const reply = new Promise((resolve) => { answer = resolve })
  const page = await loadContent(lt('<p>Kasa uždaryta.</p>'), {
    dictionary: { kasa: ['cash register', 'braid'] }, gloss: () => reply
  })
  await waitFor(() => page.glossCalls() === 1)
  assert.deepEqual(page.glosses(), [['Kasa', 'cash register']])
  assert.deepEqual(page.sent[0], [{
    text: 'Kasa uždaryta.', words: ['kasa', 'uždaryta'],
    hints: [{ lemma: null, options: ['cash register', 'braid'] }, null]
  }])
  answer([{ kasa: 'braid', uždaryta: 'G:uždaryta' }])
  await page.settle()
  assert.deepEqual(page.glosses(), [['Kasa', 'braid'], ['uždaryta', 'G:uždaryta']])
})

test('a capitalised unknown word inside a sentence is taken as a name and not sent', async () => {
  const page = await loadContent(lt('<p>Vilniaus senamiestis. Vakar sutikau Joną ir NATO.</p>'))
  await page.settle()
  assert.deepEqual(page.sent.flat().map((b) => b.words), [['vilniaus', 'senamiestis', 'vakar', 'sutikau', 'ir']])
})

test('a known phrase shows one meaning over the whole phrase, and its words are not sent', async () => {
  const page = await loadContent(lt('<p>Aš vis dėlto skaitau.</p>'), {
    dictionary: { aš: 'I', 'vis dėlto': 'nevertheless' }
  })
  await page.settle()
  assert.deepEqual(page.glosses(), [['Aš', 'I'], ['vis dėlto', 'nevertheless'], ['skaitau', 'G:skaitau']])
  assert.deepEqual(page.sent.flat().map((b) => b.words), [['skaitau']])
  assert.ok(page.lookups[0].includes('vis dėlto'))
})

test('a paused reply keeps the dictionary meanings and asks again after the pause, without using the retry', async () => {
  let calls = 0
  const page = await loadContent(lt('<p>Aš skaitau knygą.</p>'), {
    reply: (blocks) => {
      calls += 1
      return calls <= 2
        ? { available: true, paused: true, retryInMs: 50, results: blocks.map(() => null) }
        : { available: true, results: blocks.map((b) => Object.fromEntries(b.words.map((w) => [w, 'G:' + w]))) }
    }
  })
  await waitFor(() => calls === 1)
  assert.deepEqual(page.glosses(), [['Aš', 'I'], ['knygą', 'book']])
  await waitFor(() => page.glosses().length === 3)
  assert.equal(calls, 3)
})

test('a paragraph far below the screen gets dictionary meanings but waits for the model until it scrolls into view', async () => {
  const page = await loadContent(lt('<p id="top">Aš skaitau.</p><p id="far">Aš rašau knygą.</p>'), { offscreen: '#far' })
  await page.settle()
  assert.deepEqual(page.sent.flat().map((b) => b.text), ['Aš skaitau.'])
  assert.deepEqual(page.glosses(), [['Aš', 'I'], ['skaitau', 'G:skaitau'], ['Aš', 'I'], ['knygą', 'book']])

  page.scrollTo('#far')
  await waitFor(() => page.glosses().length === 5)
  assert.deepEqual(page.sent.flat().map((b) => b.text), ['Aš skaitau.', 'Aš rašau knygą.'])
})

test('meanings of the first paragraphs show while the model is still working on the next ones', async () => {
  let answer
  const later = new Promise((resolve) => { answer = resolve })
  const glossed = (blocks) => blocks.map((b) => Object.fromEntries(b.words.map((w) => [w, 'G:' + w])))
  const paragraph = (letter) => 'aš ' + [...'abcdefghijkl'].map((c) => letter + c + 'ą').join(' ')
  const page = await loadContent(lt(['x', 'y'].map((l) => `<p>${paragraph(l)}</p>`).join('')), {
    gloss: async (blocks, call) => { if (call > 1) await later; return glossed(blocks) }
  })

  await waitFor(() => page.glossCalls() === 2)
  assert.deepEqual(page.sent.map((blocks) => blocks.map((b) => b.words.length)), [[12], [12]])
  const shown = () => page.glosses().map(([word]) => word)
  assert.ok(shown().includes('xaą'))
  assert.ok(!shown().includes('yaą'))

  answer()
  await page.settle()
  assert.ok(shown().includes('yaą'))
})

test('short paragraphs share one model request, and long ones with few unknown words do not', async () => {
  const short = await loadContent(lt('<p>Aš skaitau.</p><p>Aš rašau.</p><p>Aš einu.</p>'))
  await short.settle()
  assert.equal(short.glossCalls(), 1)

  const long = (word) => `<p>${'aš '.repeat(39)}${word}</p>`
  const page = await loadContent(lt(long('skaitau') + long('rašau')))
  await page.settle()
  assert.deepEqual(page.sent.map((blocks) => blocks.map((b) => b.words)), [[['skaitau']], [['rašau']]])
})

test('hiding common words leaves a common word bare and does not send it to the model', async () => {
  const page = await loadContent(lt('<p>Aš skaitau knygą.</p>'), {
    hideCommon: 500,
    dictionary: { aš: { m: ['I'], r: 2 }, skaitau: { m: ['read'], r: 300 }, knygą: { m: ['book'], r: 900 } }
  })
  await page.settle()
  assert.deepEqual(page.glosses(), [['knygą', 'book']])
  assert.equal(page.glossCalls(), 0)
})

test('turning Lithuanify off in the popup gives back the original text, links included, in every open tab', async () => {
  const original = 'Aš skaitau knygą apie <a href="#">Lietuvos istoriją</a>.'
  const page = await loadContent(lt(`<p id="p">${original}</p>`))
  await page.settle()
  assert.ok(page.glosses().length > 0)

  page.changeSettings({ enabled: false })
  await waitFor(() => page.glosses().length === 0)
  assert.equal(page.document.querySelector('#p').innerHTML, original)

  page.changeSettings({ enabled: true })
  await waitFor(() => page.glosses().length > 0)
  await page.settle()
})

test('a new translate mode from the popup reaches a tab that is already open', async () => {
  const page = await loadContent(lt('<p id="p">Aš skaitau knygą.</p>'))
  await page.settle()
  assert.ok(page.glosses().length > 0)

  page.changeSettings({ mode: 'select' })
  await waitFor(() => page.glosses().length === 0)
  await page.settle()
  page.select('#p', 3, 10)
  await page.advance(500)
  assert.deepEqual(page.glosses(), [['skaitau', 'G:skaitau']])
})

test('a page whose Lithuanian text arrives after load still gets glosses', async () => {
  const page = await loadContent('<!doctype html><html><body><div id="app">Loading…</div></body></html>')
  await page.settle()
  assert.equal(page.glosses().length, 0)

  page.document.querySelector('#app').innerHTML =
    '<p>Aš skaitau knygą apie Lietuvos istoriją ir labai ją mėgstu.</p>'
  await page.advance(500)
  assert.ok(page.glosses().some(([word]) => word === 'knygą'))
})

test('a page with plenty of English text is left alone even when more text arrives', async () => {
  const english = 'This is a long English article about books and history. '.repeat(10)
  const page = await loadContent(`<!doctype html><html><body><p>${english}</p></body></html>`)
  await page.settle()
  page.document.body.insertAdjacentHTML('beforeend', '<p>Aš skaitau knygą ir labai ją mėgstu.</p>')
  await page.advance(500)
  assert.equal(page.glosses().length, 0)
  assert.equal(page.lookups.length, 0)
})

test('an approximate meaning shows at once and goes to the model with its lemma to confirm or replace', async () => {
  let answer
  const reply = new Promise((resolve) => { answer = resolve })
  const page = await loadContent(lt('<p>Jis išvažiuoja.</p>'), {
    dictionary: { išvažiuoja: { m: ['go by vehicle'], l: 'išvažiuoti', approx: true } }, gloss: () => reply
  })
  await waitFor(() => page.glossCalls() === 1)
  assert.deepEqual(page.glosses(), [['išvažiuoja', 'go by vehicle']])
  assert.deepEqual(page.sent[0], [{
    text: 'Jis išvažiuoja.', words: ['jis', 'išvažiuoja'],
    hints: [null, { lemma: 'išvažiuoti', options: ['go by vehicle'] }]
  }])
  answer([{ jis: 'he', išvažiuoja: 'leaves' }])
  await page.settle()
  assert.deepEqual(page.glosses(), [['Jis', 'he'], ['išvažiuoja', 'leaves']])
})

test('a tap on a gloss opens a card with the word, its lemma and every meaning, the shown one marked', async () => {
  const page = await loadContent(lt('<p>Lietuvos šalies miestas.</p>'), {
    dictionary: { šalies: { m: ['land', 'country', 'aside'], l: 'šalis' } }, modelAvailable: false
  })
  await page.settle()
  assert.equal(page.card(), null)

  page.tapGloss('šalies')
  const card = page.card()
  assert.equal(card.word, 'šalies')
  assert.equal(card.form, 'form of šalis')
  assert.deepEqual(card.meanings, ['land', 'country', 'aside'])
  assert.equal(card.shown, 'land')
})

test('a tap on a gloss inside a link opens the card and does not follow the link', async () => {
  const page = await loadContent(lt('<p><a href="https://example.lt/knyga">Aš skaitau knygą</a></p>'), { modelAvailable: false })
  await page.settle()
  const event = page.tapGloss('knygą')
  assert.equal(event.defaultPrevented, true)
  assert.equal(page.card().word, 'knygą')
})

test('the card of a common word shows how common it is', async () => {
  const page = await loadContent(lt('<p>Aš skaitau knygą.</p>'), {
    dictionary: { aš: { m: ['I'], r: 3 }, knygą: { m: ['book'], l: 'knyga', r: 1200 } }, modelAvailable: false
  })
  await page.settle()
  page.tapGloss('Aš')
  assert.equal(page.card().rank, 'Top 500')
  page.tapGloss('knygą')
  assert.equal(page.card().rank, 'Top 2,000')
})

test('a word the dictionary does not know shows the meaning in its gloss on its card', async () => {
  const page = await loadContent(lt('<p>Aš skaitau.</p>'))
  await page.settle()
  page.tapGloss('skaitau')
  const card = page.card()
  assert.equal(card.word, 'skaitau')
  assert.equal(card.form, null)
  assert.deepEqual(card.meanings, ['G:skaitau'])
  assert.equal(card.shown, 'G:skaitau')
})

test('the card says where the meaning in the gloss came from', async () => {
  let answer
  const reply = new Promise((resolve) => { answer = resolve })
  const page = await loadContent(lt('<p>Jis išvažiuoja į Kauną. Kasa uždaryta, sostinė graži.</p>'), {
    dictionary: {
      išvažiuoja: { m: ['go by vehicle'], l: 'išvažiuoti', approx: true, from: 'važiuoti' },
      kasa: ['cash register', 'braid'],
      sostinė: { m: ['capital'], l: 'sostinė' }
    },
    gloss: () => reply
  })
  await waitFor(() => page.glossCalls() === 1)
  page.tapGloss('sostinė')
  assert.equal(page.card().source, 'Dictionary')
  page.tapGloss('išvažiuoja')
  assert.equal(page.card().source, 'Approximate: the meaning of važiuoti')

  answer([{ jis: 'he', išvažiuoja: 'leaves', kauną: 'Kaunas', kasa: 'braid', uždaryta: 'closed', graži: 'beautiful' }])
  await page.settle()
  page.tapGloss('Kasa')
  assert.equal(page.card().source, 'On-device AI picked meaning 2')
  page.tapGloss('išvažiuoja')
  assert.equal(page.card().source, 'On-device AI meaning')
  page.tapGloss('uždaryta')
  assert.equal(page.card().source, 'On-device AI meaning')
})

test('Escape, a tap outside the card, a scroll and turning Lithuanify off each close the card', async () => {
  const page = await loadContent(lt('<p id="p">Aš skaitau knygą.</p>'), { modelAvailable: false })
  await page.settle()
  const { window, document } = page

  page.tapGloss('knygą')
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  assert.equal(page.card(), null)

  page.tapGloss('knygą')
  const inside = document.getElementById('lithuanify-card').shadowRoot.querySelector('.meanings li')
  inside.dispatchEvent(new window.MouseEvent('click', { bubbles: true, composed: true }))
  assert.equal(page.card().word, 'knygą')
  document.getElementById('p').dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  assert.equal(page.card(), null)

  page.tapGloss('knygą')
  document.dispatchEvent(new window.Event('scroll'))
  assert.equal(page.card(), null)

  page.tapGloss('Aš')
  assert.equal(page.card().word, 'Aš')
  page.changeSettings({ enabled: false })
  await waitFor(() => page.card() === null)
})

test('the card links the lemma, or else the word, to the Lithuanian entry on Wiktionary', async () => {
  const page = await loadContent(lt('<p>Lietuvos šalies žmonės.</p>'), {
    dictionary: { šalies: { m: ['land', 'country'], l: 'šalis' } }
  })
  await page.settle()
  page.tapGloss('šalies')
  assert.equal(page.card().link, 'https://en.wiktionary.org/wiki/%C5%A1alis#Lithuanian')
  page.tapGloss('žmonės')
  assert.equal(page.card().link, 'https://en.wiktionary.org/wiki/%C5%BEmon%C4%97s#Lithuanian')
})

test('Save on the card keeps the word with its lemma, meanings and sentence, and a second tap removes it', async () => {
  const page = await loadContent(lt('<p>Vilnius yra didelis. Lietuvos šalies miestas yra gražus!</p>'), {
    dictionary: { šalies: { m: ['land', 'country'], l: 'šalis' } }, modelAvailable: false
  })
  await page.settle()
  page.tapGloss('šalies')
  assert.equal(page.card().save, '☆ Save')

  await page.pressSave()
  assert.equal(page.card().save, '★ Saved')
  const saved = page.stored('saved:šalis')
  assert.ok(saved.savedAt > 0)
  delete saved.savedAt
  assert.deepEqual(saved, {
    word: 'šalies', lemma: 'šalis', meanings: ['land', 'country'], shown: 'land',
    sentence: 'Lietuvos šalies miestas yra gražus!'
  })

  await page.pressSave()
  assert.equal(page.card().save, '☆ Save')
  assert.equal(page.stored('saved:šalis'), undefined)
})

test('two forms of one lemma make one saved entry, with the newest sentence', async () => {
  const page = await loadContent(lt('<p>Jis kuria namą.</p><p>Jis kūrė dainą.</p>'), {
    dictionary: { kuria: { m: ['create'], l: 'kurti' }, kūrė: { m: ['create'], l: 'kurti' } }, modelAvailable: false
  })
  await page.settle()
  page.tapGloss('kuria')
  await page.pressSave()
  page.tapGloss('kūrė')
  await page.pressSave()
  assert.equal(page.stored('saved:kurti'), undefined)
  await page.pressSave()
  assert.equal(page.stored('saved:kurti').sentence, 'Jis kūrė dainą.')
})

test('the card shows a saved word as saved, and follows a save or a removal in another tab', async () => {
  const page = await loadContent(lt('<p>Jis kuria namą. Jis kūrė dainą.</p>'), {
    dictionary: { kuria: { m: ['create'], l: 'kurti' }, kūrė: { m: ['create'], l: 'kurti' } }, modelAvailable: false
  })
  await page.settle()
  page.tapGloss('kuria')
  await page.pressSave()
  page.tapGloss('kūrė')
  await waitFor(() => page.card().save === '★ Saved')

  page.changeSettings({ 'saved:kurti': undefined })
  await waitFor(() => page.card().save === '☆ Save')
  page.changeSettings({ 'saved:kurti': { word: 'kuria', lemma: 'kurti', meanings: ['create'], shown: 'create', sentence: 'Jis kuria namą.', savedAt: 1 } })
  await waitFor(() => page.card().save === '★ Saved')
})

test('a hint-only meaning shows no gloss, and goes to the model as a hint when the AI is on', async () => {
  const dictionary = { pasikalbėti: { m: ['speak'], l: 'pasikalbėti', approx: true, from: 'kalbėti', hintOnly: true } }
  const off = await loadContent(lt('<p>Reikia pasikalbėti.</p>'), { dictionary, modelAvailable: false })
  await off.settle()
  assert.deepEqual(off.glosses(), [])

  const on = await loadContent(lt('<p>Reikia pasikalbėti.</p>'), { dictionary })
  await on.settle()
  assert.deepEqual(on.sent[0], [{
    text: 'Reikia pasikalbėti.', words: ['reikia', 'pasikalbėti'],
    hints: [null, { lemma: 'pasikalbėti', options: ['speak'] }]
  }])
  on.tapGloss('pasikalbėti')
  assert.deepEqual(on.card().meanings, ['G:pasikalbėti'])
  assert.equal(on.card().source, 'On-device AI meaning')
})

test('a hint-only word whose model meaning is the hint is still credited to the model', async () => {
  const page = await loadContent(lt('<p>Reikia pasikalbėti.</p>'), {
    dictionary: { pasikalbėti: { m: ['speak'], l: 'pasikalbėti', approx: true, from: 'kalbėti', hintOnly: true } },
    gloss: (blocks) => blocks.map(() => ({ reikia: 'need', pasikalbėti: 'speak' }))
  })
  await page.settle()
  page.tapGloss('pasikalbėti')
  assert.equal(page.card().source, 'On-device AI meaning')
})

test('Know it hides every gloss of that lemma, now and on the next page, and the model is not asked', async () => {
  const dictionary = { knygą: { m: ['book'], l: 'knyga' }, knygos: { m: ['book'], l: 'knyga' }, aš: 'I' }
  const page = await loadContent(lt('<p>Aš skaitau knygą. Nėra knygos.</p>'), { dictionary, modelAvailable: false })
  await page.settle()
  page.tapGloss('knygą')
  await page.pressKnow()
  assert.equal(page.card(), null)
  assert.deepEqual(page.glosses().map(([word]) => word), ['Aš'])
  assert.equal(page.stored('known:knyga').lemma, 'knyga')

  const next = await loadContent(lt('<p>Aš turiu knygą.</p>'), {
    dictionary, stored: { 'known:knyga': { word: 'knygą', lemma: 'knyga', knownAt: 1 } }
  })
  await next.settle()
  assert.deepEqual(next.glosses().map(([word]) => word), ['Aš', 'turiu'])
  assert.ok(next.sent.flat().every((b) => !b.words.includes('knygą')))
})

test('forgetting a known word brings its glosses back', async () => {
  const page = await loadContent(lt('<p>Aš skaitau knygą.</p>'), {
    modelAvailable: false, stored: { 'known:knygą': { word: 'knygą', lemma: null, knownAt: 1 } }
  })
  await page.settle()
  assert.deepEqual(page.glosses().map(([word]) => word), ['Aš'])
  page.changeSettings({ 'known:knygą': undefined })
  await waitFor(() => page.glosses().some(([word]) => word === 'knygą'))
  await page.settle()
})

const googleOn = { google: true, googleKey: 'test-key' }

test('with Google Translate on, the English sentence corrects the dictionary first and the model gets only what is left', async () => {
  const asked = []
  const page = await loadContent(lt('<p>Baltų gentys siejamas.</p>'), {
    stored: googleOn,
    dictionary: { baltų: 'white', gentys: 'tribe' },
    translate: (blocks) => {
      asked.push(blocks)
      return { on: true, results: [{ baltų: { gloss: '', done: false }, gentys: { gloss: 'tribes', done: true }, siejamas: { gloss: 'linked', done: false } }] }
    },
    gloss: () => [{ baltų: 'Baltic', siejamas: '' }]
  })
  await page.settle()
  assert.deepEqual(asked, [[{
    text: 'Baltų gentys siejamas.', words: ['baltų', 'gentys', 'siejamas'],
    hints: [{ lemma: null, options: ['white'], keep: true }, { lemma: null, options: ['tribe'], keep: true }, null]
  }]])
  assert.deepEqual(page.sent.flat().map((b) => b.words), [['baltų', 'siejamas']])
  assert.deepEqual(page.glosses(), [['Baltų', 'Baltic'], ['gentys', 'tribes'], ['siejamas', 'linked']])
  page.tapGloss('gentys')
  assert.equal(page.card().source, "Matched to Google's translation of the sentence")
})

test('the model replaces the first meaning of a word in a text the dictionary knows nothing of', async () => {
  const page = await loadContent(lt('<p>Atsikėlė.</p>'), {
    stored: googleOn, dictionary: {},
    translate: () => ({ on: true, results: [{ atsikėlė: { gloss: 'got up', done: false } }] }),
    gloss: () => [{ atsikėlė: 'moved' }]
  })
  await page.settle()
  assert.deepEqual(page.glosses(), [['Atsikėlė', 'moved']])
})

test('when Google does not answer, the page goes on with the model and leaves sole meanings to the dictionary', async () => {
  const page = await loadContent(lt('<p>Baltų gentys siejamas.</p>'), {
    stored: googleOn, dictionary: { baltų: 'white', gentys: 'tribe' }
  })
  await page.settle()
  assert.deepEqual(page.sent.flat().map((b) => b.words), [['siejamas']])
  assert.deepEqual(page.glosses(), [['Baltų', 'white'], ['gentys', 'tribe'], ['siejamas', 'G:siejamas']])
})

test('a sentence cut by a link goes to the model whole, for each of its parts', async () => {
  const page = await loadContent(lt('<p>Labas. Pavadinimas siejamas su <a href="#" style="display: inline">upelio vardu</a>, kuris teka.[7] Viso.</p>'), { dictionary: { su: 'with' } })
  await page.settle()
  const texts = page.sent.flat().map((b) => b.text)
  assert.deepEqual(texts, [
    'Labas. Pavadinimas siejamas su upelio vardu, kuris teka.',
    'Pavadinimas siejamas su upelio vardu, kuris teka. Viso.',
    'Pavadinimas siejamas su upelio vardu, kuris teka.'
  ])
  assert.deepEqual(page.glosses().map(([word]) => word), ['Labas', 'Pavadinimas', 'siejamas', 'su', 'upelio', 'vardu', 'kuris', 'teka', 'Viso'])
})

test('m. after a four-digit number that ends the sentence may be metres, so the model decides', async () => {
  const page = await loadContent(lt('<p>Kalno aukštis 1500 m. Kitas.</p>'), {
    dictionary: { m: ['metre', 'ruler'] }, gloss: (blocks) => blocks.map(() => ({ m: 'metre' }))
  })
  await page.settle()
  assert.deepEqual(page.glosses(), [['m', 'metre']])
})

test('a long text in one element is cut into sentences once, not once for each of its lines', async () => {
  const line = 'Vakar mes ilgai skaitėme seną knygą prie lango.'
  const started = performance.now()
  const page = await loadContent(lt('<div>' + Array(1500).fill(line).join('<br>') + '</div>'), { modelAvailable: false })
  await waitFor(() => page.glosses().length === 1500, { timeout: 20000, every: 50 })
  assert.ok(performance.now() - started < 6000, `${Math.round(performance.now() - started)} ms`)
})

test('m. after a year means year, also when the year is a link, and stays metre elsewhere', async () => {
  const page = await loadContent(lt('<p>Atkurta <a href="#" style="display: inline">1990</a> m. kovą. VIII tūkst. pr. m. e. Ilgis 5 m. Čia.</p>'), {
    dictionary: { m: ['metre', 'ruler'] }, gloss: (blocks) => blocks.map(() => ({ m: 'metre' }))
  })
  await page.settle()
  assert.deepEqual(page.glosses(), [['m', 'year'], ['m', 'our'], ['m', 'metre']])
})
