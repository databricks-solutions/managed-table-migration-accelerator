import { useLayoutEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router';
import { Boxes, ChevronRight, UserRound } from 'lucide-react';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from '@databricks/appkit-ui/react';
import { NAV_GROUPS, pagePath, titleForPath, type NavGroup } from './nav';
import { useCatalog } from '../context/CatalogProvider';
import { RunPill } from './RunPill';
import { RunFailureBanner } from './RunFailureBanner';
import { PageIntro } from './PageIntro';
import { IssueReturn } from './IssueReturn';
import { WorkloadNotice } from './WorkloadNotice';
import { RunSuccessBanner } from './RunSuccessBanner';
import { PermissionsBanner } from './PermissionsBanner';
import { ReReadButton } from './ReReadButton';
import { GenieDock } from './GenieDock';
import { TourProvider } from '../tours/TourProvider';
import { TakeATourButton } from '../tours/TourTriggers';

export function AppShell() {
  return (
    <TourProvider>
      <SidebarProvider>
        <Shell />
      </SidebarProvider>
    </TourProvider>
  );
}

function Shell() {
  const { pathname } = useLocation();
  const { open, isMobile, openMobile, setOpenMobile } = useSidebar();
  const navigationOpen = isMobile ? openMobile : open;
  const path = pagePath(pathname);
  const title = titleForPath(path);
  // Migration and the learning modules supply their own purpose/hero heading.
  const Title = path === '/overview' || path.startsWith('/how-it-works') ? 'span' : 'h1';
  const content = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpenMobile = useRef(false);
  const previousPath = useRef(pathname);

  useLayoutEffect(() => {
    document.title = `${title} · Managed Table Migration`;
  }, [title]);

  function focusPage() {
    if (content.current) {
      content.current.scrollTop = 0;
      content.current.focus({ preventScroll: true });
    }
  }

  // Only a page change (including Back) moves focus. Preserve in-page filters and let
  // page effects position their own anchors, such as #permissions and a streaming wave.
  useLayoutEffect(() => {
    const dismissed = wasOpenMobile.current && !openMobile;
    wasOpenMobile.current = openMobile;
    const changed = previousPath.current !== pathname;
    if (!changed && !dismissed) return;
    if (openMobile) {
      setOpenMobile(false);
      return;
    }
    previousPath.current = pathname;
    // The mobile sheet still traps focus during layout. Wait for its portal to
    // unmount before returning to the toggle or focusing the destination.
    if (dismissed) {
      const frame = requestAnimationFrame(() => {
        if (changed) focusPage();
        else trigger.current?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
    focusPage();
    return undefined;
  }, [pathname, openMobile, setOpenMobile]);

  return (
    <>
      <a
        href="#page-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-card focus:px-4 focus:py-2 focus:ring-2"
        onClick={(event) => {
          event.preventDefault();
          focusPage();
        }}
      >
        Skip to content
      </a>
      <Sidebar collapsible="icon">
        <SidebarContent className="gap-0 overflow-x-hidden group-data-[collapsible=icon]:overflow-y-auto!">
          <SidebarHeader className="shrink-0 gap-3 p-3 group-data-[collapsible=icon]:px-2">
            <div className="flex items-center gap-2.5">
              <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-[var(--brand)] text-[var(--fg-on-dark)]">
                <Boxes className="size-4" aria-hidden />
              </div>
              <div className="flex min-w-0 flex-col leading-tight group-data-[collapsible=icon]:hidden">
                <span className="text-[13px] font-medium [overflow-wrap:anywhere]">Managed Table Migration</span>
                <span className="mt-1 text-[10px] tracking-[0.1em] text-[var(--fg-on-dark-2)]">CONTROL PLANE</span>
              </div>
              {isMobile && <SidebarTrigger className="ml-auto size-9 shrink-0" aria-label="Close navigation" />}
            </div>
            <ConfigPill />
          </SidebarHeader>
          <nav id="app-navigation" aria-label="Migration navigation" data-tour="nav" className="shrink-0">
            {NAV_GROUPS.map((group) => (
              <NavigationGroup key={group.label === 'Advanced' ? path : group.label} group={group} />
            ))}
          </nav>
          <SidebarFooter className="mt-auto shrink-0 border-t border-[var(--border-on-dark)]">
            <IdentityChip />
          </SidebarFooter>
        </SidebarContent>
        <SidebarRail />
      </Sidebar>

      {/* SidebarInset is already a main landmark. Keep support controls outside the scroll area. */}
      <SidebarInset className="h-svh min-w-0 overflow-hidden">
        <header className="flex min-h-14 max-h-[40svh] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 overflow-y-auto border-b border-border bg-card px-3 py-2 [overflow-wrap:anywhere] md:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <SidebarTrigger
              ref={trigger}
              className="-ml-1 size-9 shrink-0"
              aria-label={navigationOpen ? 'Collapse navigation' : 'Expand navigation'}
              aria-expanded={navigationOpen}
              aria-controls={!isMobile || openMobile ? 'app-navigation' : undefined}
              data-tour="nav-toggle"
            />
            <Title id="page-title" className="text-base font-semibold tracking-tight text-foreground">{title}</Title>
          </div>
          <div
            data-tour="run-controls"
            className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5 [&_[data-slot=badge]]:max-w-full [&_[data-slot=badge]]:flex-wrap [&_[data-slot=badge]]:whitespace-normal [&_[data-slot=badge]]:[overflow-wrap:anywhere]"
          >
            <TakeATourButton />
            <GenieDock />
            <RunPill />
            <ReReadButton />
          </div>
        </header>
        <div
          ref={content}
          id="page-content"
          data-page={path}
          tabIndex={-1}
          role="region"
          aria-labelledby="page-title"
          className="min-h-0 min-w-0 flex-1 scroll-pb-20 overflow-y-auto px-4 pt-4 pb-20 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring md:px-6 md:pt-6"
        >
          <PageIntro />
          <WorkloadNotice>
            <RunFailureBanner />
            <RunSuccessBanner />
            <PermissionsBanner />
            <IssueReturn />
            <Outlet />
          </WorkloadNotice>
        </div>
      </SidebarInset>
    </>
  );
}

function NavigationGroup({ group }: { group: NavGroup }) {
  const location = useLocation();
  const path = pagePath(location.pathname);
  const { isMobile, setOpenMobile } = useSidebar();
  const current = group.items.find(({ path: root }) => path === root || path.startsWith(`${root}/`));
  const advanced = group.label === 'Advanced';
  const [expanded, setExpanded] = useState(Boolean(current));
  const activeLink = useRef<HTMLAnchorElement>(null);

  useLayoutEffect(() => {
    // scrollIntoView changes Chromium's starting point for Tab, even when
    // nothing has to scroll. Don't skip the bypass link on initial load.
    const link = activeLink.current;
    const rail = link?.closest('[data-slot="sidebar-content"]');
    if (!link || !rail) return;
    const item = link.getBoundingClientRect();
    const bounds = rail.getBoundingClientRect();
    if (item.bottom > bounds.bottom) rail.scrollTop += item.bottom - bounds.bottom;
    else if (item.top < bounds.top) rail.scrollTop -= bounds.top - item.top;
  }, [path, expanded]);

  return (
    <SidebarGroup className={group.label === 'Primary' ? 'pb-3' : 'border-t border-[var(--border-on-dark)] py-3'}>
      {advanced && (
        <SidebarMenuButton
          type="button"
          aria-expanded={expanded}
          aria-controls="advanced-links"
          aria-label={current && !expanded ? `${group.label}: ${current.label}` : group.label}
          aria-current={current && !expanded ? 'location' : undefined}
          isActive={!!current && !expanded}
          tooltip={group.label}
          onClick={() => setExpanded((open) => !open)}
          className="h-10 font-medium focus-visible:ring-inset md:h-9"
        >
          <ChevronRight className={expanded ? 'rotate-90' : ''} aria-hidden />
          <span className="group-data-[collapsible=icon]:sr-only">{group.label}</span>
        </SidebarMenuButton>
      )}
      <div id={advanced ? 'advanced-links' : undefined} hidden={advanced && !expanded}>
        {(!advanced || expanded) && (
          <SidebarMenu aria-label={group.label} className={advanced ? 'mt-1 pl-3 group-data-[collapsible=icon]:pl-0' : ''}>
            {group.items.map(({ path: to, label, icon: Icon }) => {
              const active = current?.path === to;
              return (
                <SidebarMenuItem key={to}>
                  <SidebarMenuButton
                    asChild
                    isActive={active}
                    tooltip={label}
                    className="relative h-10 text-[var(--fg-on-dark-2)] focus-visible:ring-inset data-[active=true]:after:absolute data-[active=true]:after:inset-y-2 data-[active=true]:after:left-0 data-[active=true]:after:w-0.5 data-[active=true]:after:bg-[var(--fg-on-dark)] md:h-9"
                  >
                    <Link
                      ref={active ? activeLink : undefined}
                      to={path === to ? location : to}
                      aria-current={active ? 'page' : undefined}
                      aria-label={label}
                      onClick={() => { if (isMobile) setOpenMobile(false); }}
                    >
                      <Icon aria-hidden />
                      <span className="group-data-[collapsible=icon]:sr-only">{label}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              );
            })}
          </SidebarMenu>
        )}
      </div>
    </SidebarGroup>
  );
}

/** The server supplies a display identity, not a role or grant verdict. */
function IdentityChip() {
  const { user } = useCatalog();
  return (
    <div className="flex items-center gap-2.5 px-1 py-1.5 text-[var(--fg-on-dark-2)]" title={user ?? undefined}>
      <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[var(--surface-deep-2)]">
        <UserRound className="size-4" aria-hidden />
      </div>
      <span className="min-w-0 text-xs font-medium [overflow-wrap:anywhere] group-data-[collapsible=icon]:sr-only">
        {user || 'Identity unavailable'}
      </span>
    </div>
  );
}

/** The "catalog.schema · from config" pill from the design — reinforces that the target
 *  is server-authoritative (single source of truth), never chosen in the UI. */
function ConfigPill() {
  const { catalog, schema } = useCatalog();
  return (
    <div className="flex items-start gap-2 rounded-md bg-[var(--surface-deep-2)] px-2.5 py-2 group-data-[collapsible=icon]:hidden">
      <span className="mt-1 size-1.5 shrink-0 rounded-full bg-[var(--success)]" aria-hidden />
      {/* Show the full catalog.schema — it is the server-authoritative target, so wrap it rather
          than truncate (break-all keeps the long mono identifier inside the narrow rail). */}
      <span
        className="min-w-0 flex-1 break-all font-mono text-[11px] leading-snug text-[var(--fg-on-dark-2)]"
        title={`${catalog}.${schema}`}
      >
        {catalog}.{schema}
      </span>
      <span className="mt-0.5 shrink-0 text-[10px] text-[var(--fg-on-dark-2)]">from config</span>
    </div>
  );
}
