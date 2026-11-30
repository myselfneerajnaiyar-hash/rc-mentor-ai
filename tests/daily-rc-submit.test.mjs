import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import vm from "node:vm"
import ts from "typescript"

function fakeDatabase({ failFirstAnswerInsert = false, conflictOnAttemptInsert = false, correctAnswers, existingIncompleteAttempt = false } = {}) {
  const rows = {
    daily_rc_questions: [1, 2, 3, 4].map((number) => ({
      id: `q${number}`,
      daily_rc_set_id: "set-1",
      order_no: number,
      correct_answer: correctAnswers?.[number - 1] ?? "1",
      options: ["A", "B", "C", "D"],
    })),
    daily_rc_attempts: existingIncompleteAttempt ? [{
      id: "attempt-existing",
      user_id: "student-1",
      daily_rc_set_id: "set-1",
      completed_at: "2026-11-30T00:00:00.000Z",
      score: 0,
      accuracy: 0,
      correct_count: 0,
      incorrect_count: 0,
      unanswered_count: 4,
      composite_score: 0,
      time_taken: 0,
    }] : [],
    daily_rc_question_attempts: [],
  }
  const selects = []
  const completionAtAnswerInsert = []
  let nextId = 1
  let failAnswers = failFirstAnswerInsert
  let causeConflict = conflictOnAttemptInsert

  function from(table) {
    const filters = []
    let operation = "select"
    let payload
    let selectedColumns = "*"
    let limit = Infinity
    const query = {
      select(columns) { selectedColumns = columns || "*"; selects.push({ table, columns: selectedColumns }); return query },
      eq(key, value) { filters.push([key, value]); return query },
      order() { return query },
      limit(value) { limit = value; return query },
      insert(value) { operation = "insert"; payload = value; return query },
      delete() { operation = "delete"; return query },
      update(value) { operation = "update"; payload = value; return query },
      async single() {
        const result = await execute()
        return { ...result, data: Array.isArray(result.data) ? result.data[0] : result.data }
      },
      then(resolve, reject) { return execute().then(resolve, reject) },
    }
    function matching() {
      return rows[table].filter((row) => filters.every(([key, value]) => row[key] === value)).slice(0, limit)
    }
    async function execute() {
      if (operation === "select") return { data: matching(), error: null }
      if (operation === "insert") {
        if (table === "daily_rc_attempts" && causeConflict) {
          causeConflict = false
          rows.daily_rc_attempts.push({
            id: "attempt-from-conflict", user_id: "student-1", daily_rc_set_id: "set-1",
            score: 0, accuracy: 0, correct_count: 0, incorrect_count: 0,
            unanswered_count: 4, composite_score: 100, time_taken: 380, completed_at: "trigger-time",
          })
          return { data: null, error: { message: "duplicate student/set", code: "23505" } }
        }
        if (table === "daily_rc_question_attempts") completionAtAnswerInsert.push(rows.daily_rc_attempts.find((attempt) => attempt.id === payload[0]?.attempt_id)?.completed_at ?? null)
        if (table === "daily_rc_question_attempts" && (Array.isArray(payload) ? payload : [payload]).some((row) => Object.values(row).some((value) => typeof value === "string" && value.includes("\u0000")))) {
          return { data: null, error: { message: "unsupported Unicode escape sequence", code: "22P05" } }
        }
        if (table === "daily_rc_question_attempts" && failAnswers) {
          failAnswers = false
          return { data: null, error: { message: "simulated answer write failure", code: "XX000" } }
        }
        const inserted = (Array.isArray(payload) ? payload : [payload]).map((row) => ({
          ...row,
          ...(table === "daily_rc_attempts" ? { id: `attempt-${nextId++}`, completed_at: "trigger-time" } : {}),
        }))
        rows[table].push(...inserted)
        return { data: inserted, error: null }
      }
      if (operation === "delete") {
        const deleted = matching()
        rows[table] = rows[table].filter((row) => !deleted.includes(row))
        return { data: deleted, error: null }
      }
      if (operation === "update") {
        const updated = matching()
        updated.forEach((row) => Object.assign(row, payload))
        return { data: updated, error: null }
      }
      throw new Error(`Unsupported query operation: ${operation}`)
    }
    return query
  }
  return { rows, selects, completionAtAnswerInsert, client: { from } }
}

