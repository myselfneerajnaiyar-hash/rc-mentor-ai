"use client";

import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { allowActivityExit } from "@/components/mobile/MobileShell";
import AssessmentMode from "@/components/assessment/AssessmentMode";
import Recovery from "@/components/mobile/Recovery";
import NextActivity from "@/components/mobile/NextActivity";
import { withTimeout } from "@/lib/mobile/request";
import { supabase } from "@/lib/supabase";
import { dailyRcTodayDate, filterTodaysDailyRc } from "@/lib/dailyRc/today.mjs";
import { useRouter, useSearchParams } from "next/navigation"
import Link from "next/link"
import { captureLearningEvent, completeLearningActivity, startLearningActivity } from "@/lib/learningAnalytics";
import { captureFirstSessionEvent } from "@/lib/firstSession/analytics";
import { studentOptionText } from "@/lib/firstSession/diagnostic.mjs";

import {
  Card,
  CardContent,
} from "@/components/ui/card";

import { Button } from "@/components/ui/button";

import {
  Clock3,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  Flag,
  Brain,
  X
} from "lucide-react";

export default function DailyChallengeTestPage() {
  return <Suspense fallback={<div>Loading Challenge...</div>}><SelectedChallenge /></Suspense>;
}
function SelectedChallenge() {
  const searchParams = useSearchParams();
  const selectedChallengeId = searchParams.get("challengeId");
  const firstSessionMission = searchParams.get("firstSession") === "1";
  return <ChallengeAttempt key={`${selectedChallengeId || "today"}:${firstSessionMission ? "first-session" : "standard"}`} selectedChallengeId={selectedChallengeId} firstSessionMission={firstSessionMission} />;
}
function ChallengeAttempt({ selectedChallengeId, firstSessionMission = false }) {
    const router = useRouter();
  const [pane,setPane]=useState("passage");
  const paneScroll=useRef({passage:0,questions:0});
  const restorePaneScroll = useRef(false);
  useLayoutEffect(() => {
    if (restorePaneScroll.current) {
      window.scrollTo(0, paneScroll.current[pane]);
      restorePaneScroll.current = false;
    }
  }, [pane]);
  function changePane(next) {
    if (next === pane) return;
    paneScroll.current[pane] = window.scrollY;
    restorePaneScroll.current = true;
    setPane(next);
  }
  const [loadError,setLoadError]=useState(null);
  const [retry,setRetry]=useState(0);
  const [saveError,setSaveError]=useState(null);
  const [submitting,setSubmitting]=useState(false);
  const savingRef=useRef(false);
  const startedRef = useRef(false);
  const completedRef = useRef(false);
  const completionAnalyticsSentRef = useRef(false);
  const mountedRef = useRef(false);
  const abandonedRef = useRef(false);

  const [challenge, setChallenge] =
    useState(null);

  const [loading, setLoading] =
    useState(true);

    const [alreadyAttempted,
  setAlreadyAttempted] =
  useState(false);
  const [existingAttemptId, setExistingAttemptId] = useState(null);

  const [currentQuestion, setCurrentQuestion] =
    useState(0);

  const [answers, setAnswers] =
    useState({});
  const [draftKey, setDraftKey] = useState(null);

  const [timeLeft, setTimeLeft] =
    useState(480);

  useEffect(() => {
    if (!draftKey || typeof window === "undefined") return;
    try {
      window.localStorage.setItem(draftKey, JSON.stringify(answers));
    } catch (error) {
      console.warn("Daily RC answer draft could not be stored on this device", error);
    }
  }, [answers, draftKey]);

    const [resultData, setResultData] =
  useState(null);
   

 const [showResults, setShowResults] =
  useState(false);

const [score, setScore] =
  useState(0);



  /* ================= FETCH ================= */

  useEffect(() => {

    async function loadChallenge() {
    setLoading(true);setLoadError(null);

if (firstSessionMission) {
  const { data: sessionData } = await supabase.auth.getSession();
  if (!sessionData.session?.access_token) {
    router.replace("/login?next=%2Ffirst-session");
    return;
  }
  const journeyResponse = await fetch("/api/first-session", {
    headers: { Authorization: `Bearer ${sessionData.session.access_token}` },
    cache: "no-store",
  });
  const journeyState = journeyResponse.ok ? await journeyResponse.json().catch(() => null) : null;
  if (journeyState?.journey?.phase !== "DAILY_RC_MISSION" || journeyState.journey.mission_challenge_date !== dailyRcTodayDate()) {
    router.replace("/first-session");
    return;
  }
}

const istToday = dailyRcTodayDate();

let rcSetQuery = supabase
  .from("daily_rc_sets")
  .select("*");
rcSetQuery = selectedChallengeId
  ? rcSetQuery.eq("id", selectedChallengeId)
  : filterTodaysDailyRc(rcSetQuery, istToday);
const { data: rcSet, error: setError } = await rcSetQuery.single();

if (setError || !rcSet) {
  throw new Error("This challenge could not load. Please retry.");
}

if (selectedChallengeId && rcSet.challenge_date >= istToday) {
  setLoading(false);
  return;
}

const {
  data: rcQuestions,
  error: questionError,
} = await supabase
  .from("daily_rc_questions")
  .select("*")
  .eq("daily_rc_set_id", rcSet.id)
  .order("order_no");

if (questionError || !rcQuestions?.length) {
  setLoading(false);
  return;
}

setChallenge({
  ...rcSet,
  questions: rcQuestions || [],
});

const user =
  await supabase.auth.getUser();

if (user.data.user) {
  const key = `daily-rc-answers:${user.data.user.id}:${rcSet.id}`;
  setDraftKey(key);
  let localAnswers = {};
  try {
    const storedAnswers = window.localStorage.getItem(key);
    if (storedAnswers) localAnswers = JSON.parse(storedAnswers);
  } catch (error) {
    console.warn("Daily RC answer draft could not be restored", error);
  }

  const { data: attempt, error: attemptLookupError } =
    await supabase
      .from("daily_rc_attempts")
      .select("id")
      .eq("user_id", user.data.user.id)
      .eq("daily_rc_set_id", rcSet.id)
      .maybeSingle();

  if (attemptLookupError) throw attemptLookupError;

  if (attempt) {
    const { data: savedResponses, error: responsesError } = await supabase
      .from("daily_rc_question_attempts")
      .select("question_id,selected_option")
      .eq("attempt_id", attempt.id);
    if (responsesError) throw responsesError;
    const savedByQuestion = new Map((savedResponses || []).map((row) => [row.question_id, row.selected_option]));
    const complete = rcQuestions.length > 0
      && savedResponses?.length === rcQuestions.length
      && savedByQuestion.size === rcQuestions.length
      && rcQuestions.every((question) => savedByQuestion.has(question.id));

    if (complete) {
      setAlreadyAttempted(true);
      setExistingAttemptId(attempt.id);
      setLoading(false);
      return;
    }

    const recoveredAnswers = {};
    rcQuestions.forEach((question, index) => {
      const letter = savedByQuestion.get(question.id);
      const selectedIndex = typeof letter === "string" && /^[A-D]$/.test(letter) ? letter.charCodeAt(0) - 65 : null;
      const localIndex = Number(localAnswers[index]);
      if (selectedIndex !== null) recoveredAnswers[index] = selectedIndex;
      else if (Number.isInteger(localIndex) && localIndex >= 0 && localIndex < (question.options || []).length) recoveredAnswers[index] = localIndex;
    });
    setAnswers(recoveredAnswers);
  } else {
    setAnswers(localAnswers);
  }
}

setTimeLeft((rcSet.timer_minutes || 8) * 60);

      setLoading(false);
    }

    withTimeout(loadChallenge()).catch(error=>{setLoadError(error.message);setLoading(false);});

  }, [selectedChallengeId,retry,firstSessionMission,router]);

  useEffect(() => {
    if (loading || alreadyAttempted || !challenge?.id || startedRef.current) return;
    startedRef.current = true;
    startLearningActivity("daily_rc", challenge.id);
    captureLearningEvent("daily_rc_started", { activity_type: "daily_rc", activity_id: challenge.id });
  }, [loading, alreadyAttempted, challenge?.id]);

  useEffect(() => {
    mountedRef.current = true;
    const recordAbandonment = () => {
      if (startedRef.current && !completedRef.current && !abandonedRef.current) {
        abandonedRef.current = true;
        captureLearningEvent("activity_abandoned", { activity_type: "daily_rc", activity_id: challenge?.id });
      }
    };
    window.addEventListener("pagehide", recordAbandonment);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pagehide", recordAbandonment);
      window.setTimeout(() => {
        if (!mountedRef.current) recordAbandonment();
      }, 0);
    };
  }, [challenge?.id]);

  /* ================= TIMER ================= */

 useEffect(() => {

  if (loading || alreadyAttempted || showResults) return;

  if (timeLeft <= 0) return;

  const interval = setInterval(() => {

    setTimeLeft(prev => prev - 1);

  }, 1000);

  return () => clearInterval(interval);

}, [timeLeft, showResults, loading, alreadyAttempted]);

