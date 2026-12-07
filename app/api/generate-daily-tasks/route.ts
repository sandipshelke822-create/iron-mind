import { NextRequest, NextResponse } from "next/server"
import { getSystemPrompt } from "@/lib/prompts"
import { createClient } from "@/lib/supabase/server"
import { getAIClient, callAI } from "@/lib/ai-client"

export const maxDuration = 60

export interface DailyTaskBlock {
  start: string
  end: string
  task: string
  type: string
}

interface GenerateDailyTasksRequestBody {
  goalId: string
}

function extractReportTasksText(completedTasks: unknown): string {
  let items: unknown = completedTasks
  if (typeof items === "string") {
    const raw = items
    try {
      items = JSON.parse(raw)
    } catch {
      return raw.trim() || "None"
    }
  }

  const normalized: unknown[] = Array.isArray(items)
    ? items
    : items && typeof items === "object"
    ? [items]
    : []

  const labels: string[] = []
  for (const item of normalized) {
    if (typeof item === "string" && item.trim()) {
      labels.push(item.trim())
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>
      if (obj.completed === false) continue
      const label = obj.task ?? obj.title ?? obj.name ?? obj.description
      if (typeof label === "string" && label.trim()) {
        labels.push(label.trim())
      }
    }
  }

  return labels.length > 0 ? labels.join("; ") : "None"
}

function parseAndValidateDailyTasks(rawText: string): DailyTaskBlock[] {
  let cleaned = rawText.trim()

  if (cleaned.startsWith("```")) {
    cleaned = cleaned
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim()
  } else {
    const firstBracket = cleaned.indexOf("[")
    const lastBracket = cleaned.lastIndexOf("]")
    const firstBrace = cleaned.indexOf("{")
    const lastBrace = cleaned.lastIndexOf("}")

    if (
      firstBracket !== -1 &&
      lastBracket !== -1 &&
      lastBracket > firstBracket &&
      (firstBrace === -1 || firstBracket < firstBrace)
    ) {
      cleaned = cleaned.slice(firstBracket, lastBracket + 1)
    } else if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      cleaned = cleaned.slice(firstBrace, lastBrace + 1)
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`Failed to parse AI daily tasks JSON: ${message}`)
  }

  let rawArray: unknown[] | null = null
  if (Array.isArray(parsed)) {
    rawArray = parsed
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>
    if (Array.isArray(obj.tasks)) {
      rawArray = obj.tasks
    } else if (Array.isArray(obj.blocks)) {
      rawArray = obj.blocks
    }
  }

  if (!rawArray || rawArray.length === 0) {
    throw new Error("Invalid daily tasks format: expected a non-empty JSON array of tasks.")
  }

  const validTypes = new Set(["deep_work", "revision", "test", "rest"])
  const tasks: DailyTaskBlock[] = []

  for (let i = 0; i < rawArray.length; i++) {
    const item = rawArray[i]
    if (typeof item === "string" && item.trim()) {
      tasks.push({
        start: `${String(6 + i * 2).padStart(2, "0")}:00`,
        end: `${String(7 + i * 2).padStart(2, "0")}:30`,
        task: item.trim(),
        type: "deep_work",
      })
      continue
    }

    if (!item || typeof item !== "object") {
      continue
    }

    const block = item as Record<string, unknown>
    const rawTask = block.task ?? block.title ?? block.name ?? block.description
    if (typeof rawTask !== "string" || !rawTask.trim()) {
      continue
    }

    const start =
      typeof block.start === "string" && block.start.trim()
        ? block.start.trim()
        : `${String(6 + i * 2).padStart(2, "0")}:00`
    const end =
      typeof block.end === "string" && block.end.trim()
        ? block.end.trim()
        : `${String(7 + i * 2).padStart(2, "0")}:30`
    const rawType =
      typeof block.type === "string" ? block.type.trim().toLowerCase() : "deep_work"
    const type = validTypes.has(rawType) ? rawType : "deep_work"

    tasks.push({
      start,
      end,
      task: rawTask.trim(),
      type,
    })
  }

  if (tasks.length === 0) {
    throw new Error("AI returned no valid tasks.")
  }

  return tasks.slice(0, 4)
}

