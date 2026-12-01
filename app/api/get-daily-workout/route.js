export const dynamic = "force-dynamic";

import { NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"

const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
})

function getDailyWorkoutDate() {
  const parts = Object.fromEntries(dateFormatter.formatToParts(new Date()).map(({ type, value }) => [type, value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

function answerIndex(value) {
  if (Number.isInteger(value) && value >= 0 && value <= 3) return value
  if (typeof value !== "string") return null
  const normalized = value.trim().toUpperCase()
  if (/^[A-D]$/.test(normalized)) return normalized.charCodeAt(0) - 65
  if (/^[0-3]$/.test(normalized)) return Number(normalized)
  return null
}

function normalizeQuestion(item, fallbackSkill) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item
  const word = typeof item.word === "string" ? item.word.trim() : ""
  return {
    ...item,
    paragraph: item.paragraph || item.context || "",
    question: item.question || item.q || (word ? `Choose the closest meaning of “${word}”.` : ""),
    correctIndex: answerIndex(item.correctIndex ?? item.answer),
    skill: item.skill || fallbackSkill,
    explanation: item.explanation || item.meaning || "",
  }
}

function normalizeWorkout(content) {
  if (!content || typeof content !== "object" || Array.isArray(content)) return content
  if (["speed", "vocab", "rc1", "rc2", "micro"].every((key) => Array.isArray(content[key]?.questions))) return content
  const vocab = Array.isArray(content.vocab) ? content.vocab : content.vocabItems
  if (!Array.isArray(content.speedItems) || !Array.isArray(vocab) || !Array.isArray(content.micro)) return content
  return {
    ...content,
    speed: { questions: content.speedItems.map((item) => normalizeQuestion(item, "speed_comprehension")) },
    vocab: { questions: vocab.map((item) => normalizeQuestion(item, "vocabulary_in_context")) },
    rc1: { ...content.rc1, questions: content.rc1?.questions?.map((item) => normalizeQuestion(item, "reading_comprehension")) },
    rc2: { ...content.rc2, questions: content.rc2?.questions?.map((item) => normalizeQuestion(item, "reading_comprehension")) },
    micro: { questions: content.micro.map((item) => normalizeQuestion(item, "micro_skill")) },
  }
}

function hasWorkoutStructure(content) {
  if (!content || typeof content !== "object" || Array.isArray(content)) return false
  const sections = ["speed", "vocab", "rc1", "rc2", "micro"]
  if (!sections.every((section) => Array.isArray(content[section]?.questions) && content[section].questions.length > 0)) return false
  if (!["rc1", "rc2"].every((section) => typeof content[section].passage === "string" && content[section].passage.trim())) return false
  return sections.every((section) => content[section].questions.every((question) =>
    typeof question?.question === "string" && question.question.trim() && Array.isArray(question.options) &&
    question.options.length === 4 && Number.isInteger(question.correctIndex) && question.correctIndex >= 0 && question.correctIndex <= 3
  ))
}

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)



export async function GET() {
  try {
    const today = getDailyWorkoutDate()

    const { data, error } = await supabase
      .from("daily_workout_templates")
      .select("content")
      .eq("workout_date", today)
      .eq("mode", "normal")
      .maybeSingle()

    if (error) {
      console.error("Daily workout lookup failed:", { date: today, code: error.code })
      return NextResponse.json({
        code: "WORKOUT_LOOKUP_FAILED",
        error: "Today's workout could not be checked. Please retry shortly.",
      }, { status: 500, headers: { "Cache-Control": "no-store" } })
    }

    if (!data) {
      return NextResponse.json({
        code: "WORKOUT_NOT_FOUND",
        error: "Today's workout is not available yet. Please try another activity and check back later.",
      }, { status: 404, headers: { "Cache-Control": "no-store" } })
    }

    const content = normalizeWorkout(data.content)
    if (!hasWorkoutStructure(content)) {
      console.error("Daily workout content failed structural validation:", { date: today })
      return NextResponse.json({
        code: "WORKOUT_CONTENT_INVALID",
        error: "Today's workout is temporarily unavailable. Please try again later.",
      }, { status: 503, headers: { "Cache-Control": "no-store" } })
    }

    return NextResponse.json(content, { headers: { "Cache-Control": "no-store" } })

  } catch (err) {
    console.error("Fetch error:", err)

    return NextResponse.json({
      error: "Something went wrong"
    }, { status: 500 })
  }
}
