import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Repo, RepoPage } from "./types";
import type { ListState } from "./state";
import { agoWithDate, langColor } from "./ago";
import {
  IconBookmark,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconExternal,
  IconFileText,
  IconLoader,
  IconRepo,
  IconSearch,
  IconShieldCheck,
} from "./icons";
import { useDelayedFlag, useElapsed } from "./loading";

export const fmtStars = (n: number | null | undefined) =>
  n == null ? "–" : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);

const signed = (n: number) => `${n > 0 ? "+" : ""}${fmtStars(n)}`;

const SNIPPET_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "i", "in", "is", "it",
  "of", "on", "or", "that", "the", "this", "to", "was", "what", "which", "who", "with", "would",
  "could", "should", "can", "do", "does", "did", "me", "my", "show", "list", "find", "give",
  "tell", "about", "any", "some", "good", "best", "top", "projects", "project", "repos", "repo",
  "repositories",
]);

function mergeRanges(text: string, re: RegExp): [number, number][] {
  const ranges: [number, number][] = [];
  for (const m of text.matchAll(re)) {
    if (m.index == null || m[0].length === 0) continue;
    const s = m.index;
    const e = s + m[0].length;
    if (ranges.length && s <= ranges[ranges.length - 1][1]) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
    } else {
      ranges.push([s, e]);
    }
  }
  return ranges;
}

function highlightRange(text: string, q: string): [number, number][] {
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const escaped = [...new Set(terms)]
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return mergeRanges(text, new RegExp(escaped.join("|"), "gi"));
}

function highlightSnippetRange(text: string, q: string): [number, number][] {
  const words = q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (words.length === 0) return [];
  const filtered = words.filter((w) => w.length > 1 && !SNIPPET_STOPWORDS.has(w));
  const terms = [...new Set(filtered.length > 0 ? filtered : words)].slice(0, 16);
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exact = terms.slice().sort((a, b) => b.length - a.length).map(esc);
  const ranges = mergeRanges(text, new RegExp(`\\b(?:${exact.join("|")})\\w*`, "gi"));
  if (ranges.length > 0) return ranges;
  const stems = [...new Set(terms.filter((t) => t.length >= 4).map((t) => t.slice(0, Math.max(3, t.length - 2))))];
  if (stems.length === 0) return [];
  const stemEsc = stems.sort((a, b) => b.length - a.length).map(esc);
  return mergeRanges(text, new RegExp(`\\b(?:${stemEsc.join("|")})\\w*`, "gi"));
}

function renderSlice(text: string, ranges: [number, number][], start: number, end: number) {
  const out: ReactNode[] = [];
  let pos = start;
  for (const [rs, re] of ranges) {
    if (re <= start) continue;
    if (rs >= end) break;
    const s = Math.max(rs, start);
    const e = Math.min(re, end);
    if (s > pos) out.push(text.slice(pos, s));
    out.push(<mark key={s}>{text.slice(s, e)}</mark>);
    pos = e;
  }
  if (pos < end) out.push(text.slice(pos, end));
  return out;
}

function HighlightedName({ fullName, q }: { fullName: string; q: string }) {
  const slash = fullName.indexOf("/");
  const ranges = q.trim() ? highlightRange(fullName, q) : [];
  if (slash === -1) {
    return <span className="rt-slug">{renderSlice(fullName, ranges, 0, fullName.length)}</span>;
  }
  return (
    <>
      <span className="rt-owner">{renderSlice(fullName, ranges, 0, slash + 1)}</span>
      <span className="rt-slug">{renderSlice(fullName, ranges, slash + 1, fullName.length)}</span>
    </>
  );
}

type GainWindow = "1" | "7" | "30";
const WINDOW_NAME: Record<GainWindow, string> = { "1": "day", "7": "week", "30": "month" };

/** The gain column's window: the one being sorted by, else the min-gain filter's window. */
function gainWindow(s: ListState): GainWindow {
  const m = /^gain_(1|7|30)d$/.exec(s.sort);
  if (m) return m[1] as GainWindow;
  return s.gain_days === "7" || s.gain_days === "30" ? s.gain_days : "1";
}

