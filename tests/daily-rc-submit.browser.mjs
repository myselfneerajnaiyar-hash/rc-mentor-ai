import assert from "node:assert/strict"
import { chromium } from "playwright-core"
import { readFile } from "node:fs/promises"
import dotenv from "dotenv"

const env = dotenv.parse(await readFile(".env.local"))
const projectRef = new URL(env.NEXT_PUBLIC_SUPABASE_URL).hostname.split(".")[0]
const base = process.env.DAILY_RC_TEST_URL || "http://localhost:3112"
const browser = await chromium.launch({ executablePath: "C:/Users/NERAJ/.cache/puppeteer/chrome/win64-146.0.7680.76/chrome-win64/chrome.exe", headless: true })
const user = { id: "11111111-1111-4111-8111-111111111111", email: "daily-rc@example.test" }
const session = { access_token: "local-audit-only", refresh_token: "local-audit-only", token_type: "bearer", expires_at: Math.floor(Date.now() / 1000) + 86400, expires_in: 86400, user }
const profile = { user_id: user.id, name: "RC Student", exam: "CAT", streak_count: 0, daily_rc_streak: 0, is_premium: true, birbal_credits: 30 }
const challengeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const attemptId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const challenge = { id: challengeId, title: "Daily Reading Challenge", challenge_date: "2026-11-27", timer_minutes: 8, passage: "Careful readers distinguish evidence from assumptions. ".repeat(24) }
const questions = [1, 2, 3, 4].map((number) => ({ id: `q${number}`, daily_rc_set_id: challengeId, order_no: number, question_text: `What does the passage suggest? (${number})`, options: ["Evidence matters", "All claims are true", "Reading is unnecessary", "Assumptions prove claims"], correct_answer: "1", question_type: "inference" }))
const calls = []
let failNextSubmission = true
let savedAttempt = null
let savedAnswers = []
function persistSubmission(payload) {
  savedAnswers = payload.answers.map((answer, index) => ({ attempt_id: attemptId, question_id: `q${index + 1}`, selected_option: answer.selectedIndex == null ? null : String.fromCharCode(65 + answer.selectedIndex) }))
  savedAttempt = { id: attemptId, daily_rc_set_id: challengeId, correct_count: 1, incorrect_count: 0, unanswered_count: 3, accuracy: 100, score: 3, composite_score: 780, time_taken: 0, completed_at: new Date().toISOString(), user_id: user.id }
}
const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
await context.addInitScript(({ projectRef, session }) => localStorage.setItem(`sb-${projectRef}-auth-token`, JSON.stringify(session)), { projectRef, session })
await context.route("**/*", async (route) => {
  const request = route.request()
  const url = new URL(request.url())
  const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/rest/") || url.pathname.startsWith("/auth/")) calls.push({ path: url.pathname, method: request.method(), body: request.postDataJSON?.() })
  if (url.pathname === "/api/daily-rc-submit" && request.method() === "POST") {
    const payload = request.postDataJSON()
    if (failNextSubmission) {
      failNextSubmission = false
      // Simulate a committed save whose response was lost in transit.
      persistSubmission(payload)
      return route.abort("failed")
    }
    persistSubmission(payload)
    return json({ success: true, attemptId, correct: 1, incorrect: 0, unanswered: 3, accuracy: 100, score: 3, compositeScore: 780, timeUsed: 0 })
  }
  if (url.pathname === "/api/daily-rc-review") return json({ attempt: savedAttempt, rcSet: challenge, questions, responses: savedAnswers })
  if (url.pathname === "/api/product-tour") return json({ completed: true })
  if (url.pathname === "/api/tenant-context") return json({ tenant: { kind: "b2c" }, branding: { brandName: "Auctor", primaryColor: "#4f46e5", secondaryColor: "#0ea5e9", isInstitute: false } })
  if (url.pathname === "/api/session-context") return json({ user, profile, tenant: { kind: "b2c" }, exam: "CAT", capabilities: { exam: "CAT", isCAT: true, showDailyRC: true, showCATSectionals: true }, entitlement: { hasAccess: true, isPremium: true }, access: "allowed" })
  if (url.pathname === "/auth/v1/user") return json(user)
  if (url.pathname === "/auth/v1/token") return json(session)
  if (url.pathname.startsWith("/rest/v1/")) {
    const table = url.pathname.split("/").at(-1)
    const single = request.headers().accept?.includes("object")
    if (table === "daily_rc_sets") return json(single ? challenge : [challenge])
    if (table === "daily_rc_questions") return json(questions)
    if (table === "daily_rc_attempts") return json(single ? savedAttempt : savedAttempt ? [savedAttempt] : [])
    if (table === "daily_rc_question_attempts") return json(savedAnswers)
    if (table === "profiles") return json(single ? profile : [profile])
    return json(single ? null : [])
  }
  if (url.origin === base) return route.continue()
  return route.abort()
})

const page = await context.newPage()
const pageErrors = []
page.on("pageerror", (error) => pageErrors.push(error.message))
page.on("dialog", (dialog) => dialog.accept())
page.setDefaultTimeout(15000)

try {
  await page.goto(`${base}/daily-challenge/test`, { waitUntil: "commit" })
  await page.getByRole("tab", { name: "Questions" }).click()
  await page.getByRole("button", { name: /A Evidence matters/ }).first().click()
  const submit = page.getByRole("button", { name: "Submit Answers", exact: true }).first()
  await submit.evaluate((button) => { button.click(); button.click(); })
  await page.getByRole("button", { name: "Retry", exact: true }).waitFor()
  await page.getByText(/couldn't confirm whether the server finished saving/i).waitFor()
  assert.equal(await page.getByRole("button", { name: /A Evidence matters/ }).first().getAttribute("aria-pressed"), "true")
  assert.equal(calls.filter((call) => call.path === "/api/daily-rc-submit").length, 1)

  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await page.waitForURL(new RegExp(`/daily-challenge/result\\?attemptId=${attemptId}`))
  const submitRequest = calls.find((call) => call.path === "/api/daily-rc-submit")
  assert.equal(submitRequest.body.answers[0].selectedIndex, 0)
  assert.equal(submitRequest.body.answers.length, questions.length)
  assert.equal(calls.filter((call) => call.path === "/api/daily-rc-submit").length, 2, "the retry reuses one logical submission after an ambiguous network failure")

  await page.goto(`${base}/daily-challenge/test`, { waitUntil: "commit" })
  await page.getByRole("heading", { name: "Challenge complete" }).waitFor()
  await page.getByRole("button", { name: "Review Attempt" }).click()
  await page.waitForURL(new RegExp(`/rc-session/${attemptId}`))
  await page.getByRole("heading", { name: "RC Diagnosis Report" }).waitFor()
  await page.reload({ waitUntil: "commit" })
  await page.getByRole("heading", { name: "RC Diagnosis Report" }).waitFor()
  assert.deepEqual(pageErrors, [])
  assert.equal(savedAnswers.length, 4)
  console.log("PASS: answer selection, failed-submit recovery, successful retry, persisted responses, completed-attempt reload and result screen")
} finally {
  await browser.close()
}
