import { createBrowserRouter, Navigate, RouterProvider, useLocation } from 'react-router';
import { AppShell } from './components/AppShell';
import { OverviewPage } from './pages/overview/OverviewPage';
import { TablesPage } from './pages/tables/TablesPage';
import { WorkstreamsPage } from './pages/workstreams/WorkstreamsPage';
import { WorkstreamDetailPage } from './pages/workstreams/WorkstreamDetailPage';
import { BlockedPage } from './pages/blocked/BlockedPage';
import { WavesPage } from './pages/waves/WavesPage';
import { ConvertPage } from './pages/convert/ConvertPage';
import { BulkConvertPage } from './pages/bulk/BulkConvertPage';
import { RunsPage } from './pages/runs/RunsPage';
import { FreezePage } from './pages/freeze/FreezePage';
import { CoveragePage } from './pages/coverage/CoveragePage';
import { DashboardPage } from './pages/dashboard/DashboardPage';
import { RunbookPage } from './pages/runbook/RunbookPage';
import { HowItWorksPage } from './pages/how/HowItWorksPage';
import { HappyPathPage } from './pages/how/HappyPathPage';
import { WorkstreamsConceptPage } from './pages/how/WorkstreamsConceptPage';
import { WavesConceptPage } from './pages/how/WavesConceptPage';
import { DirectPathPage } from './pages/how/DirectPathPage';
import { SettingsPage } from './pages/settings/SettingsPage';

function MigrationRedirect() {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: '/overview', search, hash }} replace />;
}

// Keep the existing paths (including expert, support and detail links) under one persistent shell.
const router = createBrowserRouter([
  {
    element: <AppShell />,
    children: [
      { index: true, element: <MigrationRedirect /> },
      { path: 'overview', element: <OverviewPage /> },
      { path: 'tables', element: <TablesPage /> },
      { path: 'workstreams', element: <WorkstreamsPage /> },
      { path: 'workstreams/:workstream', element: <WorkstreamDetailPage /> },
      { path: 'blocked', element: <BlockedPage /> },
      { path: 'waves', element: <WavesPage /> },
      { path: 'convert', element: <ConvertPage /> },
      { path: 'bulk', element: <BulkConvertPage /> },
      { path: 'runs', element: <RunsPage /> },
      { path: 'freeze', element: <FreezePage /> },
      { path: 'coverage', element: <CoveragePage /> },
      { path: 'dashboard', element: <DashboardPage /> },
      { path: 'runbook', element: <RunbookPage /> },
      { path: 'how-it-works', element: <HowItWorksPage /> },
      { path: 'how-it-works/happy-path', element: <HappyPathPage /> },
      { path: 'how-it-works/workstreams', element: <WorkstreamsConceptPage /> },
      { path: 'how-it-works/waves', element: <WavesConceptPage /> },
      { path: 'how-it-works/direct', element: <DirectPathPage /> },
      { path: 'settings', element: <SettingsPage /> },
      { path: '*', element: <MigrationRedirect /> },
    ],
  },
]);

export default function App() {
  return <RouterProvider router={router} />;
}
