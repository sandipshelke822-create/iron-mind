"use client"

import * as React from "react"
import Link from "next/link"
import { useParams, usePathname } from "next/navigation"
import { createClient } from "@/lib/supabase/client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  MessageSquare,
  X,
  Send,
  Loader2,
  ShieldAlert,
  Target,
  Crosshair,
  RefreshCw,
} from "lucide-react"
import { cn } from "@/lib/utils"

interface ChatMessage {
  id: string
  role: "user" | "assistant"
  content: string
  suggestedNextTask?: string
  progressUpdated?: boolean
}

interface ChatApiResponse {
  reply: string
  success_probability: number
  suggested_next_task: string
  progress_updated?: boolean
}

const INITIAL_COACH_MESSAGE: ChatMessage = {
  id: "initial-coach-msg",
  role: "assistant",
  content:
    "Batao warrior, apne goal ke liye abhi tak kya kar liya hai? Koi bahana nahi, sirf sach batao.",
}

function GoalChatbotInner() {
  const params = useParams<{ goalId?: string }>()
  const pathname = usePathname()

  const [isOpen, setIsOpen] = React.useState<boolean>(false)
  const [activeGoalId, setActiveGoalId] = React.useState<string | null>(null)
  const [activeGoalTitle, setActiveGoalTitle] = React.useState<string>("")
  const [isLoadingGoal, setIsLoadingGoal] = React.useState<boolean>(false)

  const [messages, setMessages] = React.useState<ChatMessage[]>([
    INITIAL_COACH_MESSAGE,
  ])
  const [inputValue, setInputValue] = React.useState<string>("")
  const [isSending, setIsSending] = React.useState<boolean>(false)
  const [isRegenerating, setIsRegenerating] = React.useState<boolean>(false)
  const [progressUpdated, setProgressUpdated] = React.useState<boolean>(false)
  const [successProbability, setSuccessProbability] = React.useState<number | null>(
    null
  )
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null)

  const messagesEndRef = React.useRef<HTMLDivElement | null>(null)
  const isSubmittingRef = React.useRef<boolean>(false)

  // Scroll to bottom when messages or loading state update
  React.useEffect(() => {
    if (isOpen) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" })
    }
  }, [messages, isSending, isOpen])

  // Fetch active goal when chat opens or route/params change
  React.useEffect(() => {
    let isMounted = true

    async function resolveActiveGoal() {
      const routeGoalId =
        typeof params?.goalId === "string" ? params.goalId : null

      setIsLoadingGoal(true)
      try {
        const supabase = createClient()
        const {
          data: { user },
        } = await supabase.auth.getUser()

        if (!user || !isMounted) {
          if (isMounted) {
            setActiveGoalId(null)
            setActiveGoalTitle("")
          }
          return
        }

        if (routeGoalId) {
          const { data: specificGoal } = await supabase
            .from("goals")
            .select("id, title")
            .eq("id", routeGoalId)
            .eq("user_id", user.id)
            .maybeSingle()

          if (specificGoal && isMounted) {
            setActiveGoalId(specificGoal.id)
            setActiveGoalTitle(specificGoal.title)
            return
          }
        }

        const { data: latestGoal } = await supabase
          .from("goals")
          .select("id, title")
          .eq("user_id", user.id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle()

        if (isMounted) {
          setActiveGoalId(latestGoal?.id ?? null)
          setActiveGoalTitle(latestGoal?.title ?? "")
        }
      } catch (err) {
        console.error("[GoalChatbot] Failed to resolve active goal:", err)
      } finally {
        if (isMounted) {
          setIsLoadingGoal(false)
        }
      }
    }

    if (isOpen) {
      void resolveActiveGoal()
    }

    return () => {
      isMounted = false
    }
  }, [isOpen, params?.goalId, pathname])

  const handleSendMessage = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const trimmed = inputValue.trim()
    if (!trimmed || isSending || isSubmittingRef.current) return

    if (!activeGoalId) {
      setErrorMsg("Pehle apna goal set karo (/goal/new), phir coach se baat karo.")
      return
    }

    isSubmittingRef.current = true
    setErrorMsg(null)
    const userMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: "user",
      content: trimmed,
    }

    const historyPayload = messages.map((m) => ({
      role: m.role,
      content: m.content,
    }))

    setMessages((prev) => [...prev, userMessage])
    setInputValue("")
    setIsSending(true)

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goalId: activeGoalId,
          message: trimmed,
          chatHistory: historyPayload,
        }),
      })

      if (!response.ok) {
        const errJson = (await response.json().catch(() => ({}))) as {
          error?: string
        }
        throw new Error(
          errJson.error || `Coach se connect nahi ho paya (HTTP ${response.status}).`
        )
      }

      const data = (await response.json()) as ChatApiResponse
      const didUpdateProgress = Boolean(data.progress_updated)

      const assistantMessage: ChatMessage = {
        id: `assistant-${Date.now()}`,
        role: "assistant",
        content: data.reply,
        suggestedNextTask: data.suggested_next_task,
        progressUpdated: didUpdateProgress,
      }

      setMessages((prev) => [...prev, assistantMessage])
      if (typeof data.success_probability === "number") {
        setSuccessProbability(data.success_probability)
      }
      if (didUpdateProgress) {
        setProgressUpdated(true)
      }
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "Kuch error aa gaya. Dobara try karo."
      setErrorMsg(msg)
    } finally {
      setIsSending(false)
      isSubmittingRef.current = false
    }
  }

  const handleRegeneratePlan = async () => {
    if (!activeGoalId || isRegenerating) return

    setErrorMsg(null)
    setIsRegenerating(true)

    try {
      const supabase = createClient()
      const { data: goalData, error: goalErr } = await supabase
        .from("goals")
        .select("*")
        .eq("id", activeGoalId)
        .single()

      if (goalErr || !goalData) {
        throw new Error(goalErr?.message || "Active goal details could not be loaded.")
      }

      const res = await fetch("/api/generate-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goalId: goalData.id,
          title: goalData.title,
          why: goalData.why,
          deadline: goalData.deadline,
          dailyHours: goalData.daily_hours,
          currentLevel: goalData.current_level,
          routine: goalData.routine,
          sacrifice_cost: goalData.sacrifice_cost,
          stop_doing_list: goalData.stop_doing_list,
          current_progress: goalData.current_progress,
        }),
      })

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          error?: string
        }
        throw new Error(
          errJson.error || `Failed to regenerate war plan (HTTP ${res.status}).`
        )
      }

      setProgressUpdated(false)
      window.location.href = window.location.pathname
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "War plan regenerate nahi ho paya."
      setErrorMsg(msg)
      setIsRegenerating(false)
    }
  }

  const isLowProbability =
    successProbability !== null && successProbability < 50

  return (
    <>
      {/* Floating Chat Panel */}
      {isOpen && (
        <div
          role="dialog"
          aria-label="IRON MIND COACH"
          className="fixed bottom-20 right-4 sm:right-6 z-50 w-[calc(100vw-2rem)] sm:w-[420px] h-[560px] max-h-[80vh] bg-[#0a0a0a] border-2 border-[#8B0000] rounded-none shadow-2xl shadow-black/90 flex flex-col overflow-hidden font-mono"
        >
          {/* Header */}
          <div className="bg-[#0a0a0a] border-b-2 border-[#8B0000] px-4 py-3 flex items-center justify-between gap-2 shrink-0">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Crosshair className="size-4 text-[#8B0000] shrink-0" />
                <h2 className="text-xs sm:text-sm font-black uppercase tracking-widest text-[#f5f5f5] font-mono">
                  IRON MIND COACH
                </h2>
              </div>
              {activeGoalTitle && (
                <p className="text-[11px] font-mono text-[#a3a3a3] truncate mt-0.5 uppercase">
                  {activeGoalTitle}
                </p>
              )}
            </div>

            <button
              type="button"
              onClick={() => setIsOpen(false)}
              aria-label="Chat band karo"
              className="size-8 rounded-none border border-[#262626] bg-[#1a1a1a] text-[#a3a3a3] hover:text-[#f5f5f5] hover:border-[#8B0000] flex items-center justify-center transition-colors cursor-pointer shrink-0"
            >
              <X className="size-4" />
            </button>
          </div>

          {/* Success Probability Bar */}
          <div className="bg-[#111111] border-b border-[#262626] px-4 py-2.5 space-y-1.5 shrink-0">
            <div className="flex items-center justify-between text-[11px] font-mono font-bold uppercase tracking-wider">
              <span className="text-[#a3a3a3]">SUCCESS PROBABILITY:</span>
              <span
                className={cn(
                  isLowProbability ? "text-[#8B0000]" : "text-[#f5f5f5]"
                )}
              >
                {successProbability !== null ? `${successProbability}%` : "--%"}
              </span>
            </div>
            <div className="h-2 w-full rounded-none bg-[#0a0a0a] border border-[#262626] overflow-hidden">
              <div
                className={cn(
                  "h-full rounded-none transition-all duration-300",
                  isLowProbability ? "bg-[#8B0000]" : "bg-[#f5f5f5]"
                )}
                style={{
                  width: `${successProbability !== null ? successProbability : 0}%`,
                }}
              />
            </div>
          </div>

          {/* Scrollable Message Area */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-[#0a0a0a] font-mono">
            {!isLoadingGoal && !activeGoalId && (
              <div className="rounded-none border-2 border-[#8B0000] bg-[#0a0a0a] p-3 text-xs font-mono text-[#a3a3a3] space-y-2">
                <p>Koi active goal nahi mila. Pehle apna mission lock karo.</p>
                <Link
                  href="/goal/new"
                  onClick={() => setIsOpen(false)}
                  className="inline-flex items-center gap-1.5 text-[#f5f5f5] font-bold uppercase tracking-wider underline underline-offset-4 hover:text-red-400"
                >
                  <Target className="size-3.5 text-[#8B0000]" />
                  <span>Naya Goal Set Karo</span>
                </Link>
              </div>
            )}

            {messages.map((msg, idx) => {
              const isUser = msg.role === "user"
              const isLatestMessage = idx === messages.length - 1
              return (
                <div
                  key={msg.id}
                  className={cn(
                    "flex flex-col max-w-[90%] space-y-1.5",
                    isUser ? "ml-auto items-end" : "mr-auto items-start"
                  )}
                >
                  <span className="text-[10px] font-mono font-bold uppercase tracking-widest text-[#a3a3a3]">
                    {isUser ? "TUM // LOG" : "IRON MIND // COACH"}
                  </span>

                  <div
                    className={cn(
                      "rounded-none px-3.5 py-3 text-xs sm:text-[13px] font-mono leading-relaxed whitespace-pre-wrap",
                      isUser
                        ? "bg-[#262626] text-[#f5f5f5] border border-[#3a3a3a]"
                        : "bg-[#0a0a0a] border-2 border-[#8B0000] text-[#f5f5f5]"
                    )}
                  >
                    <p>{msg.content}</p>

                    {!isUser && msg.suggestedNextTask && (
                      <div className="mt-3 pt-2.5 border-t border-[#8B0000]/60 space-y-1">
                        <div className="text-[10px] font-mono font-black uppercase tracking-widest text-[#8B0000]">
                          AGLA IMMEDIATE TASK:
                        </div>
                        <p className="text-xs font-bold text-[#f5f5f5]">
                          {msg.suggestedNextTask}
                        </p>
                      </div>
                    )}
                  </div>

                  {!isUser && isLatestMessage && msg.progressUpdated && progressUpdated && (
                    <Button
                      type="button"
                      disabled={isRegenerating}
                      onClick={() => void handleRegeneratePlan()}
                      className="w-full rounded-none bg-[#8B0000] hover:bg-[#6e0000] text-[#f5f5f5] border-2 border-[#f5f5f5]/20 font-mono font-black text-[11px] uppercase tracking-widest py-2.5 px-3 h-auto flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isRegenerating ? (
                        <>
                          <Loader2 className="size-3.5 animate-spin shrink-0" />
                          <span>REGENERATING WAR PLAN...</span>
                        </>
                      ) : (
                        <>
                          <RefreshCw className="size-3.5 shrink-0" />
                          <span>PROGRESS SAVED. REGENERATE WAR PLAN.</span>
                        </>
                      )}
                    </Button>
                  )}
                </div>
              )
            })}

            {isSending && (
              <div className="mr-auto flex items-center gap-2 rounded-none bg-[#0a0a0a] border-2 border-[#8B0000] px-3.5 py-2.5 text-xs font-mono text-[#a3a3a3]">
                <Loader2 className="size-3.5 animate-spin text-[#8B0000]" />
                <span>COACH JAWAB TAIYAAR KAR RAHA HAI...</span>
              </div>
            )}

            {errorMsg && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-none border-2 border-[#8B0000] bg-[#1a0808] px-3 py-2 text-xs font-mono text-red-400"
              >
                <ShieldAlert className="size-4 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* Terminal Command Line Input Bar */}
          <form
            onSubmit={handleSendMessage}
            className="bg-[#0a0a0a] border-t-2 border-[#8B0000] p-3 flex items-center gap-2 shrink-0 font-mono"
          >
            <div className="flex-1 flex items-center bg-[#0a0a0a] border-2 border-[#8B0000] rounded-none px-2.5 h-10 focus-within:border-[#f5f5f5]">
              <span className="text-emerald-400 font-mono font-bold text-sm mr-2 select-none">
                &gt;_
              </span>
              <Input
                type="text"
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                disabled={isSending || isRegenerating}
                placeholder="Kuch poocho..."
                aria-label="Kuch poocho"
                className="h-full border-0 bg-transparent p-0 rounded-none font-mono text-emerald-400 placeholder:text-emerald-400/40 focus-visible:ring-0 focus-visible:border-0 text-xs sm:text-sm"
              />
            </div>
            <Button
              type="submit"
              disabled={isSending || isRegenerating || !inputValue.trim()}
              aria-label="Message bhejo"
              className="h-10 px-3.5 rounded-none bg-[#8B0000] hover:bg-[#6e0000] text-[#f5f5f5] border-2 border-[#8B0000] font-mono font-black uppercase tracking-wider shrink-0 cursor-pointer disabled:opacity-50"
            >
              {isSending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Send className="size-4" />
              )}
            </Button>
          </form>
        </div>
      )}

      {/* Floating Toggle Button */}
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-label={isOpen ? "IRON MIND Coach band karo" : "IRON MIND Coach kholo"}
        className="fixed bottom-5 right-4 sm:right-6 z-50 size-13 rounded-none bg-[#8B0000] hover:bg-[#6e0000] text-[#f5f5f5] border-2 border-[#f5f5f5]/20 shadow-xl shadow-black/80 flex items-center justify-center transition-all cursor-pointer"
      >
        {isOpen ? (
          <X className="size-5" />
        ) : (
          <MessageSquare className="size-5" />
        )}
      </button>
    </>
  )
}

export function GoalChatbot() {
  return (
    <React.Suspense fallback={null}>
      <GoalChatbotInner />
    </React.Suspense>
  )
}
