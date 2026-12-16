import type { ComponentProps, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';

// Render the actual shell, links and disclosure. Stub platform-backed controls and AppKit's
// visual primitives (its chart dependencies cannot load in the Node test environment).
const config = vi.hoisted(() => ({ catalog: 'catalog', schema: 'control', user: null as string | null }));
const sidebar = vi.hoisted(() => ({ open: true, isMobile: false, openMobile: false, setOpenMobile: vi.fn() }));
vi.mock('../context/CatalogProvider', () => ({ useCatalog: () => config }));
vi.mock('@databricks/appkit-ui/react', () => ({
  SidebarProvider: 'div', Sidebar: 'aside', SidebarInset: 'main', SidebarRail: () => null,
  SidebarHeader: 'div', SidebarContent: 'div', SidebarFooter: 'div', SidebarGroup: 'div',
  SidebarMenu: 'ul', SidebarMenuItem: 'li',
  SidebarMenuButton: ({ asChild, children, isActive, tooltip, ...props }: ComponentProps<'button'> & {
    asChild?: boolean; isActive?: boolean; tooltip?: string;
  }) => asChild ? children : <button {...props} data-active={isActive} aria-label={tooltip}>{children}</button>,
  SidebarTrigger: 'button', Button: 'button',
  useSidebar: () => sidebar,
}));
vi.mock('./WorkloadNotice', () => ({ WorkloadNotice: ({ children }: { children: ReactNode }) => <>Notice{children}</> }));
vi.mock('./RunPill', () => ({ RunPill: () => <a href="/jobs/runs/123">Inspect run</a> }));
vi.mock('./RunFailureBanner', () => ({ RunFailureBanner: () => 'Failure' }));
vi.mock('./RunSuccessBanner', () => ({ RunSuccessBanner: () => 'Finished' }));
vi.mock('./PermissionsBanner', () => ({ PermissionsBanner: () => 'Permissions' }));
vi.mock('./ReReadButton', () => ({ ReReadButton: () => 'Refresh' }));
vi.mock('./GenieDock', () => ({ GenieDock: () => 'Ask Genie' }));
vi.mock('driver.js', () => ({ driver: () => { throw new Error('Tours are opt-in'); } }));

function Location() {
  const { pathname, search, hash } = useLocation();
  return <p>{pathname}{search}{hash}</p>;
}

function render(url: string, user: string | null = null, mode: 'desktop' | 'mobile' | 'collapsed' = 'desktop') {
  config.user = user;
  sidebar.isMobile = mode === 'mobile';
  sidebar.openMobile = mode === 'mobile';
  sidebar.open = mode !== 'collapsed';
  return renderToStaticMarkup(<MemoryRouter initialEntries={[url]}>
    <Routes><Route element={<AppShell />}><Route path="*" element={<Location />} /></Route></Routes>
  </MemoryRouter>);
}

it('keeps the first decision unobstructed and the notice, Jobs link and support controls available', () => {
  const html = render('/overview?focus=c.s');
  expect(html.match(/<main\b/g)).toHaveLength(1);
  expect(html).toContain('href="#page-content"');
  expect(html).toMatch(/<[^>]*id="page-content"[^>]*tabindex="-1"/i);
  expect(html).toMatch(/<nav [^>]*aria-label=/);
  expect(html).toMatch(/<button [^>]*aria-expanded="false"[^>]*>.*Advanced/);
  expect(html).not.toContain('href="/bulk"');
  for (const path of ['/overview?focus=c.s', '/tables', '/blocked', '/runs', '/settings', '/how-it-works']) {
    expect(html).toContain(`href="${path}"`);
  }
  expect(html).toContain('data-tour="tour-button"');
  expect(html).toContain('href="/jobs/runs/123"');
  expect(html).toMatch(/Refresh.*Notice.*Failure.*Finished.*Permissions.*\/overview\?focus=c\.s/);
  expect(html).not.toMatch(/Admin only|Migration operator/i);
});

it.each(['desktop', 'mobile'] as const)('keeps Genie off the scrolling warnings on %s', (mode) => {
  const html = render('/overview', null, mode);
  expect(html.match(/Ask Genie/g)).toHaveLength(1);
  expect(html).toMatch(/<header\b[^>]*>.*Ask Genie.*<\/header>.*id="page-content".*Notice/);
});

it('keeps a named disclosure and named icon links on the collapsed rail', () => {
  const html = render('/waves', null, 'collapsed');
  expect(html).toContain('aria-label="Expand navigation"');
  expect(html).toMatch(/aria-label="Advanced"[^>]*>/);
  expect(html).toContain('aria-label="Take a tour"');
  for (const label of ['Migration', 'Tables', 'Needs attention', 'Activity', 'Waves']) {
    expect(html).toContain(`aria-label="${label}"`);
  }
});

it('provides a mobile dismissal control and keeps the expanded support path accessible', () => {
  const html = render('/settings#permissions', null, 'mobile');
  expect(html).toContain('aria-label="Close navigation"');
  expect(html).toContain('aria-controls="app-navigation"');
  expect(html).toContain('href="/settings#permissions"');
  expect(html).not.toContain('data-tour="tour-button"');
});

it('keeps the Activity region after the skip and run controls and wraps long identities', () => {
  const identity = `${'department'.repeat(15)}@example.invalid`;
  const html = render('/RUNS/', identity, 'mobile');
  expect(html).toMatch(/Skip to content.*Inspect run.*id="page-content"[^>]*data-page="\/runs"/);
  expect(html).toMatch(/id="page-content"[^>]*overflow-wrap:anywhere/);
  expect(html).toContain(`>${identity}</span>`);
  expect(html).not.toMatch(/<span[^>]*truncate[^>]*>department|tabindex="[1-9]/i);
});

it('shows the issue highlight before page content without rewriting other navigation links', () => {
  const html = render('/freeze?scope=c.s&table=c.s.t');
  expect(html).toMatch(/<mark[^>]*>c\.s\.t<\/mark>.*<p>\/freeze\?scope=c.s&amp;table=c.s.t<\/p>/s);
  expect(html).toContain('href="/runs"');
});

it('does not treat a display identity or URL role as access configuration', () => {
  const items = (html: string) => html.match(/<nav\b.*?<\/nav>/)?.[0];
  const anonymous = render('/waves?role=admin');
  const named = render('/waves?role=admin', 'Example User');
  expect(items(anonymous)).toBe(items(named));
  expect(anonymous).toContain('Identity unavailable');
  expect(anonymous).not.toContain('Admin only');
});

it.each([
  ['/workstreams/streaming?wave=w%2B1', '/workstreams', true],
  ['/convert?bucket=pilot', '/convert?bucket=pilot', true],
  ['/bulk', '/bulk', true],
  ['/freeze?scope=c.s', '/freeze?scope=c.s', true],
  ['/runbook?scope=c.s', '/runbook?scope=c.s', true],
  ['/how-it-works/direct', '/how-it-works', false],
  ['/settings#permissions', '/settings#permissions', false],
  ['/tables', '/tables', false],
  ['/runs?role=admin', '/runs?role=admin', false],
] as const)('marks exactly one link and reveals its group for %s', (url, href, expanded) => {
  const html = render(url, 'Example User');
  const active = html.match(/<a [^>]*aria-current="page"[^>]*>/g);
  expect(active).toHaveLength(1);
  expect(active?.[0]).toContain(`href="${href}"`);
  expect(html).toContain(`aria-expanded="${expanded}" aria-controls="advanced-links"`);
  expect(html).toContain(`>${url}</p>`);
  expect(html).toContain('Example User');
  if (expanded) expect(html).toMatch(/href="\/convert[^"]*".*href="\/bulk".*href="\/freeze/);
});
