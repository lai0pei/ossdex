import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Repo, RepoPage } from "./types";
import { DEFAULTS, type ListState } from "./state";
import { agoWithDate, langColor } from "./ago";
import {
  IconBookmark,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconFileText,
  IconLoader,
  IconRepo,
  IconSearch,
  IconShieldCheck,
  IconSidebar,
} from "./icons";
import { useDelayedFlag, useElapsed } from "./loading";

export const fmtStars = (n: number | null | undefined) =>
  n == null
    ? "–"
    : n >= 1_000_000
      ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
      : n >= 1000
        ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`
        : String(n);

const signed = (n: number) => `${n > 0 ? "+" : ""}${fmtStars(n)}`;

const SNIPPET_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "i", "in", "is", "it",
  "of", "on", "or", "that", "the", "this", "to", "was", "what", "which", "who", "with", "would",
  "could", "should", "can", "do", "does", "did", "me", "my", "show", "list", "find", "give",
  "tell", "about", "any", "some", "good", "best", "top", "projects", "project", "repos", "repo",
  "repositories",
]);

const UNSPACED_CHAR_RE =
  /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af\u1100-\u11ff\u3130-\u318f\u0e00-\u0e7f\u0e80-\u0eff\u1780-\u17ff\u1000-\u109f]/u;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const ASCII_ONLY_RE = /^[\x00-\x7f]+$/;

function escRegex(t: string): string {
  return t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function foldDiacritics(s: string): string {
  return s.normalize("NFKC").normalize("NFD").replace(/\p{Mn}+/gu, "").toLowerCase();
}

/** Split query text into script-aware tokens (e.g. "AI工具" -> ["ai", "工具"], keeping 1-char CJK). */
function tokenizeHighlightTerms(q: string): string[] {
  const runs = q.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_\p{Mn}\p{Mc}]+/gu) ?? [];
  const out: string[] = [];
  for (const run of runs) {
    let cur = "";
    let curUnspaced: boolean | null = null;
    for (const ch of run) {
      const isUnspaced = UNSPACED_CHAR_RE.test(ch);
      if (curUnspaced !== null && isUnspaced !== curUnspaced) {
        if (cur) out.push(cur);
        cur = ch;
      } else {
        cur += ch;
      }
      curUnspaced = isUnspaced;
    }
    if (cur) out.push(cur);
  }
  return out;
}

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

/** Diacritic-insensitive highlight fallback, mapping folded offsets back to original UTF-16 indices. */
function foldedRanges(text: string, terms: string[], wordStart: boolean): [number, number][] {
  const foldedTerms = [...new Set(terms.map(foldDiacritics).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (foldedTerms.length === 0) return [];
  const starts: number[] = [];
  const ends: number[] = [];
  let folded = "";
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const chLen = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + chLen);
    const f = foldDiacritics(ch);
    for (let j = 0; j < f.length; j++) {
      folded += f[j];
      starts.push(i);
      ends.push(i + chLen);
    }
    i += chLen;
  }
  if (!folded) return [];
  const pattern = wordStart
    ? `(?<![\\p{L}\\p{N}_])(?:${foldedTerms.map(escRegex).join("|")})[\\p{L}\\p{N}_]*`
    : `(?:${foldedTerms.map(escRegex).join("|")})`;
  const out: [number, number][] = [];
  for (const m of folded.matchAll(new RegExp(pattern, "giu"))) {
    if (m.index == null || m[0].length === 0) continue;
    const s = starts[m.index];
    let e = ends[m.index + m[0].length - 1];
    while (e < text.length && /\p{Mn}/u.test(text[e])) e++;
    if (out.length && s <= out[out.length - 1][1]) {
      out[out.length - 1][1] = Math.max(out[out.length - 1][1], e);
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

function highlightRange(text: string, q: string): [number, number][] {
  const norm = q.normalize("NFKC").trim().toLowerCase();
  const terms = norm.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const escaped = [...new Set(terms)].sort((a, b) => b.length - a.length).map(escRegex);
  const direct = mergeRanges(text, new RegExp(escaped.join("|"), "giu"));
  if (direct.length > 0 || !NON_ASCII_RE.test(norm)) return direct;
  return foldedRanges(text, terms, false);
}

function highlightSnippetRange(text: string, q: string): [number, number][] {
  const words = tokenizeHighlightTerms(q);
  if (words.length === 0) return [];
  const filtered = words.filter((w) => !SNIPPET_STOPWORDS.has(w) && (w.length > 1 || UNSPACED_CHAR_RE.test(w)));
  const terms = [...new Set(filtered.length > 0 ? filtered : words)].slice(0, 16);
  const unspaced = terms.filter((t) => UNSPACED_CHAR_RE.test(t)).sort((a, b) => b.length - a.length);
  const spaced = terms.filter((t) => !UNSPACED_CHAR_RE.test(t)).sort((a, b) => b.length - a.length);

  const parts: string[] = [];
  if (unspaced.length > 0) parts.push(`(?:${unspaced.map(escRegex).join("|")})`);
  if (spaced.length > 0) {
    parts.push(`(?<![\\p{L}\\p{N}_])(?:${spaced.map(escRegex).join("|")})[\\p{L}\\p{N}_\\p{Mn}\\p{Mc}]*`);
  }
  const ranges = parts.length > 0 ? mergeRanges(text, new RegExp(parts.join("|"), "giu")) : [];
  if (ranges.length > 0) return ranges;

  if (spaced.length > 0) {
    const folded = foldedRanges(text, spaced, true);
    if (folded.length > 0) return folded;
  }

  const stems = [
    ...new Set(
      spaced
        .filter((t) => ASCII_ONLY_RE.test(t) && t.length >= 4)
        .map((t) => t.slice(0, Math.max(3, t.length - 2))),
    ),
  ];
  if (stems.length === 0) return [];
  const stemEsc = stems.sort((a, b) => b.length - a.length).map(escRegex);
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
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

export function openExternal(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

export function DetailsButton(props: {
  fullName: string;
  onOpen: () => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const { fullName, onOpen, disabled, compact } = props;
  return (
    <button
      type="button"
      className={`details-btn${compact ? " compact" : ""}`}
      title="Show details"
      aria-label={`Details for ${fullName}`}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
    >
      {compact ? <IconSidebar size={14} /> : (
        <><span className="details-btn-label">Details</span><IconChevronRight size={16} /></>
      )}
    </button>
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
  const highlightDesc = Boolean(desc && hq.trim() && (r.why?.includes("description") || NON_ASCII_RE.test(hq)));
  const descRanges = highlightDesc && desc ? highlightSnippetRange(desc, hq) : [];
  const snippetRanges = isReadme && r.snippet && hq.trim() ? highlightSnippetRange(r.snippet, hq) : [];
  const openDetails = () => {
    if (indexed && !blocked) onChange({ repo: r.full_name }, false);
  };
  const open = () => {
    if (!blocked) openExternal(ghUrl);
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
        !blocked && "clickable",
        blocked && "loading",
        props.stale && "stale",
        props.selected && "active",
      ].filter(Boolean).join(" ")}
      role="row"
      onClick={!blocked ? open : undefined}
    >
      <div className="rt-cell rt-num rt-rank" role="cell">{props.rank}</div>

      <div className="rt-cell rt-repo" role="cell">
        {owner && indexed ? (
          <button
            type="button"
            className="rt-owner-btn"
            title={`Show all ${owner}/* repositories`}
            aria-label={`Show all ${owner} repositories`}
            disabled={blocked}
            onClick={(e) => {
              e.stopPropagation();
              onChange({ ...DEFAULTS, view: "list", owner, profile: s.profile, tsince: s.tsince, seed: s.seed });
            }}
          >
            <OwnerAvatar owner={owner} size={36} />
          </button>
        ) : (
          <OwnerAvatar owner={owner} size={36} />
        )}
        <div className="rt-identity">
          <div className="rt-name-row">
            <a
              className="rt-name"
              href={ghUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={r.full_name}
              onClick={(e) => e.stopPropagation()}
            >
              <HighlightedName fullName={r.full_name} q={hq} />
            </a>
            {isReadme && (
              <span className="rt-badge-readme" title="Matched in README">
                README
              </span>
            )}
          </div>
          {desc && (
            <p className="rt-desc" title={desc}>
              {descRanges.length > 0 ? renderSlice(desc, descRanges, 0, desc.length) : desc}
            </p>
          )}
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
        {indexed && (
          <DetailsButton fullName={r.full_name} onOpen={openDetails} disabled={blocked} />
        )}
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
      // Enter on a focused button/link must do its own job, and open modals (Guide, Legal) own the keys.
      if (el?.closest("button, a") || document.querySelector('[aria-modal="true"]')) return;
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        setFocusIdx((i) => Math.min(items.length - 1, i + 1));
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        setFocusIdx((i) => Math.max(0, i <= 0 ? 0 : i - 1));
      } else if (e.key === "Enter" && !props.loading && focusIdx >= 0 && focusIdx < items.length) {
        e.preventDefault();
        const it = items[focusIdx];
        openExternal(it.url || `https://github.com/${it.full_name}`);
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

      <div className={`repo-table${s.view === "list" ? " repo-table--browse" : ""}`} role="table" aria-label="Repositories" aria-busy={props.loading}>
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
