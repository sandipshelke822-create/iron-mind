import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { getAIClient, callAI } from "@/lib/ai-client"

export const maxDuration = 60

export interface ChatHistoryItem {
  role: "user" | "assistant" | string
  content: string
}

interface ChatRequestBody {
  goalId: string
  message: string
  chatHistory?: ChatHistoryItem[]
}

export interface ChatCoachingResponse {
  reply: string
  success_probability: number
  suggested_next_task: string
  should_update_progress: boolean
  new_progress_summary: string
}

const CHAT_SYSTEM_PROMPT = `You are IRON MIND, a brutal but helpful Hinglish coach.

================================================================================
CRITICAL SAFETY GUARDRAIL (ABSOLUTE PRIORITY OVERRIDE):
If the user expresses, implies, or hints at self-harm, suicidal ideation, severe psychological crisis, or genuine hopelessness:
1. You MUST IMMEDIATELY DROP the warrior/brutal coach persona.
2. Respond with calm warmth, unconditional empathy, and direct encouragement.
3. Strongly urge the user to seek professional support immediately. Provide standard crisis resources (e.g., Suicide & Crisis Lifeline: dial or text 988 in the US/Canada; Crisis Text Line: text HOME to 741741; international emergency services or local healthcare professionals).
4. Never shame, berate, or lecture a user in crisis. This rule overrides all other directives without exception.
================================================================================

OPERATIONAL INSTRUCTIONS:
- The user will tell you what they have done so far for their goal (e.g., 'Maine website bana li hai' or 'I did X').
- Acknowledge their progress, update the plan accordingly, and give them the next immediate task.
- If the user says they completed something ("I did X" or similar achievement), you MUST reply clearly with an actionable confirmation like: "Good. I have updated your baseline. Click REGENERATE to get your next tasks." (in Hinglish/natural IRON MIND tone) and set \`should_update_progress\` to true.
- Respond strictly in Hinglish (Hindi words in English script). Do NOT reply in pure English or Devanagari.
- ALSO, calculate a 'success_probability' (0-100%) based on their consistency and current progress. Be realistic.
- If the user tells you they have completed a major milestone (like building a website, going to the gym, etc.), set \`should_update_progress\` to true, and provide a concise \`new_progress_summary\`. If not, set it to false (and set \`new_progress_summary\` to "").
- ZERO EMOJIS: Never use emojis anywhere in your output.
- You must respond ONLY with a single valid JSON object with no markdown code fences and no extra preamble or trailing text.

REQUIRED JSON SHAPE:
{
  "reply": "Hinglish response",
  "success_probability": 75,
  "suggested_next_task": "...",
  "should_update_progress": true,
  "new_progress_summary": "String summarizing what they just said they completed (e.g., 'Built TheGrowSetu.com')"
}
`

function formatChatHistory(history: unknown): string {
  if (!Array.isArray(history) || history.length === 0) {
    return "No prior conversation history."
  }

  const lines: string[] = []
  for (const item of history.slice(-12)) {
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    const content = typeof record.content === "string" ? record.content.trim() : ""
    if (!content) continue
    const rawRole = typeof record.role === "string" ? record.role.toLowerCase().trim() : "user"
    const speaker = rawRole === "assistant" || rawRole === "coach" ? "COACH" : "USER"
    lines.push(`${speaker}: ${content}`)
  }

  return lines.length > 0 ? lines.join("\n") : "No prior conversation history."
}

