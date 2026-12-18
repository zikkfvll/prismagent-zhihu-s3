// The frozen artwork owns the renderer. Share its hook dispatcher with adapter components.
let current: () => typeof import('react')
export function setCompetitionReact(value: () => typeof import('react')) { current = value }
export const useState: typeof import('react').useState = (...args: any[]) => (current().useState as any)(...args)
export const useEffect: typeof import('react').useEffect = (...args: any[]) => (current().useEffect as any)(...args)
export const useRef: typeof import('react').useRef = (...args: any[]) => (current().useRef as any)(...args)
export const useId: typeof import('react').useId = () => current().useId()
export const useLayoutEffect: typeof import('react').useLayoutEffect = (...args: any[]) => (current().useLayoutEffect as any)(...args)
export const useMemo: typeof import('react').useMemo = (...args: any[]) => (current().useMemo as any)(...args)
export const useCallback: typeof import('react').useCallback = (...args: any[]) => (current().useCallback as any)(...args)
export type { CSSProperties, ReactNode } from 'react'
