import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useState,
  useRef,
  type ReactNode,
} from "react";
import { useGitHubStore, usePRChecks } from "./github";
import { useNavigate } from "react-router-dom";

import {
  loadTabState,
  saveTabState,
  withClosedTab,
  withOpenedTab,
  withTabStatus,
  withTabTitle,
  type Tab,
  type TabStatus,
  type TabState,
} from "../lib/tab-state";
export type { Tab, TabStatus } from "../lib/tab-state";

// ============================================================================
// Types
// ============================================================================

interface TabContextValue {
  tabs: Tab[];
  activeTabId: string;
  activeTab: Tab | undefined;
  openTab: (tab: Omit<Tab, "id"> & { id?: string }) => string;
  closeTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;
  updateTabTitle: (tabId: string, title: string) => void;
  updateTabStatus: (tabId: string, status: TabStatus) => void;
  getExistingPRTab: (
    owner: string,
    repo: string,
    number: number
  ) => Tab | undefined;
}

// ============================================================================
// Context
// ============================================================================

const TabContext = createContext<TabContextValue | null>(null);

export function useTabContext() {
  const ctx = useContext(TabContext);
  if (!ctx) {
    throw new Error("useTabContext must be used within TabProvider");
  }
  return ctx;
}

// ============================================================================
// Provider
// ============================================================================

interface TabProviderProps {
  children: ReactNode;
}

export function TabProvider({ children }: TabProviderProps) {
  const [state, setState] = useState<TabState>(loadTabState);

  // Tab removal includes automatic eviction at the open-tab limit. Switching
  // the active tab unmounts its review too, but should keep its caches warm.
  const github = useGitHubStore();
  const previousTabs = useRef(state.tabs);
  useEffect(() => {
    for (const { owner, repo, number } of previousTabs.current) {
      if (!owner || !repo || !number) continue;
      if (
        !state.tabs.some(
          (t) => t.owner === owner && t.repo === repo && t.number === number
        )
      ) {
        github.releaseReview(owner, repo, number);
      }
    }
    previousTabs.current = state.tabs;
  }, [github, state.tabs]);

  // Save to localStorage whenever state changes
  useEffect(() => {
    saveTabState(state);
  }, [state]);

  const openTab = useCallback(
    (tabInput: Omit<Tab, "id"> & { id?: string }): string => {
      const id = tabInput.id || `tab-${Date.now()}`;
      const tab: Tab = { ...tabInput, id };

      setState((prev) => withOpenedTab(prev, tab));

      return id;
    },
    []
  );

  const closeTab = useCallback((tabId: string) => {
    setState((prev) => withClosedTab(prev, tabId));
  }, []);

  const setActiveTab = useCallback((tabId: string) => {
    setState((prev) => {
      if (prev.tabs.some((t) => t.id === tabId)) {
        return { ...prev, activeTabId: tabId };
      }
      return prev;
    });
  }, []);

  const updateTabTitle = useCallback((tabId: string, title: string) => {
    setState((prev) => withTabTitle(prev, tabId, title));
  }, []);

  const updateTabStatus = useCallback((tabId: string, status: TabStatus) => {
    setState((prev) => withTabStatus(prev, tabId, status));
  }, []);

  const getExistingPRTab = useCallback(
    (owner: string, repo: string, number: number): Tab | undefined => {
      return state.tabs.find(
        (t) =>
          t.type === "pr-review" &&
          t.owner === owner &&
          t.repo === repo &&
          t.number === number
      );
    },
    [state.tabs]
  );

  const activeTab = state.tabs.find((t) => t.id === state.activeTabId);

  const value: TabContextValue = {
    tabs: state.tabs,
    activeTabId: state.activeTabId,
    activeTab,
    openTab,
    closeTab,
    setActiveTab,
    updateTabTitle,
    updateTabStatus,
    getExistingPRTab,
  };

  return (
    <TabContext.Provider value={value}>
      {state.tabs.map((tab) =>
        tab.type === "pr-review" &&
        tab.owner &&
        tab.repo &&
        tab.number &&
        tab.status?.state !== "merged" ? (
          <PRTabStatusWatcher
            key={tab.id}
            tabId={tab.id}
            owner={tab.owner}
            repo={tab.repo}
            number={tab.number}
            onStatus={updateTabStatus}
          />
        ) : null
      )}
      {children}
    </TabContext.Provider>
  );
}

// Keeps background tabs' status dots current: the store polls checks for every
// watched PR, not just the mounted review. Merged is final, so it stops there.
function PRTabStatusWatcher({
  tabId,
  owner,
  repo,
  number,
  onStatus,
}: {
  tabId: string;
  owner: string;
  repo: string;
  number: number;
  onStatus: (tabId: string, status: TabStatus) => void;
}) {
  const { status } = usePRChecks(owner, repo, number);
  useEffect(() => {
    if (!status) return;
    onStatus(tabId, {
      checks: status.checks,
      state: status.state,
      mergeable: status.mergeable,
    });
  }, [tabId, status, onStatus]);
  return null;
}

// ============================================================================
// Hooks
// ============================================================================

export function useOpenPRReviewTab() {
  const { openTab, getExistingPRTab, setActiveTab, updateTabTitle } =
    useTabContext();
  const navigate = useNavigate();

  return useCallback(
    (owner: string, repo: string, number: number, title?: string) => {
      // Check if tab already exists
      const existing = getExistingPRTab(owner, repo, number);
      if (existing) {
        if (title) updateTabTitle(existing.id, title);
        setActiveTab(existing.id);
        // Navigate to the PR URL
        navigate(`/${owner}/${repo}/pull/${number}`);
        return existing.id;
      }

      // Create new tab
      const id = `pr-${owner}-${repo}-${number}`;
      const tabId = openTab({
        id,
        type: "pr-review",
        label: `#${number}`,
        title,
        owner,
        repo,
        number,
      });

      // Navigate to the PR URL
      navigate(`/${owner}/${repo}/pull/${number}`);

      return tabId;
    },
    [openTab, getExistingPRTab, setActiveTab, updateTabTitle, navigate]
  );
}