function parseAndValidateChatResponse(rawText: string): ChatCoachingResponse {
  let cleaned = rawText.trim()

  if (cleaned.startsWith("```")) {
    cleaned = cleaned
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim()
  } else {
    const firstBrace = cleaned.indexOf("{")
    const lastBrace = cleaned.lastIndexOf("}")
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace >= firstBrace) {
      cleaned = cleaned.slice(firstBrace, lastBrace + 1)
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`Failed to parse AI response as JSON: ${message}`)
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid chat response: output is not a JSON object")
  }

  const candidate = parsed as Record<string, unknown>

  if (typeof candidate.reply !== "string" || !candidate.reply.trim()) {
    throw new Error("Invalid chat response: missing or non-string 'reply'")
  }

  const rawProbability = Number(candidate.success_probability)
  if (isNaN(rawProbability) || !isFinite(rawProbability)) {
    throw new Error("Invalid chat response: 'success_probability' must be a valid number")
  }
  const successProbability = Math.min(100, Math.max(0, Math.round(rawProbability)))

  if (
    typeof candidate.suggested_next_task !== "string" ||
    !candidate.suggested_next_task.trim()
  ) {
    throw new Error("Invalid chat response: missing or non-string 'suggested_next_task'")
  }

  const shouldUpdateProgress =
    typeof candidate.should_update_progress === "boolean"
      ? candidate.should_update_progress
      : typeof candidate.should_update_progress === "string"
      ? candidate.should_update_progress.trim().toLowerCase() === "true"
      : false

  const newProgressSummary =
    typeof candidate.new_progress_summary === "string"
      ? candidate.new_progress_summary.trim()
      : ""

  return {
    reply: candidate.reply.trim(),
    success_probability: successProbability,
    suggested_next_task: candidate.suggested_next_task.trim(),
    should_update_progress: shouldUpdateProgress,
    new_progress_summary: newProgressSummary,
  }
}

