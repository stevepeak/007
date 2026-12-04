import {
  Activity,
  Cable,
  Bot,
  Boxes,
  History,
  Lightbulb,
  Plug,
  SlidersHorizontal,
  Target,
  ThumbsUp,
  Wrench,
  Workflow as WorkflowIcon,
  type LucideIcon,
} from 'lucide-react'

import type { WfCrumb } from './shell'

// The canonical breadcrumb root for each top-level 007 section — its icon and
// signature color, matching the hub cards (see DEFAULT_WF_SECTIONS). Use
// sectionCrumb() so every section reads consistently: Evals / … , Workflows / … .

type WfSectionKey =
  | 'workflows'
  | 'agents'
  | 'tools'
  | 'runs'
  | 'evals'
  | 'models'
  | 'activity'
  | 'feedback'
  | 'insights'
  | 'connectors'
  | 'mcp'
  | 'settings'

const SECTIONS: Record<
  WfSectionKey,
  { title: string; icon: LucideIcon; iconClassName: string; to: string }
> = {
  workflows: { title: 'Workflows', icon: WorkflowIcon, iconClassName: 'text-indigo-500', to: 'workflows' },
  agents: { title: 'Agents', icon: Bot, iconClassName: 'text-violet-500', to: 'agents' },
  tools: { title: 'Tools', icon: Wrench, iconClassName: 'text-emerald-500', to: 'tools' },
  runs: { title: 'Runs', icon: Activity, iconClassName: 'text-sky-500', to: 'runs' },
  evals: { title: 'Evals', icon: Target, iconClassName: 'text-rose-500', to: 'evals' },
  models: { title: 'Models', icon: Boxes, iconClassName: 'text-amber-500', to: 'models' },
  activity: { title: 'Activity', icon: History, iconClassName: 'text-slate-500', to: 'activity' },
  feedback: { title: 'Feedback', icon: ThumbsUp, iconClassName: 'text-teal-500', to: 'feedback' },
  insights: { title: 'Insights', icon: Lightbulb, iconClassName: 'text-orange-500', to: 'insights' },
  connectors: { title: 'Connectors', icon: Cable, iconClassName: 'text-amber-500', to: 'connectors' },
  mcp: { title: 'MCP', icon: Plug, iconClassName: 'text-fuchsia-500', to: 'mcp' },
  settings: { title: 'Settings', icon: SlidersHorizontal, iconClassName: 'text-slate-500', to: 'settings' },
}

/**
 * Root breadcrumb for a section — its colored icon + title. Links to the
 * section's landing page by default; pass `current: true` on that landing page
 * itself (no link), or `to` to override the destination (e.g. a scoped runs list).
 */
export function sectionCrumb(
  key: WfSectionKey,
  opts?: { to?: string; current?: boolean },
): WfCrumb {
  const s = SECTIONS[key]
  return {
    label: s.title,
    to: opts?.current ? undefined : (opts?.to ?? s.to),
    icon: s.icon,
    iconClassName: s.iconClassName,
  }
}
