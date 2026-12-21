import { inject, type Component as VueComponent, type ComputedRef, type InjectionKey } from 'vue'
import type {
  A2UIComponent,
  Action,
  ChildList,
  DynamicBoolean,
  DynamicNumber,
  DynamicString,
  DynamicStringList,
} from '../../types/a2ui'

export interface A2UIContext {
  dataModelRef: ComputedRef<Record<string, any>>
  getComponentById: (id: string) => A2UIComponent | undefined
  getVueComponent: (name: string) => VueComponent | null
  handleAction: (action: Action, sourceComponentId?: string) => void
  handleDataUpdate: (path: string, value: any) => void
  resolveString: (v: DynamicString | undefined) => string
  resolveNumber: (v: DynamicNumber | undefined) => number
  resolveBoolean: (v: DynamicBoolean | undefined) => boolean
  resolveStringList: (v: DynamicStringList | undefined) => string[]
  resolveChildren: (v: ChildList | undefined) => string[]
}

export const A2UI_CONTEXT_KEY: InjectionKey<A2UIContext> = Symbol('a2ui-context')

export function useA2UIContext(): A2UIContext {
  const ctx = inject(A2UI_CONTEXT_KEY)
  if (!ctx) {
    throw new Error('[A2UI] useA2UIContext() must be called inside <A2UIRenderer>')
  }
  return ctx
}