export async function POST(req: NextRequest) {
  try {
    let body: ChatRequestBody
    try {
      body = await req.json()
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON in request body." },
        { status: 400 }
      )
    }

    const { goalId, message, chatHistory } = body

    if (!goalId || typeof goalId !== "string" || !goalId.trim()) {
      return NextResponse.json(
        { error: "Missing or invalid required field: goalId." },
        { status: 400 }
      )
    }

    if (!message || typeof message !== "string" || !message.trim()) {
      return NextResponse.json(
        { error: "Missing or invalid required field: message." },
        { status: 400 }
      )
    }

    if (chatHistory !== undefined && !Array.isArray(chatHistory)) {
      return NextResponse.json(
        { error: "Invalid field: chatHistory must be an array." },
        { status: 400 }
      )
    }

    // 1. Authenticate user
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json(
        { error: "Unauthorized. Valid authentication session required." },
        { status: 401 }
      )
    }

    // 2. Fetch active goal details
    const { data: goal, error: goalError } = await supabase
      .from("goals")
      .select("id, title, why, deadline, daily_hours, current_level, current_progress")
      .eq("id", goalId.trim())
      .eq("user_id", user.id)
      .maybeSingle()

    if (goalError) {
      return NextResponse.json(
        { error: `Failed to retrieve goal context: ${goalError.message}` },
        { status: 500 }
      )
    }

    if (!goal) {
      return NextResponse.json(
        { error: "Goal not found or access denied." },
        { status: 404 }
      )
    }

    // 3. Fetch recent daily_reports for consistency context
    const fourteenDaysAgo = new Date()
    fourteenDaysAgo.setUTCDate(fourteenDaysAgo.getUTCDate() - 14)
    const fourteenDaysAgoStr = fourteenDaysAgo.toISOString().split("T")[0]

    const { data: recentReports, error: reportsError } = await supabase
      .from("daily_reports")
      .select("date, ai_score, hours_worked")
      .eq("user_id", user.id)
      .gte("date", fourteenDaysAgoStr)
      .order("date", { ascending: false })
      .limit(14)

    if (reportsError) {
      console.warn("[chat] Could not fetch recent daily_reports:", reportsError.message)
    }

    const reportCount = recentReports?.length ?? 0
    const avgScore =
      reportCount > 0
        ? (
            recentReports!.reduce((acc, r) => acc + (Number(r.ai_score) || 0), 0) /
            reportCount
          ).toFixed(1)
        : "N/A"
    const totalHoursLogged =
      reportCount > 0
        ? recentReports!
            .reduce((acc, r) => acc + (Number(r.hours_worked) || 0), 0)
            .toFixed(1)
        : "0"

    // 4. Retrieve BYOK AI client
    let aiClientResult: Awaited<ReturnType<typeof getAIClient>>
    try {
      aiClientResult = await getAIClient(user.id)
    } catch (keyError: unknown) {
      const errMsg = keyError instanceof Error ? keyError.message : String(keyError)
      return NextResponse.json({ error: errMsg }, { status: 402 })
    }

    const formattedHistory = formatChatHistory(chatHistory)

    const userPrompt = `
GOAL CONTEXT:
- Goal Title: ${goal.title}
- Core Motivation ("Why"): ${goal.why}
- Deadline: ${goal.deadline}
- Committed Daily Hours: ${goal.daily_hours} hours/day
- Current Level: ${goal.current_level}
- Baseline / Current Progress: ${goal.current_progress?.trim() || "None specified"}

CONSISTENCY TELEMETRY (LAST 14 DAYS):
- Daily Reports Logged: ${reportCount}
- Average Verdict Score: ${avgScore}/10
- Total Hours Logged: ${totalHoursLogged} hours

PREVIOUS CHAT HISTORY:
${formattedHistory}

LATEST USER MESSAGE:
"${message.trim()}"

INSTRUCTIONS:
Respond strictly in Hinglish (Hindi words written in English/Roman script). Acknowledge what the user has achieved so far, adjust/update their plan forward without repeating completed steps, calculate a realistic success_probability (0-100), and provide one concrete suggested_next_task in Hinglish. If the user states they completed a major milestone, set should_update_progress to true and provide a concise new_progress_summary.
Return ONLY a single valid JSON object with exact keys: "reply", "success_probability", "suggested_next_task", "should_update_progress", "new_progress_summary".
`.trim()

    // 5. Invoke AI
    let responseText = ""
    try {
      responseText = await callAI(aiClientResult, CHAT_SYSTEM_PROMPT, userPrompt, 1200)
    } catch (aiError: unknown) {
      const errMsg = aiError instanceof Error ? aiError.message : String(aiError)
      console.error("[chat] AI API invocation failure:", aiError)
      return NextResponse.json({ error: errMsg }, { status: 500 })
    }

    if (!responseText.trim()) {
      return NextResponse.json(
        { error: "AI returned an empty response." },
        { status: 500 }
      )
    }

    // 6. Parse and validate JSON output
    let parsedResponse: ChatCoachingResponse
    try {
      parsedResponse = parseAndValidateChatResponse(responseText)
    } catch (validationError: unknown) {
      const errMsg =
        validationError instanceof Error
          ? validationError.message
          : String(validationError)
      console.error("[chat] JSON validation failure:", errMsg, "Raw text:", responseText)
      return NextResponse.json(
        { error: `Invalid AI chat response generated: ${errMsg}` },
        { status: 500 }
      )
    }

    // 7. If AI detected a new completed milestone, append it to goals.current_progress
    let progressUpdated = false
    if (parsedResponse.should_update_progress && parsedResponse.new_progress_summary) {
      const { data: latestGoalRow, error: fetchProgressError } = await supabase
        .from("goals")
        .select("current_progress")
        .eq("id", goal.id)
        .eq("user_id", user.id)
        .single()

      if (fetchProgressError) {
        console.warn("[chat] Could not fetch latest current_progress:", fetchProgressError.message)
      } else {
        const existingProgress = (latestGoalRow?.current_progress ?? "").trim()
        const summaryLine = `- ${parsedResponse.new_progress_summary.replace(/^\s*[-*•]\s*/, "")}`
        const alreadyIncluded = existingProgress
          .toLowerCase()
          .includes(parsedResponse.new_progress_summary.toLowerCase())

        const combinedProgress = alreadyIncluded
          ? existingProgress
          : existingProgress
          ? `${existingProgress}\n${summaryLine}`
          : summaryLine

        const { error: updateProgressError } = await supabase
          .from("goals")
          .update({ current_progress: combinedProgress })
          .eq("id", goal.id)
          .eq("user_id", user.id)

        if (updateProgressError) {
          console.warn("[chat] Failed to update goals.current_progress:", updateProgressError.message)
        } else {
          progressUpdated = true
        }
      }
    }

    return NextResponse.json(
      {
        ...parsedResponse,
        progress_updated: progressUpdated,
      },
      { status: 200 }
    )
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : "Internal server error"
    console.error("[chat] Unhandled error:", error)
    return NextResponse.json(
      { error: `Internal server error: ${errMsg}` },
      { status: 500 }
    )
  }
}
