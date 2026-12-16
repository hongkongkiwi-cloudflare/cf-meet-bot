import type { Evidence } from './types'

export class ApiError extends Error { constructor(message: string, public status: number) { super(message) } }
export async function api<T>(path: string, options: RequestInit = {}, csrf?: string): Promise<T> {
  const headers = new Headers(options.headers)
  if (options.body) headers.set('Content-Type', 'application/json')
  if (csrf) headers.set('X-CSRF-Token', csrf)
  const response = await fetch(path, { ...options, headers, credentials: 'same-origin' })
  if (!response.ok) {
    let message = `Request failed (${response.status})`
    try { const body = await response.json() as { error?: string }; if (body.error) message = body.error } catch { /* A non-JSON error still needs a useful message. */ }
    throw new ApiError(message, response.status)
  }
  if (response.status === 204) return null as T
  return response.json() as Promise<T>
}
export function errorMessage(error: unknown) { return error instanceof Error ? error.message : 'Something went wrong.' }
export function date(value: string | null) { if (!value) return 'Date unavailable'; const d = new Date(value); return Number.isNaN(d.getTime()) ? value : d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) }
export function time(ms: number) { const seconds = Math.floor(ms / 1000); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` }
export function evidenceText(value: Evidence): string { if (typeof value === 'string') return value; if (Array.isArray(value)) return value.map(evidenceText).join(' · '); if (value && typeof value === 'object') return Object.values(value).map(evidenceText).filter(Boolean).join(' · '); return value == null ? '' : String(value) }
