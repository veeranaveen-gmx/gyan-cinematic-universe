import { lazy, Suspense, useEffect, useState } from 'react';
import { OverlayProvider } from './components/Overlays';
import { Sidebar } from './components/Sidebar';
import { EmptyState, LoadingState } from './components/States';
import { Topbar } from './components/Topbar';
import { navigate, parseRoute, paths, usePath, type Route } from './router';
import { AppProvider, useApp } from './state/AppContext';
import { Dashboard } from './screens/Dashboard';
import { NewProjectScreen } from './screens/input/NewProjectScreen';
import { ProjectRedirect, StepUnavailable } from './screens/ProjectRoutes';

// The heavier screens load on demand; the dashboard and the input form are in the first bundle.
const StoryScreen = lazy(() => import('./screens/story/StoryScreen').then((m) => ({ default: m.StoryScreen })));
const IntentScreen = lazy(() => import('./screens/intent/IntentScreen').then((m) => ({ default: m.IntentScreen })));
const PlanScreen = lazy(() => import('./screens/plan/PlanScreen').then((m) => ({ default: m.PlanScreen })));
const ExportScreen = lazy(() => import('./screens/export/ExportScreen').then((m) => ({ default: m.ExportScreen })));
const ProjectInputScreen = lazy(() =>
  import('./screens/input/ProjectInputScreen').then((m) => ({ default: m.ProjectInputScreen })),
);
const SettingsScreen = lazy(() =>
  import('./screens/settings/SettingsScreen').then((m) => ({ default: m.SettingsScreen })),
);

export function App() {
  return (
    <AppProvider>
      <OverlayProvider>
        <Shell />
      </OverlayProvider>
    </AppProvider>
  );
}

function crumbTitle(route: Route): string {
  return route.name === 'settings' ? 'Settings' : 'Projects';
}

function Shell() {
  const route = parseRoute(usePath());
  const [menuOpen, setMenuOpen] = useState(false);
  const { setOpenProject } = useApp();

  // Leaving a project clears the header's project state; project screens set it again on mount.
  const inProject = route.name === 'project' || route.name === 'new';
  useEffect(() => {
    if (!inProject) setOpenProject(null);
  }, [inProject, setOpenProject]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenuOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  return (
    <div className="app">
      <Sidebar route={route} open={menuOpen} onClose={() => setMenuOpen(false)} />
      {menuOpen && <div className="scrim open sidebar-scrim" onClick={() => setMenuOpen(false)} aria-hidden="true" />}
      <div className="main">
        <Topbar crumbTitle={crumbTitle(route)} onMenu={() => setMenuOpen((o) => !o)} />
        <main className="content" id="main">
          <Suspense fallback={<LoadingState label="Loading…" />}>
            <Screen route={route} />
          </Suspense>
        </main>
      </div>
    </div>
  );
}

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case 'dashboard':
      return <Dashboard />;
    case 'new':
      return <NewProjectScreen />;
    case 'settings':
      return <SettingsScreen tab={route.tab} />;
    case 'project':
      if (route.step === null) return <ProjectRedirect projectId={route.projectId} />;
      if (route.step === 'input') return <ProjectInputScreen key={route.projectId} projectId={route.projectId} />;
      if (route.step === 'story') return <StoryScreen key={route.projectId} projectId={route.projectId} />;
      if (route.step === 'intent') return <IntentScreen key={route.projectId} projectId={route.projectId} />;
      if (route.step === 'plan') return <PlanScreen key={route.projectId} projectId={route.projectId} />;
      if (route.step === 'export') return <ExportScreen key={route.projectId} projectId={route.projectId} />;
      return <StepUnavailable projectId={route.projectId} step={route.step} />;
    case 'not-found':
      return (
        <EmptyState
          icon="alert"
          title="Page not found"
          actions={
            <button type="button" className="btn btn-primary" onClick={() => navigate(paths.dashboard())}>
              Go to your projects
            </button>
          }
        >
          This address doesn’t match any page.
        </EmptyState>
      );
  }
}
