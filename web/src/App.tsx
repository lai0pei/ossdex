import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { fetchFacets, fetchRepos, fetchStatus, isTransient } from "./api";
import Filters, { ActiveFilters } from "./Filters";
import {
  IconBookOpen,
  IconFileText,
  IconLoader,
  IconLogo,
  IconMoon,
  IconSearch,
  IconSun,
  IconX,
} from "./icons";
import { useDelayedFlag } from "./loading";
import DiscoverView from "./DiscoverView";
import RepoList from "./RepoList";
import GuideModal from "./GuideModal";
import TrendingView from "./TrendingView";
import TopicsView from "./TopicsView";
import ListsView from "./ListsView";
import LanguagesView from "./LanguagesView";
import { DEFAULTS, MAX_WITHIN, MAX_WITHIN_LEN, serialize, useListState, type ListState } from "./state";

const RepoDrawer = lazy(() => import("./RepoDrawer"));

const PAGE_SIZE = 100; // the API's maximum

export default function App() {
  const [state, update] = useListState();
  const [query, setQuery] = useState(state.q);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = localStorage.getItem("ossdex.theme");
    if (saved === "light" || saved === "dark") return saved;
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
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const justComposedAtRef = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("ossdex.theme", theme); } catch { /* ignore */ }
  }, [theme]);

  // Only auto-focus search on desktop devices with a fine pointer (avoid popping mobile virtual keyboard on load)
  useEffect(() => {
    const isDesktop = window.matchMedia("(pointer: fine) and (min-width: 768px)").matches;
    if (isDesktop && !state.repo) {
      searchRef.current?.focus();
    }
  }, []);

  const toggleSaved = useCallback((fullName: string) => {
    setSavedRepos((prev) => {
      const next = prev.includes(fullName) ? prev.filter((r) => r !== fullName) : [...prev, fullName];
      try { localStorage.setItem("ossdex.savedRepos", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const pushed = useRef(state.q);
  useEffect(() => {
    if (state.q !== pushed.current) {
      pushed.current = state.q;
      setQuery(state.q);
    }
  }, [state.q]);
  useEffect(() => {
    if (composing || query === pushed.current) return;
    const t = setTimeout(() => {
      pushed.current = query;
      update(query.trim() ? { q: query, view: "list" } : { q: query });
    }, 300);
    return () => clearTimeout(t);
  }, [query, composing, update]);

  // Global keyboard shortcut: '/' or Cmd/Ctrl+K focuses search, Esc closes inspector if open
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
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
        searchRef.current?.focus();
        searchRef.current?.select();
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
  }, [state.repo, update]);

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
  const toggleReadme = () => {
    const patch: Partial<ListState> = { readme: !state.readme };
    if (query !== pushed.current) {
      pushed.current = query;
      patch.q = query;
    }
    if (query.trim()) patch.view = "list";
    update(patch);
  };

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
              pushed.current = "";
              setQuery("");
              update({ ...DEFAULTS, view: "discover", theme: "", seed: state.seed });
            }}
          >
            <span className="brand-logo">
              <IconLogo size={17} />
            </span>
            <h1>ossdex</h1>
          </button>

          <div className="search-wrap">
            <span className="search-icon">
              {searchBusy ? <IconLoader size={15} /> : <IconSearch size={15} />}
            </span>
            <input
              ref={searchRef}
              className="search"
              type="search"
              placeholder={
                state.within.length > 0
                  ? "Search within these results…"
                  : state.readme
                    ? "Search names and READMEs — Enter to keep a keyword"
                    : "Search by name — Enter to keep a keyword"
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
                setComposing(true);
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                justComposedAtRef.current = Date.now();
                setComposing(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  searchRef.current?.blur();
                  return;
                }
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  !composingRef.current &&
                  e.nativeEvent.keyCode !== 229 &&
                  Date.now() - justComposedAtRef.current > 80
                ) {
                  const text = query.trim();
                  if (!text) return;
                  e.preventDefault();
                  const normText = text.normalize("NFKC").toLowerCase();
                  const dup = state.within.some((k) => k.normalize("NFKC").toLowerCase() === normText);
                  if (dup) {
                    pushed.current = "";
                    setQuery("");
                    update({ q: "", view: "list" });
                  } else if (state.within.length < MAX_WITHIN && text.length <= MAX_WITHIN_LEN) {
                    pushed.current = "";
                    setQuery("");
                    update({ within: [...state.within, text], q: "", view: "list" });
                  } else {
                    pushed.current = query;
                    update({ q: query, view: "list" });
                  }
                  return;
                }
                if (
                  e.key === "Backspace" &&
                  !e.repeat &&
                  !e.nativeEvent.isComposing &&
                  !composingRef.current &&
                  query === "" &&
                  state.within.length > 0
                ) {
                  e.preventDefault();
                  update({ within: state.within.slice(0, -1) });
                }
              }}
            />
            <button
              type="button"
              className={`search-readme-toggle ${state.readme ? "active" : ""}`}
              aria-pressed={state.readme}
              aria-label="Search READMEs"
              title={
                state.readme
                  ? "Searching names and READMEs (click to turn off README search)"
                  : "Also match keywords inside READMEs"
              }
              onClick={toggleReadme}
            >
              <IconFileText size={12} />
              <span className="search-readme-label">README</span>
            </button>
            {query || state.within.length > 0 ? (
              <button
                type="button"
                className="search-clear"
                onClick={() => {
                  if (query) {
                    setQuery("");
                    pushed.current = "";
                    update({ q: "" });
                  } else {
                    update({ within: [] });
                  }
                  searchRef.current?.focus();
                }}
                aria-label={query ? "Clear search" : "Clear refined keywords"}
                title={query ? "Clear search text" : "Clear all search keywords"}
              >
                <IconX size={13} />
              </button>
            ) : (
              <kbd className="search-kbd" title="Press / or ⌘K to focus search">/</kbd>
            )}
          </div>

          <Filters
            state={state}
            facets={facets.data}
            onChange={update}
            unlicensedKept={st ? !st.require_license : false}
            savedRepos={savedRepos}
            resultCount={!inTrending && !inDiscover && !inExplore ? repos.data?.total : undefined}
          />

          <div className="topbar-actions">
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
              <IconBookOpen size={13} />
              <span>Guide</span>
            </button>
            <button
              className="icon-btn"
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              aria-label="Toggle theme"
            >
              {theme === "dark" ? <IconSun size={14} /> : <IconMoon size={14} />}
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
              />
            ) : (
              <>
                {/* Top Deck Row 2: Streamlined Filters & Lenses Bar */}
                <ActiveFilters state={state} onChange={update} savedRepos={savedRepos} />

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
              </>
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
      <GuideModal isOpen={showGuide} onClose={() => setShowGuide(false)} />
    </div>
  );
}
