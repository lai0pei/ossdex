import PaperPicker from "./paper/SortPicker";
import { useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { fetchTrending, isTransient } from "./api";
import { SimilarSheet } from "./DiscoverView";
import { IconBookmark, IconChevronDown, IconLoader, IconTrendingUp } from "./icons";
import { useDelayedFlag, useElapsed } from "./loading";
import { RepoRow } from "./RepoList";
import type { ListState } from "./state";
import { TrendingRepoCard, TrendingRepoSkeleton } from "./TrendingCard";
import type { Repo, TrendingRepo, TrendingSince } from "./types";

const SINCE_OPTIONS: [TrendingSince, string, string][] = [
  ["daily", "Today", "Gain 1d"],
  ["weekly", "This week", "Gain 7d"],
  ["monthly", "This month", "Gain 30d"],
];

type SortKey = "rank" | "gain" | "stars" | "newest";
const SORT_OPTIONS: [SortKey, string][] = [
  ["rank", "Rank"],
  ["gain", "Star gain"],
  ["stars", "Total stars"],
  ["newest", "Newest"],
];
type ViewMode = "cards" | "table";

const NEW_DAYS = 90;
const MAX_CHIPS = 8;

function isNew(created: string | null): boolean {
  if (!created) return false;
  const t = Date.parse(created);
  return !Number.isNaN(t) && Date.now() - t < NEW_DAYS * 86_400_000;
}

function topCounts(items: TrendingRepo[], pick: (r: TrendingRepo) => string[]): [string, number][] {
  const m = new Map<string, number>();
  for (const r of items) for (const v of pick(r)) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_CHIPS);
}

