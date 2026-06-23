/**
 * Base font-size scale.
 *
 * One lever, 0.9–1.4. 1.0 = default (the theme's base size). Higher = larger
 * UI text everywhere. Implemented by writing the root `html` font-size in px,
 * which scales every `rem` unit in the app (Tailwind's text-sm/base/lg, the
 * conversation font-size vars that reference rem, spacing, etc.) — the single
 * most effective knob for "the font is too small."
 *
 * Renderer-only: persisted to localStorage, no main-process mirror needed.
 */

import { atom } from 'nanostores'

import { persistString, storedString } from '@/lib/storage'

const KEY = 'hermes.desktop.fontScale.v1'

// Base px the scale multiplies. Matches the body font-size in styles.css so
// scale=1 reproduces the shipped default exactly.
const BASE_PX = 13

const MIN = 0.9
const MAX = 1.4

const clamp = (n: number): number => Math.min(MAX, Math.max(MIN, Math.round(n * 100) / 100))

const read = (): number => {
  const n = Number(storedString(KEY))

  return Number.isFinite(n) ? clamp(n) : 1
}

export const $fontScale = atom<number>(typeof window === 'undefined' ? 1 : read())

function apply(scale: number): void {
  if (typeof document === 'undefined') return
  // html { font-size } drives the rem scale (styles.css). Overriding in px
  // makes the whole UI scale with this single value.
  document.documentElement.style.fontSize = `${BASE_PX * scale}px`
}

export function setFontScale(scale: number): void {
  $fontScale.set(clamp(scale))
}

if (typeof window !== 'undefined') {
  // Apply on load so a saved preference takes effect before first paint.
  apply($fontScale.get())
  $fontScale.subscribe(scale => {
    apply(scale)
    persistString(KEY, String(scale))
  })
}
