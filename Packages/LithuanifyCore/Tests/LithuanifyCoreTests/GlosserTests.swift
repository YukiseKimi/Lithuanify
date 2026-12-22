import LithuanifyCore
import Testing

private let wordsPerJob = 20

/// One block per job: each has as many words as a job holds, so no two share a job.
private func blocks(_ count: Int) -> [GlossBlock] {
    (0..<count).map { b in
        let words = (0..<wordsPerJob).map { w in "žodis" + String(repeating: "a", count: b + 1) + String(repeating: "b", count: w + 1) }
        return GlossBlock(text: words.joined(separator: " ") + ".", words: words)
    }
}

struct GlosserTests {
    @Test func eachJobIsAskedOnceAndAnAnswerFillsItsWords() async {
        let input = blocks(2)
        let script = Script { _, job in .answered([WordAnswer(word: 1, option: 0, meaning: "word \(job)")]) }
        let result = await run(input, script)
        #expect(script.log.map(\.job) == [0, 1])
        #expect(result.ok == [true, true])
        #expect(result.rateLimited == false)
        #expect(result.results[0][0] == "word 0")
        #expect(result.results[1][0] == "word 1")
    }

    @Test func aSessionIsReplacedAfterFourTurns() async {
        let script = Script()
        _ = await run(blocks(5), script)
        #expect(script.log.map(\.session) == [1, 1, 1, 1, 2])
    }

    @Test func aFailedJobOnAUsedSessionIsAskedOnceMoreOnAFreshOne() async {
        let script = Script { session, job in job == 1 && session == 1 ? .failed : .answered([]) }
        let result = await run(blocks(3), script)
        #expect(script.log.map(\.session) == [1, 1, 2, 2])
        #expect(script.log.map(\.job) == [0, 1, 1, 2])
        #expect(result.ok == [true, true, true])
    }

    @Test func aJobThatFailsOnAFreshSessionMarksItsBlockForTheCallerToRetry() async {
        let script = Script { _, job in job == 0 ? .failed : .answered([]) }
        let result = await run(blocks(2), script)
        #expect(script.log.map(\.job) == [0, 1])
        #expect(result.ok == [false, true])
    }

    @Test func aRefusedJobIsNotAskedAgainAndItsWordsStayWithoutAMeaning() async {
        let script = Script { _, job in job == 1 ? .refused : .answered([]) }
        let result = await run(blocks(3), script)
        #expect(script.log.map(\.job) == [0, 1, 2])
        #expect(result.ok == [true, true, true])
        #expect(result.results[1] == Array(repeating: "", count: wordsPerJob))
    }

    @Test func aRateLimitStopsTheRunAndMarksEveryBlockNotYetAnswered() async {
        let script = Script { _, job in job == 1 ? .rateLimited : .answered([]) }
        let result = await run(blocks(3), script)
        #expect(script.log.map(\.job) == [0, 1])
        #expect(result.ok == [true, false, false])
        #expect(result.rateLimited)
    }

    @Test func aBlockWithNoWordsIsNotSentToTheModel() async {
        let script = Script()
        let result = await run([GlossBlock(text: "Aš.", words: [])], script)
        #expect(script.log.isEmpty)
        #expect(result.ok == [true])
    }
}