function gainOf(r: Repo, w: GainWindow): number | null | undefined {
  return w === "30" ? r.gain_30d : w === "7" ? r.gain_7d : r.gain_1d;
}

export function OwnerAvatar({ owner, size = 36 }: { owner: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  if (!owner || failed) {
    return (
      <span className="avatar-fallback" style={{ width: size, height: size }}>
        <IconRepo size={Math.round(size * 0.52)} />
      </span>
    );
  }
  return (
    <img
      className="owner-avatar"
      src={`https://github.com/${encodeURIComponent(owner)}.png?size=72`}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

/** A column header that sorts the list (every sort is "most first"). */
function SortHeader(props: {
  label: string;
  sort: string;
  current: string;
  loading?: boolean;
  title: string;
  className: string;
  onSort: () => void;
}) {
  const active = props.current === props.sort;
  return (
    <div className={`rt-cell ${props.className}`} role="columnheader" aria-sort={active ? "descending" : "none"}>
      <button
        type="button"
        className={`rt-sort ${active ? "active" : ""}`}
        title={props.title}
        onClick={props.onSort}
      >
        <span>{props.label}</span>
        {props.loading ? (
          <IconLoader size={11} className="rt-sort-icon rt-sort-loading" />
        ) : (
          <IconChevronDown size={11} className="rt-sort-icon" />
        )}
      </button>
    </div>
  );
}

export function RepoRow(props: {
  r: Repo;
  rank: number;
  s: ListState;
  win: GainWindow;
  selected: boolean;
  stale: boolean;
  loading?: boolean;
  saved: boolean;
  indexed?: boolean;
  gainOverride?: number | null;
  gainTitle?: string;
  highlightQuery?: string;
  onChange: (p: Partial<ListState>, resetPage?: boolean) => void;
  onToggleSaved?: (fullName: string) => void;
}) {
  const { r, s, win, onChange, onToggleSaved } = props;
  const indexed = props.indexed ?? true;
  const blocked = props.loading ?? props.stale;
  const hq = props.highlightQuery ?? [s.q, ...s.within].filter((x) => x.trim()).join(" ");
  const ref = useRef<HTMLLIElement>(null);
  const owner = r.full_name.includes("/") ? r.full_name.split("/", 2)[0] : "";
  const gain = props.gainOverride !== undefined ? props.gainOverride : gainOf(r, win);
  const ghUrl = r.url || `https://github.com/${r.full_name}`;
  const isReadme = Boolean(r.why?.includes("readme"));
  const desc = isReadme && r.snippet ? r.description : (r.description || r.snippet);
  const snippetRanges = isReadme && r.snippet && hq.trim() ? highlightSnippetRange(r.snippet, hq) : [];
  const open = () => {
    if (indexed && !blocked) onChange({ repo: r.full_name }, false);
  };

  useEffect(() => {
    // j/k focus: keep the focused row on screen
    if (props.selected) ref.current?.scrollIntoView({ block: "nearest" });
  }, [props.selected]);

  return (
    <li
      ref={ref}
      className={[
        "rt-row",
        indexed && !blocked && "clickable",
        blocked && "loading",
        props.stale && "stale",
        props.selected && "active",
      ].filter(Boolean).join(" ")}
      role="row"
      onClick={indexed && !blocked ? open : undefined}
    >
      <div className="rt-cell rt-num rt-rank" role="cell">{props.rank}</div>

      <div className="rt-cell rt-repo" role="cell">
        <OwnerAvatar owner={owner} size={36} />
        <div className="rt-identity">
          <div className="rt-name-row">
            {indexed ? (
              <button
                type="button"
                className="rt-name"
                title={r.full_name}
                disabled={blocked}
                onClick={(e) => {
                  e.stopPropagation();
                  open();
                }}
              >
                <HighlightedName fullName={r.full_name} q={hq} />
              </button>
            ) : (
              <a
                className="rt-name"
                href={ghUrl}
                target="_blank"
                rel="noreferrer"
                title={r.full_name}
                onClick={(e) => e.stopPropagation()}
              >
                <HighlightedName fullName={r.full_name} q={hq} />
              </a>
            )}
            {isReadme && (
              <span className="rt-badge-readme" title="Matched in README">
                README
              </span>
            )}
          </div>
          {desc && <p className="rt-desc" title={desc}>{desc}</p>}
          {isReadme && r.snippet && (
            <p className="rt-snippet" title={r.snippet}>
              {renderSlice(r.snippet, snippetRanges, 0, r.snippet.length)}
            </p>
          )}
        </div>
      </div>

      <div className="rt-cell rt-lang" role="cell">
        {r.language && (
          <button
            type="button"
            className="rt-chip"
            title={`Only ${r.language}`}
            onClick={(e) => {
              e.stopPropagation();
              onChange({ view: "list", languages: [r.language!.toLowerCase()] });
            }}
          >
            <span className="lang-dot" style={{ backgroundColor: langColor(r.language) }} />
            <span className="rt-ellipsis">{r.language}</span>
          </button>
        )}
      </div>

      <div className="rt-cell rt-license" role="cell">
        {r.license ? (
          <button
            type="button"
            className={`rt-chip kind-${r.license_kind || "other"}`}
            title={`${r.license} (${r.license_kind || "unclassified"}). Click to filter`}
            onClick={(e) => {
              e.stopPropagation();
              if (r.license_kind) onChange({ view: "list", license_kinds: [r.license_kind] });
              else onChange({ view: "list", licenses: [r.license!] });
            }}
          >
            {r.license_kind === "permissive" ? <IconShieldCheck size={11} /> : <IconCheck size={11} />}
            <span className="rt-ellipsis">{r.license}</span>
          </button>
        ) : (
          <span className="rt-muted" title={indexed ? "No license: all rights reserved, not open source" : undefined}>
            {indexed ? "none" : "–"}
          </span>
        )}
      </div>

      <div className="rt-cell rt-num rt-stars" role="cell" title={`${r.stars?.toLocaleString() ?? 0} stars`}>
        {fmtStars(r.stars)}
      </div>

      <div className="rt-cell rt-num rt-gain" role="cell" title={props.gainTitle ?? `Stars gained in the last ${WINDOW_NAME[win]}`}>
        <span className={gain ? (gain > 0 ? "rt-up" : "rt-down") : "rt-muted"}>
          {gain ? signed(gain) : "–"}
        </span>
      </div>

      <div className="rt-cell rt-updated" role="cell" title={r.pushed_at ? `Last push ${r.pushed_at.slice(0, 10)}` : undefined}>
        {r.pushed_at ? agoWithDate(r.pushed_at) : <span className="rt-muted">–</span>}
      </div>

      <div className="rt-cell rt-created" role="cell" title={r.created_at ? `Created ${r.created_at.slice(0, 10)}` : undefined}>
        {r.created_at ? agoWithDate(r.created_at) : <span className="rt-muted">–</span>}
      </div>

      <div className="rt-cell rt-actions" role="cell">
        {onToggleSaved && indexed && (
          <button
            type="button"
            className={`gh-ext-link bookmark-btn ${props.saved ? "saved" : ""}`}
            title={props.saved ? "Remove from saved" : "Save repository"}
            aria-label={props.saved ? `Unsave ${r.full_name}` : `Save ${r.full_name}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSaved(r.full_name);
            }}
          >
            <IconBookmark size={15} filled={props.saved} />
          </button>
        )}
        <a
          className="gh-ext-link"
          href={ghUrl}
          target="_blank"
          rel="noreferrer"
          title="Open on GitHub"
          aria-label={`Open ${r.full_name} on GitHub`}
          onClick={(e) => e.stopPropagation()}
        >
          <IconExternal size={15} />
        </a>
      </div>
    </li>
  );
}

export default function RepoList(props: {
  data: RepoPage | undefined;
  loading: boolean;
  queryKey?: string;
  error: Error | null;
  /** A transient failure (busy server, dropped connection) is being retried. */
  retrying?: boolean;
  state: ListState;
  pageSize: number;
  onChange: (p: Partial<ListState>, resetPage?: boolean) => void;
  savedRepos?: string[];
  onToggleSaved?: (fullName: string) => void;
}) {
  const {
    data,
    state: s,
    onChange,
    savedRepos = [],
    onToggleSaved,
  } = props;
  const [focusIdx, setFocusIdx] = useState<number>(-1);
  const [pendingSort, setPendingSort] = useState<string | null>(null);
  const [pendingPage, setPendingPage] = useState<"prev" | "next" | null>(null);

  const delayedLoading = useDelayedFlag(props.loading, 300);
  const elapsed = useElapsed(props.loading, props.queryKey);

  useEffect(() => {
    setFocusIdx(-1);
  }, [data?.items]);

  useEffect(() => {
    if (!props.loading) {
      setPendingSort(null);
      setPendingPage(null);
    }
  }, [props.loading, s.sort, s.page]);

  // Keyboard navigation for rows: j/k moves focus, Enter opens the repo
  useEffect(() => {
    const items = data?.items ?? [];
    if (items.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (s.repo) return; // an open popup owns the keyboard: no switching repos or hijacked scrolling
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        setFocusIdx((i) => Math.min(items.length - 1, i + 1));
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        setFocusIdx((i) => Math.max(0, i <= 0 ? 0 : i - 1));
      } else if (e.key === "Enter" && !props.loading && focusIdx >= 0 && focusIdx < items.length) {
        e.preventDefault();
        onChange({ repo: items[focusIdx].full_name }, false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [data?.items, focusIdx, onChange, props.loading, s.repo]);

  const hasQuery = s.q.trim() !== "";
  const searching = hasQuery || s.within.length > 0;
  const pages = data ? Math.max(1, Math.ceil(data.total / props.pageSize)) : 1;
  const currentSort = (s.sort === "relevance" && !searching ? "" : s.sort) || (searching ? "relevance" : "stars");
  const win = gainWindow(s);
  const showHead = !(data && data.items.length === 0);

  const waitLabel =
    !props.retrying && props.loading && elapsed >= 1.5
      ? elapsed >= 6
        ? "Still working — taking longer than usual…"
        : (s.readme && hasQuery) || s.within.length > 0
          ? "Searching READMEs…"
          : currentSort.startsWith("gain_") || Boolean(s.min_gain)
            ? "Ranking by star gain…"
            : "Loading…"
      : null;

  const handleSort = (sort: string, extra?: Partial<ListState>) => {
    setPendingSort(sort);
    onChange({ sort, ...extra });
  };

  return (
    <section className="list">
      {props.retrying ? (
        <div className="error-banner" role="status">Server is busy, retrying…</div>
      ) : (
        props.error && <div className="error-banner" role="alert">Could not load repositories: {props.error.message}</div>
      )}

      <div className="repo-table" role="table" aria-label="Repositories" aria-busy={props.loading}>
        {showHead ? (
          <div className="rt-head" role="row">
            <div className="rt-cell rt-num rt-rank" role="columnheader" aria-label="Rank">#</div>
            <div className="rt-cell rt-repo" role="columnheader">
              Repository
              {currentSort === "relevance" && <span className="rt-head-note">by relevance</span>}
            </div>
            <div className="rt-cell rt-lang" role="columnheader">Language</div>
            <div className="rt-cell rt-license" role="columnheader">License</div>
            <SortHeader
              className="rt-num rt-stars" label="Stars" sort="stars" current={currentSort}
              loading={delayedLoading && pendingSort === "stars"}
              title="Sort by most stars" onSort={() => handleSort("stars")}
            />
            <SortHeader
              className="rt-num rt-gain" label={`Gain ${win}d`} sort={`gain_${win}d`} current={currentSort}
              loading={delayedLoading && pendingSort === `gain_${win}d`}
              title={`Sort by stars gained in the last ${WINDOW_NAME[win]}`}
              onSort={() => handleSort(`gain_${win}d`, { gain_days: win })}
            />
            <SortHeader
              className="rt-updated" label="Updated" sort="pushed" current={currentSort}
              loading={delayedLoading && pendingSort === "pushed"}
              title="Sort by most recently updated" onSort={() => handleSort("pushed")}
            />
            <SortHeader
              className="rt-created" label="Created" sort="created" current={currentSort}
              loading={delayedLoading && pendingSort === "created"}
              title="Sort by newest" onSort={() => handleSort("created")}
            />
            <div className="rt-cell rt-actions" role="columnheader" aria-label="Actions" />
            {delayedLoading && <div className="rt-progress" aria-hidden="true" />}
            {waitLabel && (
              <div className="rt-wait-status" role="status">
                <IconLoader size={12} />
                <span>{waitLabel}</span>
              </div>
            )}
          </div>
        ) : (
          <>
            {delayedLoading && <div className="rt-progress rt-progress-top" aria-hidden="true" />}
            {waitLabel && (
              <div className="rt-wait-status rt-wait-status-top" role="status">
                <IconLoader size={12} />
                <span>{waitLabel}</span>
              </div>
            )}
          </>
        )}

        <ul className="repos rt-body" role="rowgroup">
          {props.loading && !data && Array.from({ length: 12 }).map((_, idx) => (
            <li key={idx} className="rt-row rt-skeleton" aria-hidden="true">
              <div className="rt-cell rt-num rt-rank" />
              <div className="rt-cell rt-repo">
                <div className="skeleton-line rt-skel-avatar" />
                <div className="rt-identity">
                  <div className="skeleton-line w-40" />
                  <div className="skeleton-line w-70" />
                </div>
              </div>
              <div className="rt-cell rt-lang"><div className="skeleton-line w-70" /></div>
              <div className="rt-cell rt-license"><div className="skeleton-line w-70" /></div>
              <div className="rt-cell rt-num rt-stars"><div className="skeleton-line w-70" /></div>
              <div className="rt-cell rt-num rt-gain"><div className="skeleton-line w-70" /></div>
              <div className="rt-cell rt-updated"><div className="skeleton-line w-70" /></div>
              <div className="rt-cell rt-created"><div className="skeleton-line w-70" /></div>
              <div className="rt-cell rt-actions" />
            </li>
          ))}

          {data?.items.map((r, idx) => (
            <RepoRow
              key={r.ghr_id}
              r={r}
              rank={(s.page - 1) * props.pageSize + idx + 1}
              s={s}
              win={win}
              selected={s.repo.toLowerCase() === r.full_name.toLowerCase() || focusIdx === idx}
              loading={props.loading}
              stale={delayedLoading}
              saved={savedRepos.includes(r.full_name)}
              onChange={onChange}
              onToggleSaved={onToggleSaved}
            />
          ))}

          {data && data.items.length === 0 && (
            <li className="empty">
              <div className="empty-icon">
                <IconSearch size={24} />
              </div>
              <div>No repositories match your filters{searching ? " or search query" : ""}.</div>
              {hasQuery && !s.readme && (
                <button
                  type="button"
                  className="btn empty-readme-btn"
                  onClick={() => onChange({ readme: true })}
                >
                  <IconFileText size={13} />
                  <span>Search inside READMEs</span>
                </button>
              )}
            </li>
          )}
        </ul>
      </div>

      {data && pages > 1 && (
        <nav className="pager" aria-label="Pagination">
          <button
            type="button"
            className="btn pager-btn prev"
            disabled={props.loading || s.page <= 1}
            onClick={() => {
              setPendingPage("prev");
              onChange({ page: s.page - 1 }, false);
            }}
          >
            {delayedLoading && pendingPage === "prev" ? <IconLoader size={14} /> : <IconChevronLeft size={14} />}
            <span>Previous</span>
          </button>
          <span className="pager-info">Page {s.page} of {pages}</span>
          <button
            type="button"
            className="btn pager-btn next"
            disabled={props.loading || s.page >= pages}
            onClick={() => {
              setPendingPage("next");
              onChange({ page: s.page + 1 }, false);
            }}
          >
            <span>Next</span>
            {delayedLoading && pendingPage === "next" ? <IconLoader size={14} /> : <IconChevronRight size={14} />}
          </button>
        </nav>
      )}
    </section>
  );
}
