import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import vm from "node:vm"
import ts from "typescript"

function fakeDatabase({ failFirstAnswerInsert = false, conflictOnAttemptInsert = false } = {}) {
  const rows = {
    daily_rc_questions: [1, 2, 3, 4].map((number) => ({
      id: `q${number}`,
      daily_rc_set_id: "set-1",
      order_no: number,
      correct_answer: "1",
      options: ["A", "B", "C", "D"],
    })),
    daily_rc_attempts: [],
    daily_rc_question_attempts: [],
  }
  const selects = []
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
            unanswered_count: 4, composite_score: 100, time_taken: 380,
          })
          return { data: null, error: { message: "duplicate student/set", code: "23505" } }
        }
        if (table === "daily_rc_question_attempts" && failAnswers) {
          failAnswers = false
          return { data: null, error: { message: "simulated answer write failure", code: "XX000" } }
        }
        const inserted = (Array.isArray(payload) ? payload : [payload]).map((row) => ({
          ...row,
          ...(table === "daily_rc_attempts" ? { id: `attempt-${nextId++}` } : {}),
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
  return { rows, selects, client: { from } }
}

async function loadRoute(db) {
  const source = await readFile(new URL("../app/api/daily-rc-submit/route.js", import.meta.url), "utf8")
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
  assert.ok(db.rows.daily_rc_question_attempts.every((row) => row.question_type === "unknown"))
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

  const retried = await route.POST(request())
  assert.equal(retried.body.success, true)
  assert.equal(retried.body.attemptId, "attempt-1")
  assert.equal(db.rows.daily_rc_attempts.length, 1)
  assert.equal(db.rows.daily_rc_question_attempts.length, 4)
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
