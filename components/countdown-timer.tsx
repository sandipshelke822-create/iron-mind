"use client"

import * as React from "react"
import { Timer, AlertTriangle } from "lucide-react"
import { cn } from "@/lib/utils"

interface CountdownTimerProps {
  deadline: string | Date
  className?: string
}

interface TimeRemaining {
  expired: boolean
  days: number
  hours: number
  minutes: number
  seconds: number
}

function parseDeadlineTimestamp(deadline: string | Date): number | null {
  if (deadline instanceof Date) {
    const ms = deadline.getTime()
    return Number.isNaN(ms) ? null : ms
  }

  const trimmed = deadline.trim()
  if (!trimmed) return null

  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1])
    const month = Number(dateOnlyMatch[2])
    const day = Number(dateOnlyMatch[3])
    return new Date(year, month - 1, day, 23, 59, 59, 999).getTime()
  }

  const parsed = new Date(trimmed).getTime()
  return Number.isNaN(parsed) ? null : parsed
}

function computeTimeRemaining(targetMs: number | null): TimeRemaining {
  if (targetMs === null) {
    return { expired: true, days: 0, hours: 0, minutes: 0, seconds: 0 }
  }

  const diffMs = targetMs - Date.now()
  if (diffMs <= 0) {
    return { expired: true, days: 0, hours: 0, minutes: 0, seconds: 0 }
  }

  const totalSeconds = Math.floor(diffMs / 1000)
  const days = Math.floor(totalSeconds / 86400)
  const hours = Math.floor((totalSeconds % 86400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60

  return {
    expired: false,
    days,
    hours,
    minutes,
    seconds,
  }
}

export function CountdownTimer({ deadline, className }: CountdownTimerProps) {
  const [remaining, setRemaining] = React.useState<TimeRemaining | null>(null)

  React.useEffect(() => {
    const targetMs = parseDeadlineTimestamp(deadline)

    const updateTimer = () => {
      setRemaining(computeTimeRemaining(targetMs))
    }

    updateTimer()
    const intervalId = window.setInterval(updateTimer, 1000)

    return () => {
      window.clearInterval(intervalId)
    }
  }, [deadline])

  const pad = (val: number) => String(val).padStart(2, "0")

  return (
    <div
      className={cn(
        "bg-[#0a0a0a] border-2 border-[#8B0000] rounded-none p-5 sm:p-6 shadow-xl shadow-[#8B0000]/15",
        className
      )}
    >
      <div className="flex items-center justify-between border-b border-[#262626] pb-3 mb-4">
        <div className="flex items-center gap-2">
          {remaining?.expired ? (
            <AlertTriangle className="size-4 text-[#8B0000]" />
          ) : (
            <Timer className="size-4 text-[#8B0000]" />
          )}
          <span className="text-xs font-mono font-black tracking-widest text-[#8B0000] uppercase">
            TERMINAL COUNTDOWN // DEADLINE CLOCK
          </span>
        </div>
        <span className="text-[11px] font-mono text-[#a3a3a3] uppercase tracking-wider">
          LIVE 1S TICK
        </span>
      </div>

      {remaining?.expired ? (
        <div className="py-2 text-center">
          <p className="font-mono font-black text-xl sm:text-3xl tracking-widest text-[#8B0000] uppercase">
            DEADLINE REACHED. TIME IS UP.
          </p>
        </div>
      ) : (
        <div className="py-1 text-center">
          <p className="font-mono font-black text-xl sm:text-3xl md:text-4xl tracking-tight text-[#f5f5f5] tabular-nums uppercase">
            <span>{remaining ? remaining.days : "--"}</span>{" "}
            <span className="text-[#a3a3a3] text-sm sm:text-lg">DAYS</span>{" "}
            <span className="text-[#8B0000]">|</span>{" "}
            <span>{remaining ? pad(remaining.hours) : "--"}</span>{" "}
            <span className="text-[#a3a3a3] text-sm sm:text-lg">HRS</span>{" "}
            <span className="text-[#8B0000]">|</span>{" "}
            <span>{remaining ? pad(remaining.minutes) : "--"}</span>{" "}
            <span className="text-[#a3a3a3] text-sm sm:text-lg">MINS</span>{" "}
            <span className="text-[#8B0000]">|</span>{" "}
            <span className="text-[#8B0000]">
              {remaining ? pad(remaining.seconds) : "--"}
            </span>{" "}
            <span className="text-[#a3a3a3] text-sm sm:text-lg">SECS</span>
          </p>
        </div>
      )}
    </div>
  )
}
