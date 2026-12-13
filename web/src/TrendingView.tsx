import PaperPicker from "./paper/SortPicker";
import { useMemo, useState } from "react";
import { Fragment } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { fetchTrending, isTransient } from "./api";
import { SimilarSheet } from "./DiscoverView";
import { IconBookmark, IconChevronDown, IconLoader, IconTrendingUp } from "./icons";
import { useDelayedFlag, useElapsed } from "./loading";
import { RepoRow } from "./RepoList";
import type { ListState } from "./state";
import {
  TrendingDevCard,
  TrendingDevSkeleton,
  TrendingRepoCard,
  TrendingRepoSkeleton,
} from "./TrendingCard";
import type { Repo, TrendingDev, TrendingKind, TrendingRepo, TrendingSince } from "./types";

const SINCE_OPTIONS: [TrendingSince, string, string][] = [
  ["daily", "Today", "Gain 1d"],
  ["weekly", "This week", "Gain 7d"],
  ["monthly", "This month", "Gain 30d"],
];

const KIND_OPTIONS: [TrendingKind, string][] = [
  ["repos", "Repositories"],
  ["developers", "Developers"],
];

type SortKey = "rank" | "gain" | "stars" | "newest";
const SORT_OPTIONS: [SortKey, string][] = [
  ["rank", "Rank"],
  ["gain", "Star gain"],
  ["stars", "Total stars"],
  ["newest", "Newest"],
];
type SourceFilter = "all" | "github" | "ossdex";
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
  const [source, setSource] = useState<SourceFilter>("all");
  const [sort, setSort] = useState<SortKey>("rank");
  const [viewMode, setViewMode] = useState<ViewMode>("cards");
  const [similarTarget, setSimilarTarget] = useState<Repo | null>(null);

  const q = useQuery({
    queryKey: ["trending", s.tsince, s.tkind],
    queryFn: ({ signal }) => fetchTrending(s.tsince, s.tkind, signal),
    placeholderData: keepPreviousData,
    // ossdex rows are skipped while the server's gain cache is cold; poll until warm
    refetchInterval: (query) => (query.state.data?.backfill_pending ? 5000 : false),
  });

  const data = q.data;
  const retrying = q.isFetching && q.failureCount > 0 && isTransient(q.failureReason);
  const delayedLoading = useDelayedFlag(q.isFetching, 300);
  const elapsed = useElapsed(q.isFetching, `${s.tsince}-${s.tkind}`);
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
  const gainWindowText = win === "daily" ? "today" : win === "weekly" ? "this week" : "this month";
  const isRepos = s.tkind === "repos";
  const repoItems = useMemo(
    () => (data?.kind === "repos" ? (data.items as TrendingRepo[]) : []),
    [data],
  );
  const firstOssdex = repoItems.findIndex((i) => i.source === "ossdex");
  const hasOssdex = isRepos && firstOssdex >= 0;
  // no GitHub rows at all (collector hasn't scraped yet): the list is purely ossdex's own gainers
  const ossdexOnly = hasOssdex && firstOssdex === 0;
  const measuredWindow = win === "daily" ? "the last day" : win === "weekly" ? "the last 7 days" : "the last 30 days";

  const hotLangs = useMemo(() => topCounts(repoItems, (r) => (r.language ? [r.language] : [])), [repoItems]);
  const hotTopics = useMemo(() => topCounts(repoItems, (r) => r.topics ?? []), [repoItems]);
  const languageOptions = useMemo(
    () => [...new Set(repoItems.map((r) => r.language).filter((l): l is string => !!l))].sort(),
    [repoItems],
  );

  const filtersActive = lang !== null || topic !== null || permissive || fresh || source !== "all";
  const shown = useMemo(() => {
    const list = repoItems.filter(
      (r) =>
        (lang === null || r.language === lang) &&
        (topic === null || (r.topics ?? []).includes(topic)) &&
        (!permissive || r.license_kind === "permissive") &&
        (!fresh || isNew(r.created_at)) &&
        (source === "all" || (r.source ?? "github") === source),
    );
    if (sort === "gain") return [...list].sort((a, b) => (b.stars_gained ?? -1) - (a.stars_gained ?? -1));
    if (sort === "stars") return [...list].sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1));
    if (sort === "newest") {
      return [...list].sort((a, b) => (Date.parse(b.created_at ?? "") || 0) - (Date.parse(a.created_at ?? "") || 0));
    }
    return list;
  }, [repoItems, lang, topic, permissive, fresh, source, sort]);
  const shownFirstOssdex = sort === "rank" ? shown.findIndex((i) => i.source === "ossdex") : -1;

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
    setSource("all");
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

  // Rank is local to each source. Other sorts combine both feeds.
  const splitSections = sort === "rank";
  const gridItems = splitSections ? shown.filter((i) => i.source !== "ossdex") : shown;
  const ossdexShown = splitSections ? shown.filter((i) => i.source === "ossdex") : [];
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
          <span>{ossdexOnly ? "ossdex rising" : hasOssdex ? "GitHub Trending + ossdex rising" : "GitHub Trending"}</span>
          {ossdexOnly ? (
            data?.gain_day && <span> · as of <time>{data.gain_day}</time></span>
          ) : (
            <>
              {data?.day && <span> · as of <time>{data.day}</time></span>}
              {hasOssdex && data?.gain_day && data.gain_day !== data.day && (
                <span> · ossdex as of {data.gain_day}</span>
              )}
            </>
          )}
        </p>
      </header>
      <div className="chapter-tools">
        <div className="chapter-switch" role="tablist" aria-label="Trending category">
          {KIND_OPTIONS.map(([val, label]) => (
            <button
              key={val}
              type="button"
              role="tab"
              aria-selected={s.tkind === val}
              className={`seg-btn ${s.tkind === val ? "active" : ""}`}
              onClick={() => onChange({ tkind: val }, false)}
            >
              {label}
            </button>
          ))}
        </div>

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

        {isRepos && (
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
        q.error && <div className="error-banner" role="alert">Could not load GitHub Trending: {q.error.message}</div>
      )}

      {isRepos && trendingSaved.length > 0 && (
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

      {isRepos && repoItems.length > 0 && (
        <>
          <div className="chapter-tools" role="group" aria-label="Filter trending repositories">
            <PaperPicker
              kind="language"
              value={lang ?? ""}
              options={[["", "All"], ...languageOptions.map((l) => [l, l] as const)]}
              onChange={(value) => setLang(value || null)}
            />
            <button type="button" className="trending-more" aria-expanded={moreFilters} onClick={() => setMoreFilters(!moreFilters)}>
              More filters{(topic || fresh || permissive || source !== "all") && " (active)"} <IconChevronDown size={14} />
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
                {hasOssdex && (
                  <div className="chapter-switch" role="radiogroup" aria-label="Source">
                    {([["all", "All"], ["github", "GitHub"], ["ossdex", "ossdex"]] as [SourceFilter, string][]).map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        role="radio"
                        aria-checked={source === v}
                        className={`seg-btn ${source === v ? "active" : ""}`}
                        onClick={() => setSource(v)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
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

      {isRepos && viewMode === "cards" ? (
        <div className={`trending-cards${stale}`} aria-busy={q.isFetching}>
          {progress}
          {q.isFetching && !data && (
            <div className="trending-grid">
              {Array.from({ length: 12 }).map((_, i) => <TrendingRepoSkeleton key={i} />)}
            </div>
          )}
          {gridItems.length > 0 && (
            <div className="trending-grid">
              {gridItems.map((item) => (
                <TrendingRepoCard key={`${item.rank}-${item.full_name}`} {...cardProps(item)} />
              ))}
            </div>
          )}
          {ossdexShown.length > 0 && (
            <>
              <div className="trending-section-band">
                {ossdexOnly
                  ? "No GitHub Trending snapshot yet — showing ossdex's top star gainers"
                  : "More rising on ossdex · measured star gain"}
              </div>
              <div className="trending-grid">
                {ossdexShown.map((item) => (
                  <TrendingRepoCard key={`${item.rank}-${item.full_name}`} {...cardProps(item)} />
                ))}
              </div>
            </>
          )}
          {data && data.items.length === 0 && (
            <div className="empty">
              <div className="empty-icon"><IconTrendingUp size={24} /></div>
              <div>No GitHub Trending snapshot collected yet.</div>
            </div>
          )}
          {data && data.items.length > 0 && shown.length === 0 && (
            <div className="empty">
              <div>No trending repositories match these filters.</div>
              <button type="button" className="chip" onClick={resetFilters}>Clear filters</button>
            </div>
          )}
        </div>
      ) : isRepos ? (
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

              {shown.map((item, idx) => (
                <Fragment key={`${item.rank}-${item.full_name}`}>
                  {idx === shownFirstOssdex && (
                    <li className="rt-divider" role="row">
                      <span role="cell" aria-colspan={9}>
                        {ossdexOnly
                          ? "No GitHub Trending snapshot yet — showing ossdex's top star gainers"
                          : "More rising on ossdex · measured star gain"}
                      </span>
                    </li>
                  )}
                  <RepoRow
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
                        ? item.source === "ossdex"
                          ? `${item.stars_gained.toLocaleString()} stars in ${measuredWindow} (measured from ossdex snapshots)`
                          : `${item.stars_gained.toLocaleString()} stars ${gainWindowText}`
                        : undefined
                    }
                    highlightQuery=""
                    onChange={onChange}
                    onToggleSaved={onToggleSave}
                  />
                </Fragment>
              ))}

              {data && data.items.length === 0 && (
                <li className="empty">
                  <div className="empty-icon">
                    <IconTrendingUp size={24} />
                  </div>
                  <div>No GitHub Trending snapshot collected yet.</div>
                </li>
              )}
            </ul>
          </div>
      ) : (
        <div className={`trending-cards${stale}`} aria-busy={q.isFetching}>
          {progress}
          {q.isFetching && !data && (
            <div className="trending-grid">
              {Array.from({ length: 8 }).map((_, i) => <TrendingDevSkeleton key={i} />)}
            </div>
          )}
          {data?.kind === "developers" && data.items.length > 0 && (
            <div className="trending-grid trending-dev-grid">
              {(data.items as TrendingDev[]).map((dev) => (
                <TrendingDevCard key={`${dev.rank}-${dev.login}`} dev={dev} rank={dev.rank} onOpenRepo={onOpenRepo} />
              ))}
            </div>
          )}
          {data && data.items.length === 0 && (
            <div className="empty">
              <div className="empty-icon"><IconTrendingUp size={24} /></div>
              <div>No GitHub Trending developer snapshot collected yet.</div>
            </div>
          )}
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
