import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { fetchFacets, fetchRepos, fetchStatus, isTransient } from "./api";
import Filters from "./Filters";
import BrowseView from "./BrowseView";
import {
  IconBookOpen,
  IconLogo,
  IconMoon,
  IconSearch,
  IconSun,
} from "./icons";
import { useDelayedFlag } from "./loading";
import DiscoverView from "./DiscoverView";
import RepoList from "./RepoList";
import GuideModal from "./GuideModal";
import LegalModal from "./LegalModal";
import TrendingView from "./TrendingView";
import TopicsView from "./TopicsView";
import ListsView from "./ListsView";
import LanguagesView from "./LanguagesView";
import { DEFAULTS, serialize, useListState } from "./state";

const RepoDrawer = lazy(() => import("./RepoDrawer"));

const PAGE_SIZE = 100; // the API's maximum

export default function App() {
  const [state, update] = useListState();
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try {
      const saved = localStorage.getItem("ossdex.theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch { /* storage blocked: fall back to the system preference */ }
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  const [savedRepos, setSavedRepos] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("ossdex.savedRepos");
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });
  const [recentRepos, setRecentRepos] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("ossdex.recentRepos");
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, 15) : [];
    } catch {
      return [];
    }
  });
  const [showGuide, setShowGuide] = useState(false);
  const [showLegal, setShowLegal] = useState(false);
  const [pendingSearchFocus, setPendingSearchFocus] = useState(false);
  const clearPendingFocus = useCallback(() => setPendingSearchFocus(false), []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("ossdex.theme", theme); } catch { /* ignore */ }
  }, [theme]);

  const toggleSaved = useCallback((fullName: string) => {
    setSavedRepos((prev) => {
      const next = prev.includes(fullName) ? prev.filter((r) => r !== fullName) : [...prev, fullName];
      try { localStorage.setItem("ossdex.savedRepos", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  // `/`, ⌘K and the top-bar search button open Browse all and focus its search box; nothing is
  // searched until Enter, so typing never navigates away mid-word.
  const goSearch = useCallback(() => {
    if (state.view !== "list") update({ view: "list", focus: "" }, false);
    setPendingSearchFocus(true);
  }, [state.view, update]);

  // Global keyboard shortcut: '/' or Cmd/Ctrl+K focuses search, Esc closes inspector if open
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        goSearch();
        return;
      }
      if (e.key === "Escape" && state.repo) {
        update({ repo: "" }, false);
        return;
      }
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        const editable = (e.target as HTMLElement | null)?.isContentEditable;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || editable) return;
        e.preventDefault();
        goSearch();
      }
      if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        const editable = (e.target as HTMLElement | null)?.isContentEditable;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || editable) return;
        e.preventDefault();
        setShowGuide(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.repo, update, goSearch]);

  const inTrending = state.view === "trending";
  const inDiscover = state.view === "discover";
  const inExplore = state.view === "topics" || state.view === "lists" || state.view === "languages";
  const api = serialize(state, false);
  const listParams = new URLSearchParams(api);
  listParams.set("page", String(state.page));
  listParams.set("page_size", String(PAGE_SIZE));
  const facetParams = inDiscover || inExplore ? new URLSearchParams() : new URLSearchParams(api);
  if (!inDiscover && !inExplore) {
    facetParams.delete("q");
    facetParams.delete("within");
    facetParams.delete("readme");
    facetParams.delete("sort");
  }

  const listKey = listParams.toString();
  const facetKey = facetParams.toString();
  const [debouncedFacetKey, setDebouncedFacetKey] = useState(facetKey);
  useEffect(() => {
    if (facetKey === debouncedFacetKey) return;
    const t = setTimeout(() => setDebouncedFacetKey(facetKey), 250);
    return () => clearTimeout(t);
  }, [facetKey, debouncedFacetKey]);
  const effectiveFacetKey = inDiscover || inExplore ? "" : debouncedFacetKey;

  const status = useQuery({ queryKey: ["status"], queryFn: fetchStatus, staleTime: 30_000 });
  const repos = useQuery({
    queryKey: ["repos", listKey],
    queryFn: ({ signal }) => fetchRepos(listParams, signal),
    placeholderData: keepPreviousData,
    enabled: !inTrending && !inDiscover && !inExplore,
  });
  const facets = useQuery({
    queryKey: ["facets", effectiveFacetKey],
    queryFn: ({ signal }) => fetchFacets(new URLSearchParams(effectiveFacetKey), signal),
    placeholderData: keepPreviousData,
    enabled: !inTrending,
  });
  const openRepo = useCallback(
    (repo: string) => {
      if (repo) {
        setRecentRepos((prev) => {
          const next = [repo, ...prev.filter((r) => r.toLowerCase() !== repo.toLowerCase())].slice(0, 15);
          try { localStorage.setItem("ossdex.recentRepos", JSON.stringify(next)); } catch { /* ignore */ }
          return next;
        });
      }
      update({ repo }, false);
    },
    [update],
  );
  const clearRecentRepos = useCallback(() => {
    setRecentRepos([]);
    try { localStorage.removeItem("ossdex.recentRepos"); } catch { /* ignore */ }
  }, []);
  const searchBusy = useDelayedFlag(
    !inTrending && !inDiscover && !inExplore && repos.isFetching && (state.q.trim() !== "" || state.within.length > 0),
    250,
  );
  const st = status.data;
  const hasInspector = Boolean(state.repo);

  return (
    <div className={`app ${hasInspector ? "has-split-inspector" : ""}`}>
      {/* Sticky 2-Row Top Deck: Row 1 = Brand, Search, Status & Theme */}
      <header className="topbar">
        <div className="topbar-row-main">
          <button
            type="button"
            className="brand"
            style={{ background: "transparent", border: "none", padding: "0 4px 0 0", font: "inherit", color: "inherit", borderRadius: 8 }}
            title="Return to Discover home"
            onClick={() => {
              update({ ...DEFAULTS, view: "discover", theme: "", seed: state.seed });
            }}
          >
            <span className="brand-logo">
              <IconLogo size={27} />
            </span>
            <h1>ossdex</h1>
          </button>

          <Filters state={state} onChange={update} savedRepos={savedRepos} />

          <div className="topbar-actions">
            {state.view !== "list" && (
              <button
                type="button"
                className="btn-link search-jump-btn"
                onClick={goSearch}
                title="Search all repositories (press / or ⌘K)"
                aria-label="Search all repositories"
              >
                <IconSearch size={16} />
                <kbd className="search-kbd">/</kbd>
              </button>
            )}
            {(st || (!inTrending && !inDiscover && !inExplore && repos.data?.total !== undefined)) && (
              <div
                className="status-pill muted small font-mono"
                title={
                  !inTrending && !inDiscover && !inExplore && repos.data?.total !== undefined && st
                    ? `${repos.data.total.toLocaleString()} matching repositories out of ${st.repos.toLocaleString()} total in database.${st.as_of ? ` Fresh as of ${st.as_of}` : ""}`
                    : `Database has ${(st?.repos ?? repos.data?.total)?.toLocaleString()} repositories.`
                }
              >
                <span className="status-dot online" />
                <span>
                  {!inTrending && !inDiscover && !inExplore && repos.data?.total !== undefined && st
                    ? `${repos.data.total.toLocaleString()} / ${st.repos.toLocaleString()} repos`
                    : `${(st?.repos ?? repos.data?.total)?.toLocaleString()} repos`}
                </span>
              </div>
            )}
            <button
              type="button"
              className="btn-link guide-topbar-btn"
              onClick={() => setShowGuide(true)}
              title="Guide: connect ossdex to Claude, ChatGPT or Gemini (press ?)"
            >
              <IconBookOpen size={16} />
              <span>Guide</span>
            </button>
            <button
              className="icon-btn"
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              aria-label="Toggle theme"
            >
              {theme === "dark" ? <IconSun size={16} /> : <IconMoon size={16} />}
            </button>
          </div>
        </div>
      </header>

      {/* Main Workspace: Full-Width List & Workbench */}
      <div className="workspace">
        <section className="pane-list">
          <main className="main-container">
            {inTrending ? (
              <TrendingView
                state={state}
                onChange={update}
                onOpenRepo={openRepo}
                savedRepos={savedRepos}
                onToggleSave={toggleSaved}
              />
            ) : state.view === "topics" ? (
              <TopicsView
                state={state}
                onChange={update}
                onOpenRepo={openRepo}
                savedRepos={savedRepos}
                onToggleSaved={toggleSaved}
              />
            ) : state.view === "lists" ? (
              <ListsView
                state={state}
                onChange={update}
                onOpenRepo={openRepo}
                savedRepos={savedRepos}
                onToggleSaved={toggleSaved}
              />
            ) : state.view === "languages" ? (
              <LanguagesView
                state={state}
                onChange={update}
                onOpenRepo={openRepo}
                savedRepos={savedRepos}
                onToggleSaved={toggleSaved}
              />
            ) : inDiscover ? (
              <DiscoverView
                state={state}
                onChange={update}
                onOpenRepo={openRepo}
                savedRepos={savedRepos}
                onToggleSaved={toggleSaved}
                totalRepos={st?.repos}
                recentRepos={recentRepos}
                onClearRecent={clearRecentRepos}
                languageOptions={facets.data?.languages}
                overlayOpen={showGuide}
              />
            ) : (
              <BrowseView
                state={state}
                onChange={update}
                facets={facets.data}
                unlicensedKept={st ? !st.require_license : false}
                savedRepos={savedRepos}
                resultCount={repos.data?.total}
                totalRepos={st?.repos}
                searchBusy={searchBusy}
                pendingFocus={pendingSearchFocus}
                onFocused={clearPendingFocus}
              >
                <RepoList
                  data={repos.data}
                  loading={repos.isFetching}
                  queryKey={listKey}
                  error={repos.error}
                  retrying={repos.isFetching && repos.failureCount > 0 && isTransient(repos.failureReason)}
                  state={state}
                  pageSize={PAGE_SIZE}
                  onChange={update}
                  savedRepos={savedRepos}
                  onToggleSaved={toggleSaved}
                />
              </BrowseView>
            )}
          </main>
        </section>
      </div>

      {/* Default Modal Popup Dialog */}
      {hasInspector && (
        <Suspense
          fallback={
            <div className="modal-backdrop">
              <div className="repo-modal loading-modal">
                <div className="skeleton-line w-70" />
                <div className="skeleton-block" />
              </div>
            </div>
          }
        >
          <RepoDrawer
            name={state.repo}
            onClose={() => update({ repo: "" }, false)}
            onOpenRepo={openRepo}
            onFilterMoney={(m) => update({ view: "list", money: [...new Set([...state.money, m])] })}
            onFilterList={(list) => update({ view: "list", in_lists: [...new Set([...state.in_lists, list])] })}
            onFilterTopic={(topic) => update({ view: "list", topics: [...new Set([...state.topics, topic])] })}
            onFilterLanguage={(lang) => update({ view: "list", languages: [lang] })}
            isSaved={savedRepos.includes(state.repo)}
            onToggleSaved={toggleSaved}
          />
        </Suspense>
      )}

      {/* Interactive Guide & MCP Setup Modal */}
      <GuideModal
        isOpen={showGuide}
        onClose={() => setShowGuide(false)}
        onOpenLegal={() => setShowLegal(true)}
        legalOpen={showLegal}
      />
      <LegalModal isOpen={showLegal} onClose={() => setShowLegal(false)} />
    </div>
  );
}