export async function POST(req: NextRequest) {
  try {
    let body: GenerateDailyTasksRequestBody
    try {
      body = await req.json()
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON in request body." },
        { status: 400 }
      )
    }

    const { goalId } = body
    if (!goalId || typeof goalId !== "string" || !goalId.trim()) {
      return NextResponse.json(
        { error: "Missing or invalid required field: goalId." },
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

    // 2. Fetch goal details including current_progress
    const { data: goal, error: goalError } = await supabase
      .from("goals")
      .select(
        "id, title, why, deadline, daily_hours, current_level, current_progress, routine, sacrifice_cost, stop_doing_list"
      )
      .eq("id", goalId.trim())
      .eq("user_id", user.id)
      .maybeSingle()

    if (goalError) {
      return NextResponse.json(
        { error: `Failed to fetch goal: ${goalError.message}` },
        { status: 500 }
      )
    }

    if (!goal) {
      return NextResponse.json(
        { error: "Goal not found or access denied." },
        { status: 404 }
      )
    }

    // 3. Fetch last 3 days of daily_reports
    const threeDaysAgo = new Date()
    threeDaysAgo.setUTCDate(threeDaysAgo.getUTCDate() - 3)
    const threeDaysAgoStr = threeDaysAgo.toISOString().split("T")[0]

    const { data: recentReports, error: reportsError } = await supabase
      .from("daily_reports")
      .select("date, completed_tasks, hours_worked, ai_score, directive_tomorrow")
      .eq("user_id", user.id)
      .gte("date", threeDaysAgoStr)
      .order("date", { ascending: false })
      .limit(5)

    if (reportsError) {
      console.warn("[generate-daily-tasks] Failed to fetch recent daily_reports:", reportsError.message)
    }

    const recentReportsSummary =
      recentReports && recentReports.length > 0
        ? recentReports
            .map(
              (r) =>
                `- Date ${r.date}: Completed=[${extractReportTasksText(
                  r.completed_tasks
                )}], Hours=${r.hours_worked ?? 0}, Score=${r.ai_score ?? "N/A"}/10, Directive="${
                  r.directive_tomorrow || "None"
                }"`
            )
            .join("\n")
        : "- No daily reports logged in the last 3 days."

    // 4. Fetch user language preference and BYOK AI client
    const { data: settingsData } = await supabase
      .from("user_settings")
      .select("language")
      .eq("user_id", user.id)
      .maybeSingle()

    let aiClientResult: Awaited<ReturnType<typeof getAIClient>>
    try {
      aiClientResult = await getAIClient(user.id)
    } catch (keyError: unknown) {
      const message = keyError instanceof Error ? keyError.message : String(keyError)
      return NextResponse.json({ error: message }, { status: 402 })
    }

    const routine = (goal.routine as { wake_up_time?: string; sleep_time?: string } | null) || {}
    const wakeUpTime = routine.wake_up_time?.trim() || "05:00"
    const sleepTime = routine.sleep_time?.trim() || "22:00"
    const systemPrompt = getSystemPrompt(settingsData?.language || "en")

    const userPrompt = `
GOAL DETAILS:
- Title: ${goal.title}
- Core Why: ${goal.why}
- Deadline: ${goal.deadline}
- Daily Hours Committed: ${goal.daily_hours} hours/day
- Current Level: ${goal.current_level}
- Routine Window: Wake Up ${wakeUpTime}, Sleep ${sleepTime}

[USER'S PAST ACHIEVEMENTS / CURRENT PROGRESS]:
${goal.current_progress?.trim() || "None specified"}

RECENT DAILY REPORTS (LAST 3 DAYS):
${recentReportsSummary}

MISSION:
Generate ONLY today's 3-4 tasks to move the user closer to their goal. Consider what they have already done (current_progress) and what they did recently (daily_reports). Do NOT repeat past tasks.

CRITICAL OUTPUT RULES:
1. Respond ONLY with a single valid JSON array containing 3 to 4 task objects.
2. Do NOT wrap the JSON in markdown code fences (\`\`\`json or \`\`\`).
3. Do NOT include any explanatory text before or after the JSON array.
4. ZERO EMOJIS anywhere.
5. Each task object MUST have this exact shape:
[
  {
    "start": "06:00",
    "end": "07:30",
    "task": "Specific concrete action building on previous progress",
    "type": "deep_work"
  }
]
6. Each "type" must be one of: "deep_work", "revision", "test", or "rest".
7. Respect the user's routine (${wakeUpTime} to ${sleepTime}) and ${goal.daily_hours} committed daily hours.
`.trim()

    let responseText = ""
    try {
      responseText = await callAI(aiClientResult, systemPrompt, userPrompt, 1500)
    } catch (aiError: unknown) {
      const message = aiError instanceof Error ? aiError.message : String(aiError)
      console.error("[generate-daily-tasks] AI API invocation failure:", aiError)
      return NextResponse.json({ error: message }, { status: 500 })
    }

    if (!responseText.trim()) {
      return NextResponse.json(
        { error: "AI returned an empty response." },
        { status: 500 }
      )
    }

    let tasks: DailyTaskBlock[]
    try {
      tasks = parseAndValidateDailyTasks(responseText)
    } catch (validationError: unknown) {
      const message =
        validationError instanceof Error
          ? validationError.message
          : String(validationError)
      console.error(
        "[generate-daily-tasks] JSON validation failure:",
        message,
        "Raw text:",
        responseText
      )
      return NextResponse.json(
        { error: `Invalid daily tasks generated: ${message}` },
        { status: 500 }
      )
    }

    return NextResponse.json(tasks, { status: 200 })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal server error"
    console.error("[generate-daily-tasks] Unhandled error:", error)
    return NextResponse.json(
      { error: `Internal server error: ${message}` },
      { status: 500 }
    )
  }
}

export async function DELETE() {
  try {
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

    const todayDateStr = new Date().toISOString().split("T")[0]
    const { error: deleteError } = await supabase
      .from("daily_reports")
      .delete()
      .eq("user_id", user.id)
      .eq("date", todayDateStr)

    if (deleteError) {
      return NextResponse.json(
        { error: `Failed to clear today's report: ${deleteError.message}` },
        { status: 500 }
      )
    }

    return NextResponse.json({ cleared: true, date: todayDateStr }, { status: 200 })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal server error"
    return NextResponse.json(
      { error: `Internal server error: ${message}` },
      { status: 500 }
    )
  }
}