export default function TrendingView(props: {
  state: ListState;
  onChange: (p: Partial<ListState>, resetPage?: boolean) => void;
  onOpenRepo: (fullName: string) => void;
  savedRepos: string[];
  onToggleSave: (fullName: string) => void;
}) {
  const { state: s, onChange, onOpenRepo, savedRepos, onToggleSave } = props;
  const [lang, setLang] = useState<string | null>(null);
  const [topic, setTopic] = useState<string | null>(null);
  const [permissive, setPermissive] = useState(false);
  const [moreFilters, setMoreFilters] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [sort, setSort] = useState<SortKey>("rank");
  const [viewMode, setViewMode] = useState<ViewMode>("cards");
  const [similarTarget, setSimilarTarget] = useState<Repo | null>(null);

  const q = useQuery({
    queryKey: ["trending", s.tsince],
    queryFn: ({ signal }) => fetchTrending(s.tsince, signal),
    placeholderData: keepPreviousData,
    // The server flags a cold gain cache and expects a refetch; staleTime is Infinity, so poll.
    refetchInterval: (query) => (query.state.data?.backfill_pending ? 3000 : false),
  });

  const data = q.data;
  const retrying = q.isFetching && q.failureCount > 0 && isTransient(q.failureReason);
  const delayedLoading = useDelayedFlag(q.isFetching, 300);
  const elapsed = useElapsed(q.isFetching, s.tsince);
  const waitLabel =
    !retrying && q.isFetching && elapsed >= 1.5
      ? elapsed >= 6
        ? "Still working — taking longer than usual…"
        : "Loading…"
      : null;
  const showHead = !(data && data.items.length === 0);
  // labels follow the window of the rows on screen (keepPreviousData may still show the old period)
  const win = data?.since ?? s.tsince;
  const gainLabel = SINCE_OPTIONS.find(([v]) => v === win)?.[2] ?? "Gain 1d";
  const repoItems = useMemo(() => data?.items ?? [], [data]);
  const measuredWindow = win === "daily" ? "the last day" : win === "weekly" ? "the last 7 days" : "the last 30 days";

  const hotLangs = useMemo(() => topCounts(repoItems, (r) => (r.language ? [r.language] : [])), [repoItems]);
  const hotTopics = useMemo(() => topCounts(repoItems, (r) => r.topics ?? []), [repoItems]);
  const languageOptions = useMemo(
    () => [...new Set(repoItems.map((r) => r.language).filter((l): l is string => !!l))].sort(),
    [repoItems],
  );

  const filtersActive = lang !== null || topic !== null || permissive || fresh;
  const shown = useMemo(() => {
    const list = repoItems.filter(
      (r) =>
        (lang === null || r.language === lang) &&
        (topic === null || (r.topics ?? []).includes(topic)) &&
        (!permissive || r.license_kind === "permissive") &&
        (!fresh || isNew(r.created_at)),
    );
    if (sort === "gain") return [...list].sort((a, b) => (b.stars_gained ?? -1) - (a.stars_gained ?? -1));
    if (sort === "stars") return [...list].sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1));
    if (sort === "newest") {
      return [...list].sort((a, b) => (Date.parse(b.created_at ?? "") || 0) - (Date.parse(a.created_at ?? "") || 0));
    }
    return list;
  }, [repoItems, lang, topic, permissive, fresh, sort]);

  const savedLower = useMemo(() => new Set(savedRepos.map((r) => r.toLowerCase())), [savedRepos]);
  const isSaved = (name: string) => savedLower.has(name.toLowerCase());
  const trendingSaved = useMemo(
    () => repoItems.filter((r) => r.indexed && savedLower.has(r.full_name.toLowerCase())),
    [repoItems, savedLower],
  );

  const resetFilters = () => {
    setLang(null);
    setTopic(null);
    setPermissive(false);
    setFresh(false);
  };
  const openLanguage = (language: string) => onChange({ view: "list", languages: [language] });

  const cardProps = (item: TrendingRepo) => ({
    item,
    rank: item.rank,
    isSaved: isSaved(item.full_name),
    onOpenRepo,
    onToggleSave,
    onFindSimilar: (name: string) => setSimilarTarget(repoItems.find((r) => r.full_name === name) ?? null),
    onLanguage: openLanguage,
    period: win,
  });

  const stale = delayedLoading ? " stale" : "";

  const progress = (
    <>
      {delayedLoading && <div className="rt-progress rt-progress-top" aria-hidden="true" />}
      {waitLabel && (
        <div className="rt-wait-status rt-wait-status-top" role="status">
          <IconLoader size={12} />
          <span>{waitLabel}</span>
        </div>
      )}
    </>
  );

  return (
    <section className="list paper-chapter">
      <header className="chapter-head">
        <h1><IconTrendingUp /> Trending</h1>
        <p>
          <span>
            Ranked by measured star growth from daily ossdex snapshots, plus repositories found by
            GitHub search. This is not the GitHub Trending page.
          </span>
          {data?.gain_day && <span> · as of <time>{data.gain_day}</time></span>}
        </p>
      </header>
      <div className="chapter-tools">
        <div className="chapter-switch" role="radiogroup" aria-label="Trending period">
          {SINCE_OPTIONS.map(([val, label]) => (
            <button
              key={val}
              type="button"
              role="radio"
              aria-checked={s.tsince === val}
              className={`seg-btn ${s.tsince === val ? "active" : ""}`}
              onClick={() => onChange({ tsince: val }, false)}
            >
              {label}
            </button>
          ))}
        </div>

        {(
          <div className="chapter-switch" role="radiogroup" aria-label="View mode">
            {(["cards", "table"] as ViewMode[]).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={viewMode === m}
                className={`seg-btn ${viewMode === m ? "active" : ""}`}
                onClick={() => setViewMode(m)}
              >
                {m === "cards" ? "Cards" : "Table"}
              </button>
            ))}
          </div>
        )}
      </div>

      {retrying ? (
        <div className="error-banner" role="status">Server is busy, retrying…</div>
      ) : (
        q.error && <div className="error-banner" role="alert">Could not load trending repositories: {q.error.message}</div>
      )}

      {trendingSaved.length > 0 && (
        <div className="trending-watch" role="status">
          <IconBookmark size={14} />
          <span>
            {trendingSaved.length === 1 ? "A repo you saved is trending:" : `${trendingSaved.length} repos you saved are trending:`}
          </span>
          {trendingSaved.slice(0, 5).map((r) => (
            <button key={r.full_name} type="button" className="trending-watch-link" onClick={() => onOpenRepo(r.full_name)}>
              {r.full_name}
            </button>
          ))}
          {trendingSaved.length > 5 && <span className="muted">+{trendingSaved.length - 5} more</span>}
        </div>
      )}

      {repoItems.length > 0 && (
        <>
          <div className="chapter-tools" role="group" aria-label="Filter trending repositories">
            <PaperPicker
              kind="language"
              value={lang ?? ""}
              options={[["", "All"], ...languageOptions.map((l) => [l, l] as const)]}
              onChange={(value) => setLang(value || null)}
            />
            <button type="button" className="trending-more" aria-expanded={moreFilters} onClick={() => setMoreFilters(!moreFilters)}>
              More filters{(topic || fresh || permissive) && " (active)"} <IconChevronDown size={14} />
            </button>
            <div className="chapter-switch" role="radiogroup" aria-label="Sort">
              {SORT_OPTIONS.map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={sort === v}
                  className={`seg-btn ${sort === v ? "active" : ""}`}
                  onClick={() => setSort(v)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {moreFilters && (
            <div className="trending-extra">
              <div className="chapter-switch">
                <button type="button" className={`chip ${permissive ? "active" : ""}`} aria-pressed={permissive} onClick={() => setPermissive((v) => !v)}>
                  Permissive license
                </button>
                <button type="button" className={`chip ${fresh ? "active" : ""}`} aria-pressed={fresh} onClick={() => setFresh((v) => !v)}>
                  New (&lt;{NEW_DAYS}d)
                </button>
                {filtersActive && (
                  <button type="button" className="chip" onClick={resetFilters}>
                    Clear filters
                  </button>
                )}
              </div>

              {(hotLangs.length > 0 || hotTopics.length > 0) && (
                <div className="trending-chips" role="group" aria-label="Hot topics and languages">
                  <span className="muted small">Hot now</span>
                  {hotLangs.map(([l, n]) => (
                    <button key={`l-${l}`} type="button" className={`chip ${lang === l ? "active" : ""}`} aria-pressed={lang === l} onClick={() => setLang(lang === l ? null : l)}>
                      {l} <span className="muted">{n}</span>
                    </button>
                  ))}
                  {hotTopics.map(([t, n]) => (
                    <button key={`t-${t}`} type="button" className={`chip ${topic === t ? "active" : ""}`} aria-pressed={topic === t} onClick={() => setTopic(topic === t ? null : t)}>
                      #{t} <span className="muted">{n}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="chapter-count" role="status">
            {shown.length} {shown.length === 1 ? "repository" : "repositories"}
          </div>
        </>
      )}

      {viewMode === "cards" ? (
        <div className={`trending-cards${stale}`} aria-busy={q.isFetching}>
          {progress}
          {q.isFetching && !data && (
            <div className="trending-grid">
              {Array.from({ length: 12 }).map((_, i) => <TrendingRepoSkeleton key={i} />)}
            </div>
          )}
          {shown.length > 0 && (
            <div className="trending-grid">
              {shown.map((item) => (
                <TrendingRepoCard key={`${item.rank}-${item.full_name}`} {...cardProps(item)} />
              ))}
            </div>
          )}
          {data && data.items.length === 0 && (
            <div className="empty">
              <div className="empty-icon"><IconTrendingUp size={24} /></div>
              <div>No trending data yet. Star growth appears once ossdex has collected snapshots.</div>
            </div>
          )}
          {data && data.items.length > 0 && shown.length === 0 && (
            <div className="empty">
              <div>No trending repositories match these filters.</div>
              <button type="button" className="chip" onClick={resetFilters}>Clear filters</button>
            </div>
          )}
        </div>
      ) : (
          <div className="repo-table repo-table--browse" role="table" aria-label="Trending repositories" aria-busy={q.isFetching}>
            {showHead ? (
              <div className="rt-head" role="row">
                <div className="rt-cell rt-num rt-rank" role="columnheader" aria-label="Rank">#</div>
                <div className="rt-cell rt-repo" role="columnheader">Repository</div>
                <div className="rt-cell rt-lang" role="columnheader">Language</div>
                <div className="rt-cell rt-license" role="columnheader">License</div>
                <div className="rt-cell rt-num rt-stars" role="columnheader">Stars</div>
                <div className="rt-cell rt-num rt-gain" role="columnheader">{gainLabel}</div>
                <div className="rt-cell rt-updated" role="columnheader">Updated</div>
                <div className="rt-cell rt-created" role="columnheader">Created</div>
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
              {q.isFetching && !data && Array.from({ length: 30 }).map((_, idx) => (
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

              {shown.map((item) => (
                      <RepoRow
                    key={`${item.rank}-${item.full_name}`}
                    r={item}
                    rank={item.rank}
                    s={s}
                    win="1"
                    selected={item.indexed && s.repo.toLowerCase() === item.full_name.toLowerCase()}
                    loading={q.isFetching}
                    stale={delayedLoading}
                    saved={savedRepos.includes(item.full_name)}
                    indexed={item.indexed}
                    gainOverride={item.stars_gained}
                    gainTitle={
                      item.stars_gained != null
                        ? `${item.stars_gained.toLocaleString()} stars in ${measuredWindow} (measured from ossdex snapshots)`
                        : undefined
                    }
                    highlightQuery=""
                    onChange={onChange}
                    onToggleSaved={onToggleSave}
                  />
              ))}

              {data && data.items.length === 0 && (
                <li className="empty">
                  <div className="empty-icon">
                    <IconTrendingUp size={24} />
                  </div>
                  <div>No trending data yet. Star growth appears once ossdex has collected snapshots.</div>
                </li>
              )}
            </ul>
          </div>
      )}

      {similarTarget && (
        <SimilarSheet
          repo={similarTarget}
          selectedLower={s.repo.toLowerCase()}
          isSaved={isSaved}
          onOpenRepo={onOpenRepo}
          onToggleSaved={onToggleSave}
          onClose={() => setSimilarTarget(null)}
        />
      )}
    </section>
  );
}
