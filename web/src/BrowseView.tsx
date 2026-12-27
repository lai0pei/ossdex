import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Facets } from "./types";
import { MAX_WITHIN, MAX_WITHIN_LEN, type ListState } from "./state";
import { ActiveFilters, AdvancedDeck, SORTS, advancedCount } from "./Filters";
import { IconChevronDown, IconCornerDownLeft, IconFileText, IconLoader, IconPlus, IconSearch, IconSliders, IconX } from "./icons";
import SortPicker from "./paper/SortPicker";

type Patch = (p: Partial<ListState>, resetPage?: boolean) => void;

/** Browse all: an Enter-only search bar, inline Advanced filters, sort and the result list. */
export default function BrowseView(props: {
  state: ListState;
  onChange: Patch;
  facets: Facets | undefined;
  unlicensedKept?: boolean;
  savedRepos: string[];
  resultCount?: number;
  totalRepos?: number;
  searchBusy: boolean;
  /** Set by the global `/` / ⌘K shortcut: focus the search box, then call `onFocused`. */
  pendingFocus: boolean;
  onFocused: () => void;
  children: ReactNode;
}) {
  const { state: s, onChange, pendingFocus, onFocused } = props;
  const [draft, setDraft] = useState(s.q);
  const [draftReadme, setDraftReadme] = useState(s.readme);
  const [advOpen, setAdvOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const justComposedAtRef = useRef(0);

  // keep the box in step with the URL (Back/Forward, chips, a Clear elsewhere)
  useEffect(() => setDraft(s.q), [s.q]);
  useEffect(() => setDraftReadme(s.readme), [s.readme]);

  useEffect(() => {
    if (!pendingFocus) return;
    inputRef.current?.focus();
    inputRef.current?.select();
    onFocused();
  }, [pendingFocus, onFocused]);

  const text = draft.trim();
  const dirty = text !== s.q.trim() || draftReadme !== s.readme;
  const searching = s.q.trim() !== "" || s.within.length > 0;
  const currentSort = (s.sort === "relevance" && !searching ? "" : s.sort) || (searching ? "relevance" : "stars");
  const advCount = advancedCount(s);

  const submit = () => {
    if (!dirty) return;
    onChange({ q: text, readme: draftReadme, view: "list" });
  };

  const narrow = () => {
    const term = text || s.q.trim();
    if (!term) return;
    const norm = term.normalize("NFKC").toLowerCase();
    const dup = s.within.some((k) => k.normalize("NFKC").toLowerCase() === norm);
    setDraft("");
    if (dup) {
      onChange({ q: "", readme: draftReadme, view: "list" });
    } else if (s.within.length < MAX_WITHIN && term.length <= MAX_WITHIN_LEN) {
      onChange({ within: [...s.within, term], q: "", readme: draftReadme, view: "list" });
    } else {
      setDraft(term);
      onChange({ q: term, readme: draftReadme, view: "list" });
    }
  };

  const toggleReadme = () => {
    const next = !draftReadme;
    setDraftReadme(next);
    // a search already in effect re-runs at once; otherwise the choice waits for Enter
    if (s.q.trim() && text === s.q.trim()) onChange({ readme: next });
  };

  const clear = () => {
    if (draft || s.q) {
      setDraft("");
      onChange({ q: "" });
    } else {
      onChange({ within: [] });
    }
    inputRef.current?.focus();
  };

  const idle = () => !composingRef.current && Date.now() - justComposedAtRef.current > 80;

  return (
    <>
      <section className="browse-workbench" aria-label="Search and filter all repositories">
        <div className="browse-search-row">
          <div className="search-wrap browse-search">
            <span className="search-icon">
              {props.searchBusy ? <IconLoader size={15} /> : <IconSearch size={15} />}
            </span>
            <input
              ref={inputRef}
              className="search"
              type="search"
              enterKeyHint="search"
              aria-label="Search repositories"
              placeholder={
                s.within.length > 0
                  ? "Search within these results, then press Enter"
                  : draftReadme
                    ? "Search names, descriptions and READMEs, then press Enter"
                    : "Search names and descriptions, then press Enter"
              }
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => {
                composingRef.current = false;
                justComposedAtRef.current = Date.now();
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  inputRef.current?.blur();
                  return;
                }
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229 && idle()) {
                  e.preventDefault();
                  if (e.shiftKey) narrow();
                  else submit();
                  return;
                }
                if (
                  e.key === "Backspace" && !e.repeat && !e.nativeEvent.isComposing && idle() &&
                  draft === "" && s.within.length > 0
                ) {
                  e.preventDefault();
                  onChange({ within: s.within.slice(0, -1) });
                }
              }}
            />
            <button
              type="button"
              className={`search-readme-toggle ${draftReadme ? "active" : ""}`}
              aria-pressed={draftReadme}
              aria-label="Search READMEs"
              title={draftReadme ? "Searching names and READMEs (click to turn off)" : "Also match keywords inside READMEs"}
              onClick={toggleReadme}
            >
              <IconFileText size={12} />
              <span className="search-readme-label">README</span>
            </button>
            {draft || s.q || s.within.length > 0 ? (
              <button
                type="button"
                className="search-clear"
                onClick={clear}
                aria-label={draft || s.q ? "Clear search" : "Clear refined keywords"}
                title={draft || s.q ? "Clear search text" : "Clear all search keywords"}
              >
                <IconX size={13} />
              </button>
            ) : (
              <kbd className="search-kbd" title="Press / or ⌘K to focus search">/</kbd>
            )}
          </div>
          <button
            type="button"
            className={`btn browse-submit-btn ${dirty ? "pending" : ""}`}
            onClick={submit}
            disabled={!dirty}
            title="Run the search (Enter)"
          >
            <span>Search</span>
            <IconCornerDownLeft size={13} />
          </button>
          <button
            type="button"
            className="btn browse-narrow-btn"
            onClick={narrow}
            disabled={!text && !s.q.trim()}
            title="Keep this keyword and search within the results (Shift+Enter)"
          >
            <IconPlus size={13} />
            <span>Narrow</span>
          </button>
        </div>

        <div className="browse-controls-row">
          <button
            type="button"
            className={`filter-pill adv-trigger ${advOpen ? "open" : ""} ${advCount > 0 ? "active" : ""}`}
            aria-expanded={advOpen}
            title="Quality, license, stars, momentum, activity and business signals"
            onClick={() => setAdvOpen((v) => !v)}
          >
            <IconSliders size={13} />
            <span>Advanced filters</span>
            {advCount > 0 && <span className="pill-badge">{advCount}</span>}
            <IconChevronDown size={12} className="chev" />
          </button>

          <SortPicker
            value={currentSort}
            options={SORTS.filter(([v]) => v !== "relevance" || searching)}
            onChange={(next) => {
              const win = /^gain_(1|7|30)d$/.exec(next);
              onChange(win ? { sort: next, gain_days: win[1] } : { sort: next });
            }}
          />

          <span className="browse-count muted small font-mono" aria-live="polite">
            {props.resultCount !== undefined
              ? `${props.resultCount.toLocaleString()} ${searching || advCount > 0 || s.names.length > 0 || s.owner ? "matching " : ""}repositories`
              : props.totalRepos !== undefined
                ? `${props.totalRepos.toLocaleString()} repositories`
                : ""}
          </span>
        </div>

        {advOpen && (
          <AdvancedDeck
            state={s}
            facets={props.facets}
            onChange={onChange}
            unlicensedKept={props.unlicensedKept}
            resultCount={props.resultCount}
            onClose={() => setAdvOpen(false)}
          />
        )}
      </section>

      <ActiveFilters state={s} onChange={onChange} savedRepos={props.savedRepos} />
      {props.children}
    </>
  );
}