useEffect(() => {

  if (!loading && !alreadyAttempted && challenge && !saveError && timeLeft === 0 && !showResults) {
    submitTest();
  }

}, [timeLeft, loading, alreadyAttempted]);

  /* ================= FORMAT TIME ================= */

  const formattedTime = useMemo(() => {

    const mins =
      Math.floor(timeLeft / 60);

    const secs =
      timeLeft % 60;

    return `${mins}:${secs
      .toString()
      .padStart(2, "0")}`;

  }, [timeLeft]);

  /* ================= LOADING ================= */

  if (loading) {

   

   
   return (

     <div className="min-h-screen bg-[#071120] text-white">
      

        <div className="text-3xl font-black animate-pulse">
          Loading RC Arena...
        </div>

      </div>

    );
  }

  if (loadError || !challenge) {

    return (

      <div className="min-h-screen bg-[#071120] flex items-center justify-center text-red-400 text-2xl font-bold">

        <Recovery area="daily_rc_load" message={loadError || "Challenge unavailable."} onRetry={()=>setRetry(n=>n+1)}/>

      </div>

    );
  }

  if (alreadyAttempted) {

  return (

    <div className="
      min-h-screen
      bg-[#071120]
      text-white
      flex
      items-center
      justify-center
      px-6
    ">

      <div
        className="
        max-w-2xl
        text-center
        "
      >

        <div className="text-7xl">
          🏆
        </div>

        <h1
          className="
          text-5xl
          font-black
          mt-6
          "
        >
          Challenge complete
        </h1>

        <p
          className="
          mt-6
          text-slate-300
          text-lg
          leading-8
          "
        >
          You have already completed
          this Daily RC Challenge.

          Review your diagnosis,
          learn from your mistakes
          and come back tomorrow.
        </p>

        <Link href={existingAttemptId ? `/rc-session/${existingAttemptId}` : "/daily-challenge/result"}>

          <button
            className="
            mt-10
            px-10
            h-16
            rounded-2xl
            bg-emerald-600
            font-black
            text-xl
            "
          >
            Review Attempt →
          </button>

        </Link>

      </div>

    </div>

  );
}

 

  /* ================= DATA ================= */

  const questions =
    challenge.questions || [];

  const currentQ =
    questions[currentQuestion];

  const answeredCount =
    Object.keys(answers).length;

   

    
  /* ================= SELECT OPTION ================= */

  function selectOption(index) {
    if (answers[currentQuestion] === undefined) {
      const properties = { activity_type: "daily_rc", activity_id: challenge.id, question_number: currentQuestion + 1 };
      captureLearningEvent("question_answered", properties);
      captureLearningEvent("daily_rc_question_answered", properties);
    }

    setAnswers((prev) => ({
      ...prev,
      [currentQuestion]: index,
    }));
  }

  function clearResponse() {

  setAnswers(prev => {

    const updated = { ...prev };

    delete updated[currentQuestion];

    return updated;

  });

}

 function confirmMobileSubmit() {
   if(window.confirm('Submit your answers? Unanswered questions will be counted.'))submitTest();
 }

 async function submitTest() {
 if(savingRef.current)return;
 savingRef.current=true;setSubmitting(true);setSaveError(null);
 let databaseSaved = false;
 let savedAttempt = null;
 let savePhase = "authentication";
 let submissionResponseReceived = false;
 try {

  // Keep auth refresh handling here so a freshly created local session can
  // submit even while the auth service is catching up.
  const { data: sessionData, error: sessionError } = await withTimeout(supabase.auth.getSession());
  if (sessionError) throw sessionError;
  let authSession = sessionData?.session || null;
  let authenticatedUser = authSession?.user || null;
  if (!authenticatedUser || !authSession?.access_token) {
    const { data: refreshedSession, error: refreshError } = await withTimeout(
      supabase.auth.refreshSession(authSession || undefined)
    );
    if (refreshError) throw refreshError;
    authSession = refreshedSession?.session || authSession;
    authenticatedUser = authSession?.user || refreshedSession?.user || authenticatedUser;
  }
  if (!authenticatedUser || !authSession?.access_token) throw new Error("Your sign-in session is missing. Please sign in again, then retry to save this attempt.");

  savePhase = "submission";
  const response = await withTimeout(fetch("/api/daily-rc-submit", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${authSession?.access_token || ""}` },
    body: JSON.stringify({
      challengeId: challenge.id,
      timerMinutes: challenge.timer_minutes || 8,
      timeLeft,
      answers: questions.map((question, index) => ({ questionId: question.id, selectedIndex: answers[index] ?? null })),
    }),
  }));
  submissionResponseReceived = true;
  const submission = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(submission.error || "Your answers could not be saved. Please retry.");
  if (!submission.success || !submission.attemptId) {
    savePhase = "submission_confirmation";
    throw new Error("The server response did not confirm the result. Retry to check the same saved attempt.");
  }
  databaseSaved = true;
  savedAttempt = { id: submission.attemptId };
  const correct = submission.correct;
  const incorrect = submission.incorrect;
  const unanswered = submission.unanswered;
  const accuracy = submission.accuracy;
  const catScore = submission.score;
  const compositeScore = submission.compositeScore;
  const timeUsed = submission.timeUsed;
  captureLearningEvent("daily_rc_submit_saved", {
    activity_type: "daily_rc",
    activity_id: challenge.id,
    challenge_id: challenge.id,
    attempt_id: savedAttempt.id,
    correct,
    incorrect,
    unanswered,
  });

  if (draftKey) {
    try { window.localStorage.removeItem(draftKey); } catch (error) { console.warn("Daily RC answer draft could not be cleared", error); }
  }

  if (!completionAnalyticsSentRef.current) {
    captureLearningEvent("daily_rc_completed", {
      activity_type: "daily_rc",
      activity_id: challenge.id,
      challenge_id: challenge.id,
      challenge_title: challenge.title,
      score: catScore,
      accuracy,
      time_used: timeUsed,
      correct,
      incorrect,
    });
    completeLearningActivity("daily_rc", challenge.id);
    completionAnalyticsSentRef.current = true;
  }

  const today = new Date().toISOString().split("T")[0];

const isHistoricalPractice = Boolean(selectedChallengeId);

if (!isHistoricalPractice) {
try {
  const { data: profile } =
  await withTimeout(supabase
    .from("profiles")
    .select(
      "daily_rc_streak,last_rc_attempt_date"
    )
    .eq(
      "user_id",
      authenticatedUser.id
    )
    .single());

let newStreak = 1;

if (
  profile?.last_rc_attempt_date
) {

  const last =
    new Date(
      profile.last_rc_attempt_date
    );

  const yesterday =
    new Date();

  yesterday.setDate(
    yesterday.getDate() - 1
  );

  const lastDate =
    last.toISOString().split("T")[0];

  const yesterdayDate =
    yesterday.toISOString().split("T")[0];

  if (lastDate === today) {

    newStreak =
      profile.daily_rc_streak || 1;

  } else if (
    lastDate === yesterdayDate
  ) {

    newStreak =
      (profile.daily_rc_streak || 0) + 1;

  }
}

  await withTimeout(supabase
  .from("profiles")
  .update({
    daily_rc_streak: newStreak,
    last_rc_attempt_date: today,
  })
  .eq(
    "user_id",
    authenticatedUser.id
  ));
} catch (error) {
  console.error("[daily-rc-submit] Post-save streak update failed", error);
  captureLearningEvent("daily_rc_post_save_step_failed", { activity_type: "daily_rc", activity_id: challenge.id, step: "streak" });
}
}

if (firstSessionMission) {
  savePhase = "first_session_completion";
  try {
    const missionResponse = await withTimeout(fetch("/api/first-session", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authSession?.access_token || ""}` },
      body: JSON.stringify({ action: "complete_mission" }),
    }));
    const missionResult = await missionResponse.json().catch(() => ({}));
    if (!missionResponse.ok) throw new Error(missionResult.error || "Mission completion could not be recorded.");
    captureFirstSessionEvent("daily_rc_mission_completed", missionResult.first_session_attempt_id, {
      user_id: authenticatedUser.id,
      attempt_id: missionResult.attempt_id,
      first_session_attempt_id: missionResult.first_session_attempt_id,
      set_id: challenge.id,
      question_count: questions.length,
      question_ids: questions.map((question) => question.id),
      score: catScore,
      accuracy,
      time_used: timeUsed,
      day_number: 1,
    }, `mission-completed:${missionResult.attempt_id}`);
    setScore(correct);
    completedRef.current = true;
    window.__auctorExitAllowed=true;
    router.replace("/");
    return;
  } catch (error) {
    console.error("[daily-rc-submit] Post-save first-session completion failed", error);
    captureLearningEvent("daily_rc_post_save_step_failed", { activity_type: "daily_rc", activity_id: challenge.id, attempt_id: savedAttempt.id, step: "first_session_completion" });
  }
}

