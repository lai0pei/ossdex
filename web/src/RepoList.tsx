import { useEffect, useRef, useState } from "react";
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
  IconRepo,
  IconSearch,
  IconShieldCheck,
} from "./icons";

export const fmtStars = (n: number | null | undefined) =>
  n == null ? "–" : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);

const signed = (n: number) => `${n > 0 ? "+" : ""}${fmtStars(n)}`;

function highlight(text: string, q: string) {
  const terms = q.toLowerCase().match(/\w{2,}/g);
  if (!terms) return text;
  const re = new RegExp(`(${[...new Set(terms)].map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  return text.split(re).map((part, i) =>
    i % 2 === 1 ? <mark key={i}>{part}</mark> : part,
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

export function MiniSparkline({
  points,
  width = 68,
  height = 20,
  stroke,
}: {
  points?: number[];
  width?: number;
  height?: number;
  stroke?: string;
}) {
  if (!points || points.length < 2) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min || 1;
  const padding = 2;
  const usableH = height - padding * 2;
  const usableW = width - padding * 2;
  const step = usableW / (points.length - 1);

  const coords = points.map((p, i) => {
    const x = padding + i * step;
    const y = padding + usableH - ((p - min) / range) * usableH;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const lineD = `M ${coords.join(" L ")}`;
  const areaD = `${lineD} L ${padding + usableW},${height} L ${padding},${height} Z`;
  const isUp = points[points.length - 1] >= points[0];
  const strokeColor = stroke || (isUp ? "var(--gain-text)" : "var(--muted)");

  return (
    <svg
      className="mini-sparkline"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
    >
      <path d={areaD} className="mini-sparkline-area" />
      <path
        d={lineD}
        className="mini-sparkline-line"
        stroke={strokeColor}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

/** A column header that sorts the list (every sort is "most first"). */
function SortHeader(props: {
  label: string;
  sort: string;
  current: string;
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
        <IconChevronDown size={11} className="rt-sort-icon" />
      </button>
    </div>
  );
}

function RepoRow(props: {
  r: Repo;
  s: ListState;
  win: GainWindow;
  selected: boolean;
  stale: boolean;
  saved: boolean;
  onChange: (p: Partial<ListState>, resetPage?: boolean) => void;
  onToggleSaved?: (fullName: string) => void;
}) {
  const { r, s, win, onChange, onToggleSaved } = props;
  const ref = useRef<HTMLLIElement>(null);
  const [owner, repoName] = r.full_name.includes("/")
    ? r.full_name.split("/", 2)
    : ["", r.full_name];
  const gain = gainOf(r, win);
  const ghUrl = r.url || `https://github.com/${r.full_name}`;
  const text = r.description || r.snippet;
  const open = () => onChange({ repo: r.full_name }, false);

  useEffect(() => {
    // j/k focus: keep the focused row on screen
    if (props.selected) ref.current?.scrollIntoView({ block: "nearest" });
  }, [props.selected]);

  return (
    <li
      ref={ref}
      className={["rt-row clickable", props.stale && "stale", props.selected && "active"].filter(Boolean).join(" ")}
      role="row"
      onClick={open}
    >
      <div className="rt-cell rt-repo" role="cell">
        <OwnerAvatar owner={owner} size={28} />
        <div className="rt-identity">
          <button
            type="button"
            className="rt-name"
            title={r.full_name}
            onClick={(e) => {
              e.stopPropagation();
              open();
            }}
          >
            {owner && <span className="rt-owner">{owner}/</span>}
            <span className="rt-slug">{repoName}</span>
          </button>
          {text && <p className="rt-desc" title={text}>{highlight(text, s.q)}</p>}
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
              onChange({ languages: [r.language!.toLowerCase()] });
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
              if (r.license_kind) onChange({ license_kinds: [r.license_kind] });
              else onChange({ licenses: [r.license!] });
            }}
          >
            {r.license_kind === "permissive" ? <IconShieldCheck size={11} /> : <IconCheck size={11} />}
            <span className="rt-ellipsis">{r.license}</span>
          </button>
        ) : (
          <span className="rt-muted" title="No license: all rights reserved, not open source">none</span>
        )}
      </div>

      <div className="rt-cell rt-num rt-stars" role="cell" title={`${r.stars?.toLocaleString() ?? 0} stars`}>
        {fmtStars(r.stars)}
      </div>

      <div className="rt-cell rt-num rt-gain" role="cell" title={`Stars gained in the last ${WINDOW_NAME[win]}`}>
        <span className={gain ? (gain > 0 ? "rt-up" : "rt-down") : "rt-muted"}>
          {gain ? signed(gain) : "–"}
        </span>
        {r.sparkline && r.sparkline.length >= 2 && (
          <span className="rt-spark">
            <MiniSparkline points={r.sparkline} width={56} height={18} />
          </span>
        )}
      </div>

      <div className="rt-cell rt-updated" role="cell" title={r.pushed_at ? `Last push ${r.pushed_at.slice(0, 10)}` : undefined}>
        {r.pushed_at ? agoWithDate(r.pushed_at) : <span className="rt-muted">–</span>}
      </div>

      <div className="rt-cell rt-actions" role="cell">
        {onToggleSaved && (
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

  useEffect(() => {
    setFocusIdx(-1);
  }, [data?.items]);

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
      } else if (e.key === "Enter" && focusIdx >= 0 && focusIdx < items.length) {
        e.preventDefault();
        onChange({ repo: items[focusIdx].full_name }, false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [data?.items, focusIdx, onChange, s.repo]);

  const searching = s.q.trim() !== "";
  const pages = data ? Math.max(1, Math.ceil(data.total / props.pageSize)) : 1;
  const currentSort = s.sort || (searching ? "relevance" : "stars");
  const win = gainWindow(s);
  const showHead = !(data && data.items.length === 0);

  return (
    <section className="list">
      {props.retrying ? (
        <div className="error-banner" role="status">Server is busy, retrying…</div>
      ) : (
        props.error && <div className="error-banner" role="alert">Could not load repositories: {props.error.message}</div>
      )}

      <div className="repo-table" role="table" aria-label="Repositories">
        {showHead && (
          <div className="rt-head" role="row">
            <div className="rt-cell rt-repo" role="columnheader">
              Repository
              {currentSort === "relevance" && <span className="rt-head-note">by relevance</span>}
            </div>
            <div className="rt-cell rt-lang" role="columnheader">Language</div>
            <div className="rt-cell rt-license" role="columnheader">License</div>
            <SortHeader
              className="rt-num rt-stars" label="Stars" sort="stars" current={currentSort}
              title="Sort by most stars" onSort={() => onChange({ sort: "stars" })}
            />
            <SortHeader
              className="rt-num rt-gain" label={`Gain ${win}d`} sort={`gain_${win}d`} current={currentSort}
              title={`Sort by stars gained in the last ${WINDOW_NAME[win]}`}
              onSort={() => onChange({ sort: `gain_${win}d`, gain_days: win })}
            />
            <SortHeader
              className="rt-updated" label="Updated" sort="pushed" current={currentSort}
              title="Sort by most recently updated" onSort={() => onChange({ sort: "pushed" })}
            />
            <div className="rt-cell rt-actions" role="columnheader" aria-label="Actions" />
          </div>
        )}

        <ul className="repos rt-body" role="rowgroup">
          {props.loading && !data && Array.from({ length: 12 }).map((_, idx) => (
            <li key={idx} className="rt-row rt-skeleton" aria-hidden="true">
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
              <div className="rt-cell rt-actions" />
            </li>
          ))}

          {data?.items.map((r, idx) => (
            <RepoRow
              key={r.ghr_id}
              r={r}
              s={s}
              win={win}
              selected={s.repo.toLowerCase() === r.full_name.toLowerCase() || focusIdx === idx}
              stale={props.loading}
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
            </li>
          )}
        </ul>
      </div>

      {data && pages > 1 && (
        <nav className="pager" aria-label="Pagination">
          <button className="btn pager-btn prev" disabled={s.page <= 1} onClick={() => onChange({ page: s.page - 1 }, false)}>
            <IconChevronLeft size={14} />
            <span>Previous</span>
          </button>
          <span className="pager-info">Page {s.page} of {pages}</span>
          <button className="btn pager-btn next" disabled={s.page >= pages} onClick={() => onChange({ page: s.page + 1 }, false)}>
            <span>Next</span>
            <IconChevronRight size={14} />
          </button>
        </nav>
      )}
    </section>
  );
}
