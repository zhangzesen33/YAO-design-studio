import type { TLEditorSnapshot } from 'tldraw'

export type BoardSummary = {
  id: string
  name: string
  cover: string
  revision: number
  updated_at: number
}

export type BoardRecord = BoardSummary & { snapshot: TLEditorSnapshot | null }
export type ImageAsset = { id: string; name: string }
export type Task = {
  task_id: string
  status: string
  video_path_url?: string
  error_message?: string
  error_code?: string
}

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message)
  }
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options)
  const result = await response.json().catch(() => null)
  if (!response.ok || !result) {
    throw new ApiError(result?.error || '工作台暂时无法响应，请稍后重试。', response.status)
  }
  return result
}

export function postJson<T>(path: string, data: object): Promise<T> {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

export function postForm<T>(path: string, body: FormData): Promise<T> {
  return api(path, { method: 'POST', body })
}

export function imageUrl(assetId: string) {
  return '/canvas-assets/' + encodeURIComponent(assetId)
}
