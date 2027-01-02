import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import { writeSelectedProvider } from '@/shared/selectedProvider';
import { useProjectEffectsState } from '@/modules/project-workspace/context/ProjectsStateContext';
import type { LLMProvider, ProjectWorkspaceShellProps } from '@/shared/types';
import { isLiveHarnessProvider } from '@/utils/liveAgents';
import { isFlowsPath } from '@/components/flows/view/FlowsPage';

/** Headless controller rendered by ProjectWorkspaceShell to register palette operations and handle service-worker navigation messages. */
export default function ProjectEffects({
  navigate,
}: Pick<ProjectWorkspaceShellProps, 'navigate'>) {
  const {
    openSettings,
    refreshProjectsSilently,
    setActiveTab,
    setSidebarOpen,
  } = useProjectEffectsState();

  usePaletteOpsRegister({
    openSettings,
    refreshProjects: refreshProjectsSilently,
  });

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return undefined;
    }

    const handleServiceWorkerMessage = (event: MessageEvent) => {
      const message = event.data;
      if (!message || message.type !== 'notification:navigate') {
        return;
      }

      // MYMU: a live-only harness (kimi/vibe) is never the provider for new
      // local chats. Antigravity is also a CLI provider this host runs itself.
      const isLiveOnlyHarness = isLiveHarnessProvider(message.provider) && message.provider !== 'antigravity';
      if (typeof message.provider === 'string' && message.provider.trim() && !isLiveOnlyHarness) {
        writeSelectedProvider(message.provider as LLMProvider);
      }

      setActiveTab('chat');
      setSidebarOpen(false);
      void refreshProjectsSilently();

      if (typeof message.sessionId === 'string' && message.sessionId) {
        navigate(`/session/${message.sessionId}`);
        return;
      }

      navigate('/');
    };

    navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);

    return () => {
      navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage);
    };
  }, [navigate, refreshProjectsSilently, setActiveTab, setSidebarOpen]);

  // MYMU Flows: opening a Flows page from the sidebar closes the mobile drawer,
  // as opening a chat does.
  const { pathname } = useLocation();
  useEffect(() => {
    if (isFlowsPath(pathname)) {
      setSidebarOpen(false);
    }
  }, [pathname, setSidebarOpen]);

  return null;
}
