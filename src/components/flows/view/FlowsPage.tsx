import { useLocation, useNavigate } from 'react-router-dom';

import MobileMenuButton from '../../main-content/view/subcomponents/MobileMenuButton';

import FlowScreen from './FlowScreen';
import NewFlowScreen from './NewFlowScreen';
import ProjectScreen from './ProjectScreen';
import ProjectsScreen from './ProjectsScreen';

export type FlowsRoute =
  | { screen: 'projects' }
  | { screen: 'project'; projectId: string }
  | { screen: 'new'; projectId: string }
  | { screen: 'flow'; flowId: string };

/** True for every path the Flows page owns. */
export const isFlowsPath = (pathname: string): boolean => pathname === '/flows' || pathname.startsWith('/flows/');

/** /flows, /flows/p/:projectId, /flows/p/:projectId/new, /flows/f/:flowId */
export function parseFlowsPath(pathname: string): FlowsRoute {
  const parts = pathname.split('/').filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  if (parts[1] === 'p' && parts[2]) {
    return parts[3] === 'new' ? { screen: 'new', projectId: parts[2] } : { screen: 'project', projectId: parts[2] };
  }
  if (parts[1] === 'f' && parts[2]) return { screen: 'flow', flowId: parts[2] };
  return { screen: 'projects' };
}

const enc = encodeURIComponent;

export default function FlowsPage({ isMobile, onMenuClick }: { isMobile: boolean; onMenuClick: () => void }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const route = parseFlowsPath(pathname);
  const toProject = (projectId: string) => navigate(`/flows/p/${enc(projectId)}`);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-12 flex-shrink-0 items-center gap-2 border-b border-border/60 px-3">
        {isMobile ? <MobileMenuButton onMenuClick={onMenuClick} /> : null}
        <button
          type="button"
          onClick={() => navigate('/flows')}
          className="text-sm font-medium text-foreground hover:underline"
        >
          Projects and flows
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl px-4 py-5">
          {route.screen === 'projects' ? <ProjectsScreen onOpen={toProject} /> : null}
          {route.screen === 'project' ? (
            <ProjectScreen
              key={route.projectId}
              projectId={route.projectId}
              onBack={() => navigate('/flows')}
              onNewFlow={() => navigate(`/flows/p/${enc(route.projectId)}/new`)}
              onOpenFlow={(flowId) => navigate(`/flows/f/${enc(flowId)}`)}
              onOpenSession={(sessionId) => navigate(`/session/${enc(sessionId)}`)}
            />
          ) : null}
          {route.screen === 'new' ? (
            <NewFlowScreen
              key={route.projectId}
              projectId={route.projectId}
              onBack={() => toProject(route.projectId)}
              onStarted={(flowId) => navigate(`/flows/f/${enc(flowId)}`, { replace: true })}
            />
          ) : null}
          {route.screen === 'flow' ? (
            <FlowScreen
              key={route.flowId}
              flowId={route.flowId}
              onBack={(projectId) => (projectId ? toProject(projectId) : navigate('/flows'))}
              onOpenSession={(sessionId) => navigate(`/session/${enc(sessionId)}`)}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
