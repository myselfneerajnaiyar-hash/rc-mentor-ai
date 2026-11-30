import { NextResponse } from "next/server"
import { requireCapability } from "@/lib/tenant/requireCapability"
import { supabaseAdmin } from "@/lib/supabaseAdmin"

export const dynamic = "force-dynamic"

const optionLetter = (index) => {
  if (index == null) return null
  if (!Number.isInteger(index) || index < 0 || index > 25) throw new Error("Invalid option index")
  return String.fromCharCode(65 + index)
}

function normalizeCorrectAnswer(value, optionCount) {
  let index = null
  if (typeof value === "number" && Number.isInteger(value)) {
    index = value - 1
  } else if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    index = Number(value) - 1
  } else if (typeof value === "string" && /^[A-D]$/i.test(value)) {
    index = value.toUpperCase().charCodeAt(0) - 65
  }

  if (!Number.isInteger(index) || index < 0 || index >= optionCount) return null
  return index
}

export async function POST(request) {
  let phase = "authentication"
  let setId = null
  try {
    const access = await requireCapability(request, "showDailyRC")
    if (!access.ok) return NextResponse.json({ error: access.status === 401 ? "Authentication required" : "Daily RC is not available for your exam" }, { status: access.status })

    phase = "request_validation"
    let body
    try { body = await request.json() }
    catch { return NextResponse.json({ error: "Submission payload is invalid. Your answers remain on this device; retry after reloading." }, { status: 400 }) }
    setId = typeof body.challengeId === "string" ? body.challengeId : ""
    if (!setId || !Array.isArray(body.answers)) {
      return NextResponse.json({ error: "Challenge and answers are required" }, { status: 400 })
    }

    phase = "load_questions"
    // `question_type` is not a column in the production daily_rc_questions table.
    const { data: questions, error: questionError } = await supabaseAdmin
      .from("daily_rc_questions")
      .select("id,correct_answer,options,daily_rc_set_id")
      .eq("daily_rc_set_id", setId)
      .order("order_no", { ascending: true })
    if (questionError) throw questionError
    if (!questions?.length || body.answers.length !== questions.length) {
      return NextResponse.json({ error: "This challenge's question set is unavailable. Please reload and retry." }, { status: 409 })
    }

    phase = "validate_answer_keys"
    const correctIndexes = new Map()
    for (const question of questions) {
      const optionCount = Array.isArray(question.options) ? question.options.length : 4
      const correctIndex = normalizeCorrectAnswer(question.correct_answer, optionCount)
      if (correctIndex === null) {
        throw Object.assign(new Error("Challenge contains an invalid answer key"), { code: "INVALID_ANSWER_KEY", questionId: question.id })
      }
      correctIndexes.set(question.id, correctIndex)
    }

    phase = "request_validation"
    const answersByQuestion = new Map()
    for (const answer of body.answers) {
      if (!answer || typeof answer.questionId !== "string" || answersByQuestion.has(answer.questionId)) {
        return NextResponse.json({ error: "One or more answers are invalid. Please review your selections and retry." }, { status: 400 })
      }
      answersByQuestion.set(answer.questionId, answer.selectedIndex)
    }
    if (answersByQuestion.size !== questions.length || questions.some((question) => {
      if (!answersByQuestion.has(question.id)) return true
      const selected = answersByQuestion.get(question.id)
      const optionCount = Array.isArray(question.options) ? question.options.length : 4
      return selected !== null && (!Number.isInteger(selected) || selected < 0 || selected >= optionCount)
    })) {
      return NextResponse.json({ error: "One or more answers are invalid. Please review your selections and retry." }, { status: 400 })
    }

    const correct = questions.reduce((count, question) => count + (answersByQuestion.get(question.id) === correctIndexes.get(question.id) ? 1 : 0), 0)
    const unanswered = questions.reduce((count, question) => count + (answersByQuestion.get(question.id) === null ? 1 : 0), 0)
    const incorrect = questions.length - correct - unanswered
    const totalTime = Math.max(1, Number(body.timerMinutes) || 8) * 60
    const timeLeft = Math.max(0, Math.min(totalTime, Number(body.timeLeft) || 0))
    const timeUsed = totalTime - timeLeft
    const accuracy = correct + incorrect === 0 ? 0 : Math.round((correct / (correct + incorrect)) * 100)
    const score = correct * 3 - incorrect
    const compositeScore = score * 100 + timeLeft
    const userId = access.identity.user.id

    phase = "lookup_attempt"
    const { data: existingAttempts, error: existingError } = await supabaseAdmin
      .from("daily_rc_attempts")
      .select("id,score,accuracy,correct_count,incorrect_count,unanswered_count,composite_score,time_taken,completed_at")
      .eq("user_id", userId)
      .eq("daily_rc_set_id", setId)
      .order("completed_at", { ascending: false })
      .limit(1)
    if (existingError) throw existingError

    let attempt = existingAttempts?.[0] || null
    if (attempt) {
      phase = "check_saved_answers"
      const { data: savedAnswers, error: savedAnswersError } = await supabaseAdmin
        .from("daily_rc_question_attempts")
        .select("question_id,selected_option")
        .eq("attempt_id", attempt.id)
      if (savedAnswersError) throw savedAnswersError
      const savedQuestionIds = new Set((savedAnswers || []).map((row) => row.question_id))
      if (savedAnswers?.length === questions.length && savedQuestionIds.size === questions.length && questions.every((question) => savedQuestionIds.has(question.id))) {
        if (attempt.completed_at) {
          return NextResponse.json({ success: true, attemptId: attempt.id, correct: attempt.correct_count, incorrect: attempt.incorrect_count, unanswered: attempt.unanswered_count, accuracy: attempt.accuracy, score: attempt.score, compositeScore: attempt.composite_score, timeUsed: attempt.time_taken })
        }

        const savedIndexes = new Map(savedAnswers.map((answer) => [answer.question_id, typeof answer.selected_option === "string" && /^[A-Z]$/.test(answer.selected_option) ? answer.selected_option.charCodeAt(0) - 65 : null]))
        const savedCorrect = questions.reduce((count, question) => count + (savedIndexes.get(question.id) === correctIndexes.get(question.id) ? 1 : 0), 0)
        const savedUnanswered = questions.reduce((count, question) => count + (savedIndexes.get(question.id) === null ? 1 : 0), 0)
        const savedIncorrect = questions.length - savedCorrect - savedUnanswered
        const savedAccuracy = savedCorrect + savedIncorrect === 0 ? 0 : Math.round((savedCorrect / (savedCorrect + savedIncorrect)) * 100)
        const savedScore = savedCorrect * 3 - savedIncorrect
        phase = "finalize_recovered_attempt"
        const { error: finalizeError } = await supabaseAdmin.from("daily_rc_attempts").update({
          score: savedScore,
          accuracy: savedAccuracy,
          correct_count: savedCorrect,
          incorrect_count: savedIncorrect,
          unanswered_count: savedUnanswered,
          composite_score: savedScore * 100 + timeLeft,
          time_taken: timeUsed,
          completed_at: new Date().toISOString(),
        }).eq("id", attempt.id).eq("user_id", userId)
        if (finalizeError) throw finalizeError
        return NextResponse.json({ success: true, attemptId: attempt.id, correct: savedCorrect, incorrect: savedIncorrect, unanswered: savedUnanswered, accuracy: savedAccuracy, score: savedScore, compositeScore: savedScore * 100 + timeLeft, timeUsed })
      }
    } else {
      phase = "insert_attempt"
      const { data, error } = await supabaseAdmin.from("daily_rc_attempts").insert({
        user_id: userId,
        daily_rc_set_id: setId,
        score,
        accuracy,
        correct_count: correct,
        incorrect_count: incorrect,
        unanswered_count: unanswered,
        composite_score: compositeScore,
        time_taken: timeUsed,
        completed_at: new Date().toISOString(),
      }).select("id,score,accuracy,correct_count,incorrect_count,unanswered_count,composite_score,time_taken,completed_at").single()
      if (error) {
        // The unique (user_id, daily_rc_set_id) constraint makes a concurrent
        // request reuse the winning attempt instead of creating a duplicate.
        if (error.code !== "23505") throw error
        const { data: concurrent, error: concurrentError } = await supabaseAdmin
          .from("daily_rc_attempts")
          .select("id,score,accuracy,correct_count,incorrect_count,unanswered_count,composite_score,time_taken,completed_at")
          .eq("user_id", userId)
          .eq("daily_rc_set_id", setId)
          .order("completed_at", { ascending: false })
          .limit(1)
        if (concurrentError || !concurrent?.[0]) throw concurrentError || error
        attempt = concurrent[0]
      } else {
        attempt = data
      }
    }

    const rows = questions.map((question) => {
      const selectedIndex = answersByQuestion.get(question.id)
      const correctIndex = correctIndexes.get(question.id)
      return {
        attempt_id: attempt.id,
        question_id: question.id,
        selected_option: optionLetter(selectedIndex),
        correct_option: optionLetter(correctIndex),
        is_correct: selectedIndex === correctIndex,
        time_spent: 0,
        question_type: "unknown",
      }
    })

    // The database trigger sets completed_at during attempt insertion. Clear it
    // while responses are missing, then set it again only after all rows and
    // score totals have been persisted. This also reopens legacy zero-row attempts.
    phase = "mark_attempt_incomplete"
    const { error: incompleteError } = await supabaseAdmin
      .from("daily_rc_attempts")
      .update({ completed_at: null })
      .eq("id", attempt.id)
      .eq("user_id", userId)
    if (incompleteError) throw incompleteError

    phase = "replace_incomplete_answers"
    const { error: deleteError } = await supabaseAdmin
      .from("daily_rc_question_attempts")
      .delete()
      .eq("attempt_id", attempt.id)
    if (deleteError) throw deleteError
    phase = "insert_question_attempts"
    const { error: answerError } = await supabaseAdmin
      .from("daily_rc_question_attempts")
      .insert(rows)
    if (answerError) throw answerError

    phase = "update_attempt_totals"
    const { error: updateError } = await supabaseAdmin
      .from("daily_rc_attempts")
      .update({ score, accuracy, correct_count: correct, incorrect_count: incorrect, unanswered_count: unanswered, composite_score: compositeScore, time_taken: timeUsed, completed_at: new Date().toISOString() })
      .eq("id", attempt.id)
      .eq("user_id", userId)
    if (updateError) throw updateError

    return NextResponse.json({ success: true, attemptId: attempt.id, correct, incorrect, unanswered, accuracy, score, compositeScore, timeUsed })
  } catch (error) {
    console.error("[daily-rc-submit] Submission failed", { phase, dailyRcSetId: setId, message: error?.message, code: error?.code })
    const phaseMessages = {
      load_questions: "The challenge questions could not be loaded for scoring. Your answers remain on this device; reload and retry.",
      validate_answer_keys: "This challenge has an invalid answer key and could not be submitted safely. Your answers remain on this device; please retry later.",
      lookup_attempt: "Your previous submission could not be checked safely. Your answers remain on this device; retry in a moment.",
      check_saved_answers: "Your saved attempt could not be checked. Your answers remain on this device; retry in a moment.",
      insert_attempt: "Your attempt could not be started. Your answers remain on this device; retry in a moment.",
      mark_attempt_incomplete: "Your attempt could not be marked incomplete for safe recovery. Your answers remain on this device; retry in a moment.",
      replace_incomplete_answers: "An incomplete prior response could not be repaired yet. Your answers remain on this device; retry in a moment.",
      insert_question_attempts: "The attempt started, but saving all question responses did not finish. Your answers remain on this device; retry to repair it.",
      update_attempt_totals: "Question responses were saved, but the final score update did not finish. Your answers remain on this device; retry to finalize the attempt.",
    }
    return NextResponse.json({ error: phaseMessages[phase] || "We couldn't confirm that your answers were saved. They remain on this device; retry to check and finish the attempt." }, { status: 500 })
  }
}