async function loadRoute(db) {
  const source = await readFile(new URL("../app/api/daily-rc-submit/route.js", import.meta.url), "utf8")
  const answerKey = await import("../lib/dailyRc/answerKey.js")
  const exports = {}
  const compiled = ts.transpileModule(source, {
    fileName: "daily-rc-submit/route.js",
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  })
  assert.equal(compiled.diagnostics.length, 0)
  vm.runInNewContext(compiled.outputText, {
    exports,
    console: { error() {}, warn() {} },
    require: (name) => {
      if (name === "next/server") return { NextResponse: { json: (body, options = {}) => ({ body, ...options }) } }
      if (name === "@/lib/tenant/requireCapability") return { requireCapability: async () => ({ ok: true, identity: { user: { id: "student-1" } } }) }
      if (name === "@/lib/supabaseAdmin") return { supabaseAdmin: db.client }
      if (name === "@/lib/dailyRc/answerKey") return answerKey
      throw new Error(`Unexpected dependency ${name}`)
    },
  })
  return exports
}

const answers = [
  { questionId: "q1", selectedIndex: 0 },
  { questionId: "q2", selectedIndex: 1 },
  { questionId: "q3", selectedIndex: null },
  { questionId: "q4", selectedIndex: 0 },
]
const request = (answerPayload = answers) => ({ json: async () => ({ challengeId: "set-1", timerMinutes: 8, timeLeft: 100, answers: answerPayload }) })

test("production-shaped 4-question submit scores from stored keys and persists all responses", async () => {
  const db = fakeDatabase()
  const route = await loadRoute(db)
  const result = await route.POST(request())

  assert.deepEqual(JSON.parse(JSON.stringify(result.body)), {
    success: true, attemptId: "attempt-1", correct: 2, incorrect: 1, unanswered: 1,
    accuracy: 67, score: 5, compositeScore: 600, timeUsed: 380,
  })
  assert.equal(db.rows.daily_rc_attempts.length, 1)
  assert.equal(db.rows.daily_rc_question_attempts.length, 4)
  assert.deepEqual(db.rows.daily_rc_question_attempts.map((row) => row.selected_option), ["A", "B", null, "A"])
  assert.deepEqual(db.rows.daily_rc_question_attempts.map((row) => row.correct_option), ["A", "A", "A", "A"])
  assert.ok(db.rows.daily_rc_question_attempts.every((row) => row.question_type === "unknown"))
  assert.deepEqual(db.completionAtAnswerInsert, [null])
  assert.ok(db.rows.daily_rc_attempts[0].completed_at)
  const questionSelect = db.selects.find((select) => select.table === "daily_rc_questions")
  assert.equal(questionSelect.columns, "id,correct_answer,options,daily_rc_set_id")
  assert.doesNotMatch(questionSelect.columns, /question_type/)
})

test("retry after answer-write failure repairs the same attempt and persists every response", async () => {
  const db = fakeDatabase({ failFirstAnswerInsert: true })
  const route = await loadRoute(db)
  const failed = await route.POST(request())
  assert.equal(failed.status, 500)
  assert.equal(db.rows.daily_rc_attempts.length, 1)
  assert.equal(db.rows.daily_rc_question_attempts.length, 0)
  assert.equal(db.rows.daily_rc_attempts[0].completed_at, null)
  assert.deepEqual(db.completionAtAnswerInsert, [null])

  const retried = await route.POST(request())
  assert.equal(retried.body.success, true)
  assert.equal(retried.body.attemptId, "attempt-1")
  assert.equal(db.rows.daily_rc_attempts.length, 1)
  assert.equal(db.rows.daily_rc_question_attempts.length, 4)
  assert.ok(db.rows.daily_rc_attempts[0].completed_at)
})

test("regression: letter answer keys avoid PostgreSQL 22P05 NUL escape failure", async () => {
  const db = fakeDatabase({ correctAnswers: ["A", "B", "C", "D"] })
  const route = await loadRoute(db)
  const result = await route.POST(request())

  assert.equal(result.body.success, true)
  assert.deepEqual(db.rows.daily_rc_question_attempts.map((row) => row.correct_option), ["A", "B", "C", "D"])
  assert.equal(JSON.stringify(db.rows.daily_rc_question_attempts).includes("\\u0000"), false)
})

