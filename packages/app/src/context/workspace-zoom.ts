import { createSignal } from "solid-js"

const STORAGE_KEY = "consortium.workspace-zoom"
export const ZOOM_LEVELS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const
export const DEFAULT_ZOOM = 1

const load = (): Record<string, number> => {
  if (typeof localStorage === "undefined") return {}
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {}
  } catch {
    return {}
  }
}

const save = (state: Record<string, number>) => {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* ignore quota / privacy errors */
  }
}

const [zoomMap, setZoomMap] = createSignal<Record<string, number>>(load())

const clampToLevel = (value: number): number => {
  let nearest: number = ZOOM_LEVELS[0]
  let bestDiff = Math.abs(value - nearest)
  for (const level of ZOOM_LEVELS) {
    const diff = Math.abs(value - level)
    if (diff < bestDiff) {
      nearest = level
      bestDiff = diff
    }
  }
  return nearest
}

export const getWorkspaceZoom = (key: string | undefined | null): number => {
  if (!key) return DEFAULT_ZOOM
  return zoomMap()[key] ?? DEFAULT_ZOOM
}

const setLevel = (key: string, next: number) => {
  const level = clampToLevel(next)
  setZoomMap((prev) => {
    const updated = { ...prev }
    if (level === DEFAULT_ZOOM) delete updated[key]
    else updated[key] = level
    save(updated)
    return updated
  })
  return level
}

export const zoomIn = (key: string): number => {
  const current = getWorkspaceZoom(key)
  const idx = ZOOM_LEVELS.indexOf(clampToLevel(current) as (typeof ZOOM_LEVELS)[number])
  const next = ZOOM_LEVELS[Math.min(ZOOM_LEVELS.length - 1, idx + 1)]
  return setLevel(key, next)
}

export const zoomOut = (key: string): number => {
  const current = getWorkspaceZoom(key)
  const idx = ZOOM_LEVELS.indexOf(clampToLevel(current) as (typeof ZOOM_LEVELS)[number])
  const next = ZOOM_LEVELS[Math.max(0, idx - 1)]
  return setLevel(key, next)
}

export const resetWorkspaceZoom = (key: string): number => setLevel(key, DEFAULT_ZOOM)
