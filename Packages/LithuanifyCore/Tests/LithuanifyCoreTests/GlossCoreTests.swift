import Foundation
import LithuanifyCore
import Testing

struct WrittenMeaningTests {
    @Test(arguments: [
        ("ankstų", "period. corner of", "corner of"),
        ("penktadienio", "day. Friday", "Friday"),
        ("naugarduko", "street. Naugarduko", "street"),
        ("gatvės", "roads. gatvės", "roads"),
        ("naugarduko", "Naugarduko street", "Naugarduko street"),
        ("buto", "room", "room"),
        ("x", "a very long answer that goes on and on", "a very long"),
        ("petro", "St. Peter", "St. Peter"),
        ("daktaras", "Dr. Smith", "Dr. Smith"),
        ("aikštė", "square. St. Mark", "St. Mark"),
        ("ona", "Ona. Anna", "Anna"),
        ("ir", "None", ""),
    ])
    func aWrittenMeaningKeepsOnlyItsShortEnglishPart(word: String, written: String, expected: String) async {
        let script = Script { _, _ in .answered([WordAnswer(word: 1, option: 0, meaning: written)]) }
        let result = await run([GlossBlock(text: word, words: [word])], script)
        #expect(result.results == [[expected]])
    }
}

struct BlockListTests {
    @Test func malformedEntriesKeepTheirPlace() {
        let message: [Any] = [
            ["text": "Bad block without words"],
            "not a block",
            ["text": "Aš skaitau knygą.", "words": ["skaitau"]],
            ["text": "Kasa uždaryta.", "words": ["kasa", "uždaryta"],
             "hints": [["lemma": "kasa", "options": ["cash register", "braid"]], NSNull()]],
        ]
        let blocks = GlossBlock.list(from: message)
        #expect(blocks == [
            GlossBlock(text: "Bad block without words", words: []),
            GlossBlock(text: "", words: []),
            GlossBlock(text: "Aš skaitau knygą.", words: ["skaitau"]),
            GlossBlock(text: "Kasa uždaryta.", words: ["kasa", "uždaryta"],
                       hints: [WordHint(lemma: "kasa", options: ["cash register", "braid"]), nil]),
        ])
    }

    @Test func aBlockCarriesItsEnglishTranslationWhenTheMessageHasOne() {
        let blocks = GlossBlock.list(from: [
            ["text": "Aš skaitau.", "words": ["skaitau"], "translation": "I am reading."],
            ["text": "Labas.", "words": ["labas"]],
        ] as [Any])
        #expect(blocks.map(\.translation) == ["I am reading.", nil])
    }

    @Test func missingBlocksGiveAnEmptyList() {
        #expect(GlossBlock.list(from: nil).isEmpty)
    }
}

struct PromptTests {
    @Test func aPromptHoldsTheSentencesOfItsWordsAndNoOthers() async {
        let block = GlossBlock(
            text: "Vilniaus senamiestis gražus. Lyja. Kaunas didelis.",
            words: ["kaunas", "senamiestis"]
        )
        let script = Script()
        _ = await run([block], script)
        #expect(script.prompts == ["""
        Text:
        Vilniaus senamiestis gražus. Kaunas didelis.

        Words:
        1. senamiestis
        2. kaunas

        """])
    }

    @Test func wordsBeyondTwentyGoInFurtherPromptsInOrder() async throws {
        let letters = Array("abcdefghij")
        let words = (0..<45).map { "ž" + String(letters[$0 / 10]) + String(letters[$0 % 10]) }
        let script = Script()
        _ = await run([GlossBlock(text: words.joined(separator: " "), words: words)], script)
        let asked = try script.prompts.map { prompt in
            let list = try #require(prompt.components(separatedBy: "Words:\n").last)
            return list.split(separator: "\n").compactMap { $0.split(separator: " ").last.map(String.init) }
        }
        #expect(asked.map(\.count) == [20, 20, 5])
        #expect(asked.flatMap(\.self) == words)
    }

    @Test func translatedSentencesGetAPromptOfTheirOwnBesideTheirEnglish() async {
        let script = Script()
        _ = await run([
            GlossBlock(text: "Apie 97 m. Tacitas rašė.", words: ["rašė"], translation: "Tacitus wrote around 97 AD."),
            GlossBlock(text: "Tu rašai.", words: ["rašai"], translation: "You are writing."),
            GlossBlock(text: "Labas.", words: ["labas"]),
        ], script)
        #expect(script.prompts == ["""
        Lithuanian:
        Apie 97 m. Tacitas rašė.
        Tu rašai.

        English:
        Tacitus wrote around 97 AD.
        You are writing.

        Words:
        rašė
        rašai

        """, """
        Text:
        Labas.

        Words:
        1. labas

        """])
    }

    @Test func matchesLandOnTheWordTheyName() async {
        let script = Script()
        _ = await run([GlossBlock(text: "Siejamas su upe.", words: ["siejamas", "upe"], translation: "Associated with a river.")], script)
        let answers = script.answers(from: [
            WordMatch(lithuanian: "Upe", english: "river"), WordMatch(lithuanian: "kita", english: "other"),
            WordMatch(lithuanian: "siejamas", english: "associated"),
        ])
        #expect(answers == [WordAnswer(word: 2, option: 0, meaning: "river"), WordAnswer(word: 1, option: 0, meaning: "associated")])
    }

    @Test func aPromptListsTheLemmaAndOptionsOfAWordToPick() async {
        let script = Script()
        _ = await run([
            GlossBlock(text: "Kasos uždarytos.", words: ["kasos", "uždarytos"],
                       hints: [WordHint(lemma: "kasa", options: ["braid", "cash register"]), nil])
        ], script)
        #expect(script.prompts == ["""
        Text:
        Kasos uždarytos.

        Words:
        1. kasos (form of kasa); options: 1) braid 2) cash register
        2. uždarytos

        """])
    }
}

struct AnswerTests {
    @Test func answersLandOnTheirBlockAndWordAndUnknownNumbersAreIgnored() async {
        let blocks = [
            GlossBlock(text: "Labas.", words: []),
            GlossBlock(text: "Penktadienio rytą.", words: ["rytą", "penktadienio"]),
        ]
        let script = Script { _, _ in
            .answered([
                WordAnswer(word: 1, option: 0, meaning: "Friday"),
                WordAnswer(word: 2, option: 0, meaning: "morning"),
                WordAnswer(word: 0, option: 0, meaning: "ignored"),
                WordAnswer(word: 9, option: 0, meaning: "ignored"),
            ])
        }
        let result = await run(blocks, script)
        #expect(result.results == [[], ["morning", "Friday"]])
    }

    @Test(arguments: [
        (2, "money desk", "cash register"),
        (0, "plait", "plait"),
        (7, "plait", "plait"),
    ])
    func aPickTakesItsOptionAndOtherwiseTheWrittenMeaning(option: Int, written: String, expected: String) async {
        let block = GlossBlock(text: "Kasa uždaryta.", words: ["kasa"],
                               hints: [WordHint(lemma: "kasa", options: ["braid", "cash register"])])
        let script = Script { _, _ in .answered([WordAnswer(word: 1, option: option, meaning: written)]) }
        let result = await run([block], script)
        #expect(result.results == [[expected]])
    }
}
