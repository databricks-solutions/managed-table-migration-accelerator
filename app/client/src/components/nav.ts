import {
  LayoutDashboard,
  Table2,
  Layers,
  TriangleAlert,
  Waves,
  Wrench,
  PanelsTopLeft,
  History,
  CirclePause,
  Gauge,
  Radar,
  ClipboardList,
  BookOpen,
  Settings,
  type LucideIcon,
} from 'lucide-react';
import { PAGE_COPY } from '../lib/sectionCopy';

export interface NavItem {
  path: string;
  label: string;
  icon: LucideIcon;
}

export interface NavGroup {
  label: 'Primary' | 'Advanced' | 'Support';
  items: NavItem[];
}

function item(path: string, icon: LucideIcon, label = PAGE_COPY[path].title): NavItem {
  return { path, icon, label };
}

export const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Primary',
    items: [
      item('/overview', LayoutDashboard, 'Migration'),
      item('/tables', Table2, 'Tables'),
      item('/blocked', TriangleAlert, 'Needs attention'),
      item('/runs', History, 'Activity'),
    ],
  },
  {
    label: 'Advanced',
    items: [
      item('/waves', Waves),
      item('/convert', Wrench),
      // This bundle binds all four bulk stages. /api/config exposes no role or job flags.
      // Navigation opens the review page; only the checked server routes can authorize a run.
      item('/bulk', PanelsTopLeft),
      item('/freeze', CirclePause),
      item('/coverage', Radar),
      item('/dashboard', Gauge),
      item('/runbook', ClipboardList),
      item('/workstreams', Layers),
    ],
  },
  {
    label: 'Support',
    items: [item('/how-it-works', BookOpen), item('/settings', Settings)],
  },
];

/** Match the router's case-insensitive paths without rewriting the URL or its parameters. */
export function pagePath(pathname: string): string {
  return pathname.replace(/\/+$/, '').toLowerCase() || '/';
}

export function titleForPath(pathname: string): string {
  const path = pagePath(pathname);
  if (path.startsWith('/workstreams/')) return PAGE_COPY['/workstreams/:workstream'].title;
  if (path.startsWith('/how-it-works/')) return PAGE_COPY['/how-it-works'].title;
  const primary = NAV_GROUPS[0].items;
  return primary.find((link) => link.path === path)?.label ?? PAGE_COPY[path]?.title ?? primary[0].label;
}
