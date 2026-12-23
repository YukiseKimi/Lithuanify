import LithuanifyCore

/// Answers each job by the script, and logs which session got which job.
final class Script {
    var log: [(session: Int, job: Int)] = []
    /// The prompt of each job, in the order the jobs first came.
    var prompts: [String] { jobs.map(GlossCore.prompt(for:)) }
    /// The answers that the first job reads from the model's matches.
    func answers(from matches: [WordMatch]) -> [WordAnswer] { jobs.first?.answers(from: matches) ?? [] }
    private let outcome: (_ session: Int, _ job: Int) -> GlossOutcome
    private var sessions = 0
    private var jobs: [GlossCore.Job] = []

    init(_ outcome: @escaping (_ session: Int, _ job: Int) -> GlossOutcome = { _, _ in .answered([]) }) {
        self.outcome = outcome
    }

    func session() -> FakeSession {
        sessions += 1
        return FakeSession(id: sessions, script: self)
    }

    func answer(_ job: GlossCore.Job, on session: Int) -> GlossOutcome {
        let n = jobs.firstIndex(of: job) ?? jobs.count
        if n == jobs.count { jobs.append(job) }
        log.append((session, n))
        return outcome(session, n)
    }
}

struct FakeSession: GlossSession {
    let id: Int
    let script: Script

    func answer(_ job: GlossCore.Job) async -> GlossOutcome {
        script.answer(job, on: id)
    }
}

func run(_ blocks: [GlossBlock], _ script: Script) async -> GlossRun {
    await Glosser.gloss(blocks, first: script.session(), fresh: script.session)
}