setScore(correct);
completedRef.current = true;

window.__auctorExitAllowed=true;
router.push(`/daily-challenge/result?attemptId=${encodeURIComponent(savedAttempt.id)}`);
 } catch(error){
  if (databaseSaved && savedAttempt?.id) {
    console.error("[daily-rc-submit] Post-save navigation step failed", { phase: savePhase, message: error?.message });
    captureLearningEvent("daily_rc_post_save_step_failed", { activity_type: "daily_rc", activity_id: challenge.id, attempt_id: savedAttempt.id, step: savePhase });
    completedRef.current = true;
    window.__auctorExitAllowed = true;
    router.replace(`/daily-challenge/result?attemptId=${encodeURIComponent(savedAttempt.id)}`);
  } else {
    const connectionUnconfirmed = savePhase === "submission_confirmation" || (savePhase === "submission" && !submissionResponseReceived);
    const message = connectionUnconfirmed
      ? "We couldn't confirm whether the server finished saving. Your answers are still on this device; retry to check. The same attempt will be reused if it already saved."
      : error?.message || "We couldn't confirm that your answers were saved. Your answers are still on this device; retry to check and finish the attempt.";
    console.error("[daily-rc-submit] Client submission failed", { phase: savePhase, message });
    captureLearningEvent(connectionUnconfirmed ? "daily_rc_submit_unconfirmed" : "daily_rc_submit_failed", { activity_type: "daily_rc", activity_id: challenge?.id, phase: savePhase, error_name: error?.name || "Error" });
    setSaveError(message);
  }
 } finally {savingRef.current=false;setSubmitting(false);}
}

  
  /* ================= TIMER COLORS ================= */

  let timerClasses =
    "bg-cyan-500/10 border-cyan-400/20 text-cyan-200";

  if (timeLeft <= 120) {

    timerClasses =
      "bg-amber-500/10 border-amber-400/20 text-amber-200";
  }

  if (timeLeft <= 30) {

    timerClasses =
      "bg-red-500/10 border-red-400/20 text-red-200 animate-pulse";
  }

 return (

 <div className="daily-test min-h-screen bg-[#071120] text-white" data-pane={pane}>
 <AssessmentMode active={!completedRef.current}/>
 <header className="daily-test-mobile-header">
   <div className="daily-test-header-row">
     <strong>Daily RC <span role="timer" aria-label="Time remaining">{formattedTime}</span></strong>
     {firstSessionMission ? <span className="text-xs font-semibold tracking-wide text-cyan-200">FIRST SESSION · FINAL STEP</span> : <button onClick={()=>{if(allowActivityExit())router.push('/?view=today');}}>Exit activity</button>}
   </div>
   <div className="daily-test-header-row">
     <span>{answeredCount}/{questions.length} answered</span>
     <button className="daily-submit" disabled={submitting} onClick={confirmMobileSubmit}>{submitting?'Saving…':'Submit Answers'}</button>
   </div>
   <div className="today-tabs" role="tablist" aria-label="Reading and questions">
     <button role="tab" aria-selected={pane==='passage'} onClick={()=>changePane('passage')}>Passage</button>
     <button role="tab" aria-selected={pane==='questions'} onClick={()=>changePane('questions')}>Questions · {answeredCount}/{questions.length}</button>
   </div>
 </header>
 {saveError&&<Recovery area="daily_rc_save" message={saveError} onRetry={submitTest}/>}
 {submitting&&<p role="status" className="p-4">Saving your answers…</p>}
     <div
  className="
    daily-timer fixed
    top-6
    right-6
    z-[999]
    px-5
    py-3
    rounded-2xl
    border
    backdrop-blur-xl
    shadow-xl
    min-w-[140px]
    bg-cyan-500/10
    border-cyan-400/20
    text-cyan-200
  "
>
  <div className="flex items-center gap-2 font-bold">
    <Clock3 className="w-5 h-5" />
    {formattedTime}
  </div>
</div>

 <div className="daily-test-content h-full flex flex-col px-2 py-2 gap-3">

      {/* ================= TOP BAR ================= */}

   <Card
className="
daily-desktop-header rounded-none
border-b
border-white/5
bg-[#0d1726]
"
>

<CardContent className="px-5 py-4">

<div
  className="
  flex
  flex-col
  lg:flex-row
  lg:justify-between
  lg:items-center
  gap-4
  w-full
  "
>

  {/* LEFT */}
  <div>

    <div className="text-xs uppercase tracking-[0.25em] text-cyan-300 font-bold">
      Daily RC Challenge
    </div>

    <h1 className="text-2xl font-black text-white mt-2">
      {firstSessionMission ? "Today's Reading Challenge" : challenge.title}
    </h1>

    <div className="flex flex-wrap items-center gap-2 mt-4">

      <div className="px-3 py-1 rounded-full bg-orange-500/20 border border-orange-400 text-sm text-white font-bold">
        {questions.length} Questions
      </div>

      {!firstSessionMission && <div className="px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-400/20 text-emerald-200 text-sm">
        {challenge.source_year}
      </div>}

     

    </div>

  </div>

  
  <div
  className="
  flex
  flex-wrap
  items-center
  gap-3
  mt-4
  lg:mt-0
  lg:ml-auto
  "
>

<div className="w-[180px] px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-400/20 shrink-0">

  <div className="text-[10px] uppercase tracking-[0.2em] text-emerald-200 font-bold">
    Progress
  </div>

  <>
  <div className="text-lg font-black text-white">
    {answeredCount} Attempted
  </div>

  <div className="text-sm text-slate-400">
    {questions.length - answeredCount} Remaining
  </div>
</>

</div>

 

  <Button
    onClick={() => {
      const unanswered =
        questions.length -
        Object.keys(answers).length;

      if (unanswered > 0) {
        const proceed = window.confirm(
          `You still have ${unanswered} unanswered question(s). Submit anyway?`
        );

        if (!proceed) return;
      }

      submitTest();
    }}
    className="
    h-[52px]
    px-8
    rounded-2xl
    bg-emerald-600
    hover:bg-emerald-500
    text-white
    font-bold
    "
  >
    Submit Test
  </Button>

</div>

  

</div>
</CardContent>

       </Card>

       
    



      {/* ================= MAIN ================= */}
<div
  className="
  daily-test-grid mt-0
  grid
  grid-cols-1
  md:grid-cols-2
  gap-6
  flex-1
  min-h-0
  "
>
        {/* ================= PASSAGE PANEL ================= */}

       <Card className="daily-test-panel daily-passage-panel h-full rounded-[32px] border border-white/5 bg-[#0d1726] overflow-hidden">

          <div className="h-full min-h-0 flex flex-col">

            {/* HEADER */}

            <div className="shrink-0 border-b border-white/5 bg-[#101c30] px-6 py-5">

              <div className="flex items-center justify-between">

                <div>

                  <div className="text-xs uppercase tracking-[0.2em] text-cyan-300 font-bold">

                    Reading Passage

                  </div>

                  <div className="text-xl font-bold text-white mt-2">

                    {challenge.title}

                  </div>

                </div>

                <div className="flex items-center gap-2 text-sm text-slate-400">

                  <Brain className="w-4 h-4" />

                  Inference-heavy RC

                </div>

              </div>

            </div>

            {/* BODY */}

            <div className="flex-1 overflow-y-auto px-8 py-8">

            

 <div className="flex flex-col gap-12">

 {(
  challenge.passage_json?.length
    ? challenge.passage_json
    : challenge.passage
        ?.split(/\n\s*\n/)
        .filter(Boolean)
        || []
).map((para, i) => (

    <div
      key={i}
      className="text-[18px] leading-[2.15] text-slate-200"
    >
      {para}
    </div>

  ))}

</div>

</div>

        

          </div>

        </Card>

        {/* ================= QUESTION PANEL ================= */}

     <Card className="daily-test-panel daily-question-panel h-full rounded-[32px] bg-slate-900/90 overflow-hidden shadow-[0_0_40px_rgba(15,23,42,0.6)]">

          <div className="h-full flex flex-col min-w-0">

            {/* HEADER */}

            <div className="shrink-0 border-b border-white/5 bg-slate-800 border-b border-slate-700 px-6 py-5">

              <div className="flex items-center justify-between">

                <div>

                 <div className="text-xs uppercase tracking-[0.28em] text-cyan-200 font-black drop-shadow-[0_0_8px_rgba(103,232,249,0.6)]">
  Question
</div>

                  <div className="text-2xl font-black text-white mt-2">

                    Q{currentQuestion + 1}
                    <div className="mt-2">

  {answers[currentQuestion] !== undefined ? (

    <span className="text-emerald-400 text-sm font-bold">
      ● Answered
    </span>

  ) : (

    <span className="text-amber-400 text-sm font-bold">
      ● Not Answered
    </span>

  )}

</div>

                  </div>

                  <div className="flex gap-2 mt-4 flex-wrap">

  {questions.map((_, i) => {

    const active =
      currentQuestion === i;

    const answered =
      answers[i] !== undefined;

    return (

      <button
        key={i}
        aria-label={`Question ${i+1}${answered ? ", answered" : ", unanswered"}`}
        aria-current={active ? "step" : undefined}
        onClick={() =>
          setCurrentQuestion(i)
        }
        className={`
          w-10 h-10
          rounded-xl
          font-bold
          transition-all
          ${
            active
              ? "bg-white text-black"
              : answered
              ? "bg-emerald-500/20 text-emerald-300"
              : "bg-slate-800 text-slate-400"
          }
        `}
      >

        {i + 1}

      </button>

    );

  })}

</div>


                 

                </div>

              </div>

            </div>

            {/* BODY */}

            <div className="mt-10 flex-1 min-h-0 overflow-y-auto px-6 py-7">

              <div className="text-[22px] font-bold leading-[1.5] text-white tracking-tight">

                {currentQ?.question_text}

              </div>

              {/* OPTIONS */}

              <div className="space-y-4 mt-8">

                {currentQ?.options?.map(
                  (option, index) => {

                    const selected =
                      answers[currentQuestion] ===
                      index;

                    return (

                      <button
                        key={index}
                        disabled={submitting}
                        aria-pressed={selected}
                        onClick={() =>
                          selectOption(index)
                        }
                        className={`
                          w-full text-left rounded-3xl p-5 transition-all border
                          ${
                           selected
  ? "border-emerald-400 bg-emerald-500/15 ring-2 ring-emerald-400 shadow-lg shadow-emerald-500/20"
  : "border-slate-700 bg-slate-900 hover:bg-slate-800 hover:border-cyan-400/40"
                          }
                        `}
                      >

                        <div className="flex gap-4">

                         <div
  className={`
    w-10 h-10 rounded-xl
    flex items-center justify-center
    font-bold
    ${
      selected
        ? "bg-emerald-500 text-white shadow-lg shadow-cyan-500/30"
        : "bg-slate-700 text-white"
    }
  `}
>
  {String.fromCharCode(65 + index)}
</div>

                        <div className="flex-1 min-w-0 break-words text-[16px] leading-7 text-white pt-1">
  {studentOptionText(option)}
</div>

                          {selected && (

                            <CheckCircle2 className="w-6 h-6 text-emerald-300 mt-1" />

                          )}

                        </div>

                      </button>

                    );
                  }
                )}

              </div>

            </div>

            <div className="daily-mobile-submit">
              <p>Submit all answers to finish this Daily RC challenge.</p>
              <button disabled={submitting} onClick={confirmMobileSubmit}>{submitting?'Saving…':'Submit Answers'}</button>
            </div>

            {/* FOOTER */}

           <div className="daily-question-footer sticky bottom-0 shrink-0 border-t border-white/5 bg-[#132038] px-6 py-4 flex items-center justify-between gap-4 min-w-0">
              <Button
                variant="outline"
                disabled={currentQuestion === 0}
                onClick={() =>
                  setCurrentQuestion(
                    (prev) => prev - 1
                  )
                }
                className="rounded-2xl border-white/10 bg-transparent text-white"
              >

                <ChevronLeft className="w-4 h-4 mr-1" />

                Previous

              </Button>

              <Button
  onClick={clearResponse}
  disabled={
    answers[currentQuestion] === undefined
  }
  className="
    rounded-2xl
    bg-cyan-500/15
    border
    border-cyan-400/30
    text-cyan-300
    hover:bg-cyan-500/25
    hover:text-cyan-200
  "
>
  ✕ Clear Response
</Button>

              

              <Button
                disabled={
                  currentQuestion ===
                  questions.length - 1
                }
                onClick={() =>
                  setCurrentQuestion(
                    (prev) => prev + 1
                  )
                }
                className="rounded-2xl border-white/10 bg-transparent text-white"
              >

                Next

                <ChevronRight className="w-4 h-4 ml-1" />

              </Button>

            </div>

          </div>

        </Card>

      </div>

    </div>
    </div>

  

);
}
