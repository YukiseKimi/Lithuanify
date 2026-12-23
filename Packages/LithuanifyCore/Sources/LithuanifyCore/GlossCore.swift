import Foundation
import FoundationModels

public struct WordHint: Sendable, Equatable {
    public let lemma: String?
    public let options: [String]

    public init(lemma: String?, options: [String]) {
        self.lemma = lemma
        self.options = options
    }

    init?(message: Any?) {
        guard let item = message as? [String: Any],
              let options = item["options"] as? [String], !options.isEmpty else { return nil }
        self.init(lemma: item["lemma"] as? String, options: options)
    }
}

public struct GlossBlock: Sendable, Equatable {
    public let text: String
    public let words: [String]
    public let hints: [WordHint?]
    /// A machine translation of `text`, one sentence, into English (Google
    /// Translate, when the reader turned it on). The model then finds each word
    /// in it instead of translating the word itself.
    public let translation: String?

    public init(text: String, words: [String], hints: [WordHint?] = [], translation: String? = nil) {
        self.text = text
        self.words = words
        self.hints = words.indices.map { hints.indices.contains($0) ? hints[$0] : nil }
        self.translation = translation
    }

    public static func list(from message: Any?) -> [GlossBlock] {
        let entries = message as? [Any] ?? []
        return entries.map { entry in
            let item = entry as? [String: Any]
            return GlossBlock(
                text: item?["text"] as? String ?? "",
                words: item?["words"] as? [String] ?? [],
                hints: (item?["hints"] as? [Any] ?? []).map(WordHint.init(message:)),
                translation: (item?["translation"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            )
        }
    }
}

@Generable
public struct WordAnswer: Sendable, Equatable {
    @Guide(description: "The number of the word in the list")
    public var word: Int
    @Guide(description: "The number of the option that fits, or 0 when the word has no options or none fits")
    public var option: Int
    @Guide(description: "A short English meaning of the word as used in the text, 1 to 3 words")
    public var meaning: String

    public init(word: Int, option: Int, meaning: String) {
        self.word = word
        self.option = option
        self.meaning = meaning
    }
}

@Generable
public struct GlossAnswer: Sendable {
    @Guide(description: "One answer for each numbered word")
    public var words: [WordAnswer]
}

/// One word found in the English translation. The model copies the Lithuanian
/// word first: it loses its place in a list of numbers.
@Generable
public struct WordMatch: Sendable, Equatable {
    @Guide(description: "The Lithuanian word, copied from the list")
    public var lithuanian: String
    @Guide(description: "The English word or words from the translation that translate it, 1 to 3 words, or - when the translation leaves it out")
    public var english: String

    public init(lithuanian: String, english: String) {
        self.lithuanian = lithuanian
        self.english = english
    }
}

@Generable
public struct MatchAnswer: Sendable {
    @Guide(description: "One answer for each listed word, in order")
    public var words: [WordMatch]
}

public enum GlossCore {

    public static let instructions = """
    You help an English speaker read Lithuanian. The user gives a Lithuanian \
    text and a numbered list of words from it. For each numbered word, give a \
    short English meaning (1-3 words) that fits how the word is used in the \
    text. When a word lists options, give the number of the option that fits \
    the text; give 0 when none fits. When an English translation is given, \
    find each listed word in it instead: copy the English word or words that \
    translate it (1-3 words), matched by meaning, not by position. Never \
    repeat the Lithuanian word as its own meaning.
    """

    // content.js sizes its requests to fit one job (REFINE_MAX_WORDS and
    // REFINE_MAX_CONTEXT), so meanings show after each turn.
    static let maxWordsPerJob = 20
    static let maxContextWords = 60
    static let maxGlossWords = 3

    struct Target: Sendable, Equatable {
        let block: Int
        let word: Int
        let text: String
        var hint: WordHint? = nil
    }

    public struct Job: Sendable, Equatable {
        var context: [String] = []
        var contextWords = 0
        var targets: [Target] = []
        /// The English of each sentence in `context`, when the blocks have it. A
        /// job never mixes blocks that have a translation with blocks that don't.
        var translations: [String] = []

        /// Whether the model matches words to a translation (`MatchAnswer`)
        /// instead of giving meanings (`GlossAnswer`).
        public var isTranslated: Bool { !translations.isEmpty }

        /// The answers for the words the model matched, by their number in this job.
        public func answers(from matches: [WordMatch]) -> [WordAnswer] {
            var open = Array(targets.indices)
            return matches.compactMap { match in
                let word = match.lithuanian.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
                guard let place = open.firstIndex(where: { targets[$0].text.lowercased() == word }) else { return nil }
                return WordAnswer(word: open.remove(at: place) + 1, option: 0, meaning: match.english)
            }
        }
    }

    public static func prompt(for job: Job) -> String {
        if job.isTranslated {
            return """
            Lithuanian:
            \(job.context.joined(separator: "\n"))

            English:
            \(job.translations.joined(separator: "\n"))

            Words:
            \(job.targets.map(\.text).joined(separator: "\n"))

            """
        }
        var prompt = "Text:\n\(job.context.joined(separator: " "))\n\n"
        prompt += "Words:\n"
        for (n, target) in job.targets.enumerated() {
            prompt += "\(n + 1). \(target.text)"
            if let hint = target.hint {
                if let lemma = hint.lemma, lemma != target.text { prompt += " (form of \(lemma))" }
                let options = hint.options.enumerated().map { "\($0 + 1)) \($1)" }.joined(separator: " ")
                prompt += "; options: \(options)"
            }
            prompt += "\n"
        }
        return prompt
    }

    static func apply(_ answers: [WordAnswer], of job: Job, to results: inout [[String]]) {
        for answer in answers {
            let index = answer.word - 1
            guard job.targets.indices.contains(index) else { continue }
            let target = job.targets[index]
            let options = target.hint?.options ?? []
            let meaning = options.indices.contains(answer.option - 1)
                ? options[answer.option - 1]
                : clean(answer.meaning, word: target.text)
            guard !meaning.isEmpty else { continue }
            results[target.block][target.word] = meaning
        }
    }

    private static func clean(_ gloss: String, word: String) -> String {
        let source = fold(word)
        let parts = joinAbbreviations(gloss.components(separatedBy: ". "))
            .map { $0.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)) }
            .filter { !$0.isEmpty }
        let english = parts.filter { part in
            !fold(part).split(whereSeparator: { !$0.isLetter }).contains { String($0) == source }
        }
        let pick = english.last ?? parts.last ?? ""
        // The model writes "none" for a word it cannot translate.
        if nonAnswers.contains(pick.lowercased()) { return "" }
        return pick.split(separator: " ").prefix(maxGlossWords).joined(separator: " ")
    }

