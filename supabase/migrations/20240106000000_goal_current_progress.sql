-- IRON MIND: Goal Current Progress Schema Migration
-- Migration: 20240106000000_goal_current_progress.sql

-- Add current_progress column to goals table
ALTER TABLE public.goals
ADD COLUMN IF NOT EXISTS current_progress TEXT;

COMMENT ON COLUMN public.goals.current_progress IS 'Summary of what the user has already achieved or completed toward this goal.';
