import type { AssistantSettings } from './AssistantPanel'

export type Session = { user: { id: string; email: string }; organization: { id: string; name: string; role: string }; csrfToken: string }
export type LinearSettings = { teamId: string | null; projectId: string | null; assigneeId: string | null; labelIds: string[]; mcpEnabled: boolean }
export type Settings = { model: string; prompt: string; language: string; linear: LinearSettings; assistant: AssistantSettings; slackChannel: string | null }
export type Meeting = { id: string; title: string; startTime: string | null; endTime?: string | null; status: string; calendarStatus: string | null; lifecycleStatus: string | null; joinable: boolean; rescheduled: boolean; meetUrl: string | null; generation: unknown }
export type Overview = { meetings: Meeting[]; connections: { google: { connected: boolean }; drive: { connected: boolean }; slack: { connected: boolean; teamName?: string }; linear: { connected: boolean; mcpEnabled: boolean } }; settings: Settings; models: { id: string; label: string }[] }
export type Evidence = unknown
export type Action = { text: string; evidence?: Evidence; owner?: string | null; due?: string | null }
export type CapturePolicy = { enabled: boolean; botEmail: string; consentAcknowledged: boolean }
export type CaptureSchedule = { id: string; meetingId: string; revision: number; status: 'queued' | 'dispatched' | 'awaiting_admission' | 'completed' | 'cancelled' | 'invalidated' | 'failed' | 'unknown'; runId: string | null; generation: unknown; dueAt: string; eventStart: string; meetUrl: string; stopPending?: boolean; stopConfirmed?: boolean }
export type Retention = { audioDays: number; resultDays: number }
export type CaptureStatus = { phase: string; mode: string; run_id: string | null; recording?: { pcm_bytes: number; duration_ms: number } | null; upload_state?: string; message?: string | null }
export type Detail = { revision: number; processingFailure?: { code: string; attempts: number; recordedAt: number } | null; captureSchedule: CaptureSchedule | null; meeting: Meeting; effectiveSettings: Settings; overrideSettings: (Partial<Omit<Settings, 'assistant'>> & { assistant?: Partial<AssistantSettings> }) | null; transcript: { segments?: { id: string; startMs: number; endMs: number; text: string; speaker?: string | null }[] } | null; summary: { overview?: string; decisions?: { text: string; evidence?: Evidence }[]; actions?: Action[] } | null; exports: { actionIndex: number; status: string; issueUrl?: string; operationKey?: string }[]; noteExports: { googleDoc: { status: string; url?: string; operationKey?: string } | null; slack: { channelId: string; status: string; url?: string; operationKey?: string }[] } }
export type Option = { id: string; name: string }
export type Options = { teams: Option[]; projects: Option[]; assignees: Option[]; labels: Option[] }
export type Workspace = { id: string; name: string; role: string; personal: boolean }
export type Member = { id: string; email: string; role: string }
export type Invitation = { id: string; email: string; role: string; expiresAt: string }
export type Tab = 'meetings' | 'settings' | 'connections' | 'workspace'