    private static let nonAnswers: Set<String> = ["none", "n/a", "unknown", "no meaning"]

    private static func joinAbbreviations(_ pieces: [String]) -> [String] {
        var joined: [String] = []
        var pending: String?
        for (n, piece) in pieces.enumerated() {
            let part = pending.map { "\($0). \(piece)" } ?? piece
            let word = piece.split(separator: " ").last.map(String.init) ?? ""
            if isAbbreviation(word) && n < pieces.count - 1 {
                pending = part
            } else {
                joined.append(part)
                pending = nil
            }
        }
        return joined
    }

    private static let abbreviations: Set<String> = ["St", "Dr", "Mr", "Mrs", "Ms", "Mt", "Jr", "Sr", "Ave", "Rd", "Prof"]

    private static func isAbbreviation(_ word: String) -> Bool {
        abbreviations.contains(word)
    }

    private static func fold(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    }

    static func makeJobs(_ blocks: [GlossBlock]) -> [Job] {
        var jobs: [Job] = []
        var current = Job()

        func flush() {
            if !current.targets.isEmpty { jobs.append(current) }
            current = Job()
        }

        for (b, block) in blocks.enumerated() {
            // A translated block is one sentence, which must stay beside its English.
            let sentences = block.translation == nil ? splitIntoSentences(block.text) : [block.text]
            if current.isTranslated != (block.translation != nil) { flush() }
            var remaining = Dictionary(block.words.enumerated().map { ($1, $0) },
                                       uniquingKeysWith: { first, _ in first })

            for (s, sentence) in sentences.enumerated() {
                let tokens = sentence.lowercased().split(whereSeparator: { !$0.isLetter }).map(String.init)
                var targets: [Target] = []
                for token in tokens {
                    if let w = remaining.removeValue(forKey: token) {
                        targets.append(Target(block: b, word: w, text: block.words[w], hint: block.hints[w]))
                    }
                }
                if s == sentences.count - 1 {
                    for (word, w) in remaining.sorted(by: { $0.value < $1.value }) {
                        targets.append(Target(block: b, word: w, text: word, hint: block.hints[w]))
                    }
                    remaining.removeAll()
                }
                if targets.isEmpty { continue }

                let wordCount = max(tokens.count, 1)
                var start = 0
                while start < targets.count {
                    let slice = targets[start..<min(start + maxWordsPerJob, targets.count)]
                    if !current.targets.isEmpty &&
                        (current.targets.count + slice.count > maxWordsPerJob ||
                         current.contextWords + wordCount > maxContextWords) {
                        flush()
                    }
                    current.context.append(sentence.trimmingCharacters(in: .whitespacesAndNewlines))
                    if let translation = block.translation { current.translations.append(translation) }
                    current.contextWords += wordCount
                    current.targets.append(contentsOf: slice)
                    start += slice.count
                }
            }
        }
        flush()
        return jobs
    }

    private static func splitIntoSentences(_ text: String, maxWords: Int = 40) -> [String] {
        var sentences: [String] = []
        var current = ""
        for ch in text {
            current.append(ch)
            if ch == "." || ch == "!" || ch == "?" || ch == ";" || ch == "\n" {
                sentences.append(current)
                current = ""
            }
        }
        if !current.isEmpty { sentences.append(current) }

        var chunks: [String] = []
        for sentence in sentences {
            if sentence.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            let words = sentence.split(separator: " ", omittingEmptySubsequences: true)
            if words.count <= maxWords {
                chunks.append(sentence)
            } else {
                var i = 0
                while i < words.count {
                    chunks.append(words[i..<min(i + maxWords, words.count)].joined(separator: " "))
                    i += maxWords
                }
            }
        }
        return chunks.isEmpty ? [text] : chunks
    }
}