test("malformed stored answer key is rejected before creating an attempt", async () => {
  const db = fakeDatabase({ correctAnswers: ["not-an-option", "1", "1", "1"] })
  const route = await loadRoute(db)
  const result = await route.POST(request())

  assert.equal(result.status, 500)
  assert.match(result.body.error, /invalid answer key/i)
  assert.equal(db.rows.daily_rc_attempts.length, 0)
  assert.equal(db.rows.daily_rc_question_attempts.length, 0)
})

test("retry repairs the confirmed completed attempt with zero response rows", async () => {
  const db = fakeDatabase({ existingIncompleteAttempt: true })
  const route = await loadRoute(db)
  const result = await route.POST(request())

  assert.equal(result.body.success, true)
  assert.equal(result.body.attemptId, "attempt-existing")
  assert.equal(db.rows.daily_rc_attempts.length, 1)
  assert.equal(db.rows.daily_rc_question_attempts.length, 4)
  assert.deepEqual(db.completionAtAnswerInsert, [null])
  assert.ok(db.rows.daily_rc_attempts[0].completed_at)
})

test("retry finalizes existing saved responses without replacing them", async () => {
  const db = fakeDatabase({ existingIncompleteAttempt: true })
  db.rows.daily_rc_attempts[0].completed_at = null
  db.rows.daily_rc_question_attempts.push(
    { attempt_id: "attempt-existing", question_id: "q1", selected_option: "A" },
    { attempt_id: "attempt-existing", question_id: "q2", selected_option: "A" },
    { attempt_id: "attempt-existing", question_id: "q3", selected_option: "B" },
    { attempt_id: "attempt-existing", question_id: "q4", selected_option: null },
  )
  const route = await loadRoute(db)
  const result = await route.POST(request([{ questionId: "q1", selectedIndex: 3 }, ...answers.slice(1)]))

  assert.deepEqual(JSON.parse(JSON.stringify(result.body)), {
    success: true, attemptId: "attempt-existing", correct: 2, incorrect: 1, unanswered: 1,
    accuracy: 67, score: 5, compositeScore: 600, timeUsed: 380,
  })
  assert.equal(db.rows.daily_rc_question_attempts.length, 4)
  assert.ok(db.rows.daily_rc_attempts[0].completed_at)
  assert.deepEqual(db.completionAtAnswerInsert, [])
})

test("duplicate submit reuses the completed attempt without changing saved responses", async () => {
  const db = fakeDatabase()
  const route = await loadRoute(db)
  const first = await route.POST(request())
  const savedResponses = JSON.stringify(db.rows.daily_rc_question_attempts)
  const duplicate = await route.POST(request([{ questionId: "q1", selectedIndex: 3 }, ...answers.slice(1)]))

  assert.equal(duplicate.body.attemptId, first.body.attemptId)
  assert.equal(duplicate.body.score, first.body.score)
  assert.equal(db.rows.daily_rc_attempts.length, 1)
  assert.equal(JSON.stringify(db.rows.daily_rc_question_attempts), savedResponses)
})

test("unique attempt conflict reuses and repairs the winning attempt", async () => {
  const db = fakeDatabase({ conflictOnAttemptInsert: true })
  const route = await loadRoute(db)
  const submitted = await route.POST(request())

  assert.equal(submitted.body.success, true)
  assert.equal(submitted.body.attemptId, "attempt-from-conflict")
  assert.equal(db.rows.daily_rc_attempts.length, 1)
  assert.equal(db.rows.daily_rc_question_attempts.length, 4)
  assert.equal(db.rows.daily_rc_attempts[0].correct_count, 2)
})

test("invalid or duplicate question IDs are rejected before attempt creation", async () => {
  const db = fakeDatabase()
  const route = await loadRoute(db)
  const result = await route.POST(request([
    { questionId: "q1", selectedIndex: 0 },
    { questionId: "q1", selectedIndex: 1 },
    { questionId: "q3", selectedIndex: null },
    { questionId: "q4", selectedIndex: 0 },
  ]))
  assert.equal(result.status, 400)
  assert.equal(db.rows.daily_rc_attempts.length, 0)
})
