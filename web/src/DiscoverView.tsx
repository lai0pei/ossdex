import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { langColor } from "./ago";
import { fetchDiscover, isTransient } from "./api";
import {
  ActivityDot,
  CardWave,
  LicenseMark,
  MoneyMark,
  ribbonFor,
  RibbonTag,
  starTier,
  themeVisual,
} from "./discoverBadges";
import {
  IconBookmark,
  IconChevronLeft,
  IconChevronRight,
  IconCompass,
  IconLoader,
  IconShuffle,
  IconStar,
} from "./icons";
import { useDelayedFlag, useElapsed } from "./loading";
import { PosterCard, PosterSkeleton } from "./PosterCard";
import { fmtStars, OwnerAvatar } from "./RepoList";
import type { ListState } from "./state";
import type { DiscoverTheme, Repo } from "./types";

const SEED_STORAGE_KEY = "ossdex.discoverSeed";
const MAX_SEED = 2_147_483_647;
const AUTO_SEED_BOUND = 1024;
const SKELETON_SHELF_COUNT = 4;
const SKELETON_TILE_COUNT = 5;
const SKELETON_EXPANDED_COUNT = 12;
const MAX_SPOTLIGHTS = 3;

let memorySeedFallback: number | null = null;

interface SpotlightPick {
  shelf: DiscoverTheme;
  repo: Repo;
}

function parseSeedParam(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 0 && n <= MAX_SEED ? n : null;
}

function randomAutoSeed(exclude?: number): number {
  let next = Math.floor(Math.random() * AUTO_SEED_BOUND);
  if (exclude !== undefined && next === exclude) {
    next = (next + 1 + Math.floor(Math.random() * (AUTO_SEED_BOUND - 1))) % AUTO_SEED_BOUND;
  }
  return next;
}

function getOrCreateSessionSeed(): number {
  try {
    const existing = sessionStorage.getItem(SEED_STORAGE_KEY);
    if (existing !== null) {
      const parsed = parseSeedParam(existing);
      if (parsed !== null) return parsed;
    }
    const created = randomAutoSeed();
    sessionStorage.setItem(SEED_STORAGE_KEY, String(created));
    return created;
  } catch {
    if (memorySeedFallback === null) {
      memorySeedFallback = randomAutoSeed();
    }
    return memorySeedFallback;
  }
}

/** Selects up to 3 standout, deduplicated repos from the current shelves for the Spotlight banner. */
function pickSpotlights(shelves: DiscoverTheme[]): SpotlightPick[] {
  const seen = new Set<number>();
  const scored: { pick: SpotlightPick; score: number }[] = [];

  for (const shelf of shelves) {
    for (const repo of shelf.items) {
      if (seen.has(repo.ghr_id)) continue;
      seen.add(repo.ghr_id);
      const ribbon = ribbonFor(repo);
      const hotBonus = ribbon === "hot" ? 1_000_000_000 : ribbon === "new" ? 100_000_000 : 0;
      const descBonus = repo.description ? 10_000_000 : 0;
      const score = hotBonus + descBonus + (repo.gain_7d ?? 0) * 1_000 + (repo.stars ?? 0);
      scored.push({ pick: { shelf, repo }, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, MAX_SPOTLIGHTS).map((entry) => entry.pick);
}

function SpotlightCard({
  picks,
  index,
  onCycle,
  saved,
  onOpenRepo,
  onToggleSaved,
  onOpenTheme,
}: {
  picks: SpotlightPick[];
  index: number;
  onCycle: (nextIndex: number) => void;
  saved: boolean;
  onOpenRepo: (fullName: string) => void;
  onToggleSaved: (fullName: string) => void;
  onOpenTheme: (themeKey: string) => void;
}) {
  const current = picks[index % picks.length];
  if (!current) return null;

  const { shelf, repo } = current;
  const visual = themeVisual(shelf.key);
  const owner = repo.full_name.split("/")[0] || "";
  const ghUrl = repo.url || `https://github.com/${repo.full_name}`;
  const ribbon = ribbonFor(repo);
  const tier = starTier(repo.stars);
  const topics = (repo.topics ?? []).slice(0, 4);

  return (
    <article
      className="discover-spotlight"
      style={{ "--theme-accent": visual.accent } as CSSProperties}
      aria-label={`Spotlight repository: ${repo.full_name}`}
    >
      <div className="discover-spotlight-wave" aria-hidden="true">
        <CardWave points={repo.sparkline} />
      </div>

      <div className="discover-spotlight-top">
        <div className="discover-spotlight-kicker">
          <span className="discover-spotlight-badge">Spotlight</span>
          <button
            type="button"
            className="discover-spotlight-theme"
            onClick={() => onOpenTheme(shelf.key)}
          >
            <visual.Icon size={13} />
            <span>{shelf.title}</span>
          </button>
          <RibbonTag kind={ribbon} repo={repo} />
        </div>

        {picks.length > 1 && (
          <div className="discover-spotlight-pager" role="group" aria-label="Spotlight picks">
            <button
              type="button"
              className="btn discover-spotlight-nav"
              aria-label="Previous spotlight"
              onClick={() => onCycle((index - 1 + picks.length) % picks.length)}
            >
              <IconChevronLeft size={13} />
            </button>
            <span className="discover-spotlight-count">
              {(index % picks.length) + 1} / {picks.length}
            </span>
            <button
              type="button"
              className="btn discover-spotlight-nav"
              aria-label="Next spotlight"
              onClick={() => onCycle((index + 1) % picks.length)}
            >
              <IconChevronRight size={13} />
            </button>
          </div>
        )}
      </div>

      <div className="discover-spotlight-body">
        <div className="discover-spotlight-main">
          <div className="discover-spotlight-title-row">
            <OwnerAvatar owner={owner} size={48} />
            <div className="discover-spotlight-names">
              <a
                className="discover-spotlight-repo"
                href={ghUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                {repo.full_name}
              </a>
              <div className="discover-spotlight-stats">
                <span className={`poster-star tier-${tier}`}>
                  <IconStar size={13} filled />
                  <span>{fmtStars(repo.stars)}</span>
                </span>
                {repo.gain_7d != null && repo.gain_7d > 0 && (
                  <span className="poster-gain">+{fmtStars(repo.gain_7d)} / 7d</span>
                )}
                {repo.language && (
                  <span className="poster-lang">
                    <span
                      className="poster-lang-dot"
                      style={{ backgroundColor: langColor(repo.language) }}
                      aria-hidden="true"
                    />
                    <span>{repo.language}</span>
                  </span>
                )}
                <ActivityDot pushedAt={repo.pushed_at} />
                <LicenseMark kind={repo.license_kind} license={repo.license} />
                <MoneyMark signals={repo.money_signals} />
              </div>
            </div>
          </div>

          <p className="discover-spotlight-desc">
            {repo.description || "Explore this repository's README, history, and signals."}
          </p>

          {topics.length > 0 && (
            <div className="discover-spotlight-topics">
              {topics.map((topic) => (
                <span key={topic} className="discover-spotlight-topic">
                  {topic}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="discover-spotlight-cta">
          <button
            type="button"
            className="btn discover-spotlight-open"
            onClick={() => onOpenRepo(repo.full_name)}
          >
            <span>Open details</span>
            <IconChevronRight size={14} />
          </button>
          <button
            type="button"
            className={`btn discover-spotlight-save${saved ? " saved" : ""}`}
            aria-pressed={saved}
            onClick={() => onToggleSaved(repo.full_name)}
          >
            <IconBookmark size={14} filled={saved} />
            <span>{saved ? "Saved" : "Save"}</span>
          </button>
        </div>
      </div>
    </article>
  );
}

function DiscoverRail({
  label,
  stale,
  children,
}: {
  label: string;
  stale: boolean;
  children: ReactNode;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const syncButtons = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    setCanLeft(el.scrollLeft > 4);
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    syncButtons();
    const el = railRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncButtons);
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncButtons, children]);

  const scrollByPage = (dir: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    const delta = Math.max(260, Math.round(el.clientWidth * 0.8));
    el.scrollBy({ left: dir * delta, behavior: "smooth" });
  };

  return (
    <div className="discover-rail-wrap">
      {canLeft && (
        <button
          type="button"
          className="discover-rail-btn prev"
          aria-label={`Scroll ${label} left`}
          onClick={() => scrollByPage(-1)}
        >
          <IconChevronLeft size={16} />
        </button>
      )}
      <div
        ref={railRef}
        className={`discover-rail${stale ? " stale" : ""}`}
        onScroll={syncButtons}
      >
        {children}
      </div>
      {canRight && (
        <button
          type="button"
          className="discover-rail-btn next"
          aria-label={`Scroll ${label} right`}
          onClick={() => scrollByPage(1)}
        >
          <IconChevronRight size={16} />
        </button>
      )}
    </div>
  );
}

/** Randomized, themed discovery home page and expanded theme view. */
export default function DiscoverView(props: {
  state: ListState;
  onChange: (patch: Partial<ListState>, resetPage?: boolean) => void;
  onOpenRepo: (fullName: string) => void;
  savedRepos: string[];
  onToggleSaved: (fullName: string) => void;
  totalRepos?: number;
}) {
  const { state, onChange, onOpenRepo, savedRepos, onToggleSaved, totalRepos } = props;
  const [sessionSeed] = useState<number>(() => getOrCreateSessionSeed());
  const seed = parseSeedParam(state.seed) ?? sessionSeed;
  const isExpanded = Boolean(state.theme);
  const per = isExpanded ? 24 : 6;

  const q = useQuery({
    queryKey: ["discover", seed, state.theme] as const,
    queryFn: ({ signal }) =>
      fetchDiscover(seed, state.theme ? { theme: state.theme, per } : { per }, signal),
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[2] === state.theme ? prev : undefined,
  });

  const [shelfOverrides, setShelfOverrides] = useState<Record<string, DiscoverTheme>>({});
  const [shelfBusy, setShelfBusy] = useState<Record<string, boolean>>({});
  const [shelfError, setShelfError] = useState<Record<string, string>>({});
  const [spotlightIdx, setSpotlightIdx] = useState(0);
  const [activeJumpKey, setActiveJumpKey] = useState<string>("");
  const shelfCtrlsRef = useRef<Record<string, AbortController>>({});
  const shelfReqIdRef = useRef<Record<string, number>>({});
  const shelfSeedsRef = useRef<Record<string, number>>({});
  const shelfRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    for (const ctrl of Object.values(shelfCtrlsRef.current)) {
      ctrl.abort();
    }
    shelfCtrlsRef.current = {};
    shelfSeedsRef.current = {};
    setShelfOverrides({});
    setShelfBusy({});
    setShelfError({});
    setSpotlightIdx(0);
  }, [seed]);

  useEffect(() => {
    return () => {
      for (const ctrl of Object.values(shelfCtrlsRef.current)) {
        ctrl.abort();
      }
    };
  }, []);

  const data = q.data;
  const shelves = useMemo(
    () => (data?.themes ?? []).map((shelf) => shelfOverrides[shelf.key] ?? shelf),
    [data?.themes, shelfOverrides],
  );
  const spotlights = useMemo(() => pickSpotlights(shelves), [shelves]);

  useEffect(() => {
    if (isExpanded || shelves.length === 0) return;
    setActiveJumpKey((prev) => (prev && shelves.some((s) => s.key === prev) ? prev : shelves[0].key));

    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        const top = visible[0]?.target.getAttribute("data-theme-key");
        if (top) setActiveJumpKey(top);
      },
      { rootMargin: "-90px 0px -65% 0px", threshold: 0 },
    );

    for (const shelf of shelves) {
      const el = shelfRefs.current[shelf.key];
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [isExpanded, shelves]);

  const retrying = q.isFetching && q.failureCount > 0 && isTransient(q.failureReason);
  const delayedLoading = useDelayedFlag(q.isFetching, 300);
  const elapsed = useElapsed(q.isFetching, `${seed}-${state.theme}`);
  const waitLabel =
    !retrying && q.isFetching && elapsed >= 1.5
      ? elapsed >= 6
        ? "Still working — taking longer than usual…"
        : "Loading…"
      : null;

  const handleShuffleAll = () => {
    const nextSeed = randomAutoSeed(seed % AUTO_SEED_BOUND);
    onChange({ seed: String(nextSeed) }, false);
  };

  const handleShuffleShelf = async (themeKey: string) => {
    shelfCtrlsRef.current[themeKey]?.abort();
    const ctrl = new AbortController();
    shelfCtrlsRef.current[themeKey] = ctrl;
    const reqId = (shelfReqIdRef.current[themeKey] ?? 0) + 1;
    shelfReqIdRef.current[themeKey] = reqId;

    const prevShelfSeed = shelfSeedsRef.current[themeKey] ?? seed;
    const nextShelfSeed = randomAutoSeed(prevShelfSeed % AUTO_SEED_BOUND);
    shelfSeedsRef.current[themeKey] = nextShelfSeed;

    setShelfBusy((prev) => ({ ...prev, [themeKey]: true }));
    setShelfError((prev) => {
      if (!prev[themeKey]) return prev;
      const copy = { ...prev };
      delete copy[themeKey];
      return copy;
    });

    try {
      const res = await fetchDiscover(nextShelfSeed, { theme: themeKey, per: 6 }, ctrl.signal);
      if (ctrl.signal.aborted || shelfReqIdRef.current[themeKey] !== reqId) return;
      const updated = res.themes.find((t) => t.key === themeKey) ?? res.themes[0];
      if (updated) {
        setShelfOverrides((prev) => ({ ...prev, [themeKey]: updated }));
      }
    } catch (err) {
      if (ctrl.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      if (shelfReqIdRef.current[themeKey] !== reqId) return;
      setShelfError((prev) => ({
        ...prev,
        [themeKey]: err instanceof Error ? err.message : "Could not shuffle shelf.",
      }));
    } finally {
      if (shelfReqIdRef.current[themeKey] === reqId) {
        delete shelfCtrlsRef.current[themeKey];
        if (!ctrl.signal.aborted) {
          setShelfBusy((prev) => ({ ...prev, [themeKey]: false }));
        }
      }
    }
  };

  const handleJumpToTheme = (themeKey: string) => {
    setActiveJumpKey(themeKey);
    shelfRefs.current[themeKey]?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const selectedRepoLower = state.repo.toLowerCase();
  const isSaved = (fullName: string) => savedRepos.includes(fullName);

  const errorBanner = retrying ? (
    <div className="error-banner" role="status">Server is busy, retrying…</div>
  ) : (
    q.error && (
      <div className="error-banner" role="alert">
        Could not load Discover picks: {q.error.message}
      </div>
    )
  );

  if (isExpanded) {
    const expandedTheme =
      data?.themes.find((t) => t.key === state.theme) ??
      (data?.themes.length === 1 ? data.themes[0] : undefined);
    const loadingExpanded = q.isFetching && !expandedTheme;
    const expandedVisual = themeVisual(expandedTheme?.key ?? state.theme);

    return (
      <section className="discover" aria-busy={q.isFetching}>
        <div
          className="discover-expanded-head discover-shelf-band"
          style={{ "--theme-accent": expandedVisual.accent } as CSSProperties}
        >
          <div className="discover-expanded-left">
            <button
              type="button"
              className="btn discover-back-btn"
              onClick={() => onChange({ theme: "" }, false)}
            >
              <IconChevronLeft size={14} />
              <span>All themes</span>
            </button>

            <span className="discover-shelf-icon" aria-hidden="true">
              <expandedVisual.Icon size={18} />
            </span>

            {expandedTheme ? (
              <div className="discover-expanded-meta">
                <div className="discover-shelf-title-row">
                  <h1 className="discover-expanded-title">{expandedTheme.title}</h1>
                  <span className="discover-count">{expandedTheme.total.toLocaleString()}</span>
                </div>
                <p className="discover-shelf-blurb">{expandedTheme.blurb}</p>
              </div>
            ) : loadingExpanded ? (
              <div className="discover-expanded-meta" aria-hidden="true">
                <div className="skeleton-line w-30" />
                <div className="skeleton-line w-70" />
              </div>
            ) : (
              <div className="discover-expanded-meta">
                <h1 className="discover-expanded-title">{state.theme}</h1>
              </div>
            )}
          </div>

          <div className="discover-expanded-actions">
            {waitLabel && (
              <span className="discover-wait muted small" role="status">
                <IconLoader size={12} />
                <span>{waitLabel}</span>
              </span>
            )}
            <button
              type="button"
              className="btn"
              onClick={handleShuffleAll}
              disabled={q.isFetching && !expandedTheme}
            >
              {delayedLoading ? <IconLoader size={14} /> : <IconShuffle size={14} />}
              <span>Shuffle</span>
            </button>
          </div>
        </div>

        {errorBanner}

        {loadingExpanded ? (
          <div className="discover-expanded-grid">
            {Array.from({ length: SKELETON_EXPANDED_COUNT }).map((_, idx) => (
              <PosterSkeleton key={idx} />
            ))}
          </div>
        ) : expandedTheme && expandedTheme.items.length > 0 ? (
          <div className={`discover-expanded-grid${delayedLoading ? " stale" : ""}`}>
            {expandedTheme.items.map((repo) => (
              <PosterCard
                key={repo.ghr_id}
                repo={repo}
                selected={selectedRepoLower === repo.full_name.toLowerCase()}
                saved={isSaved(repo.full_name)}
                onOpenRepo={onOpenRepo}
                onToggleSaved={onToggleSaved}
              />
            ))}
          </div>
        ) : (
          !q.error && (
            <div className="discover-empty">
              <div className="empty-icon">
                <IconCompass size={24} />
              </div>
              <div>No repositories found for this theme.</div>
              <button
                type="button"
                className="btn"
                onClick={() => onChange({ theme: "" }, false)}
              >
                <IconChevronLeft size={14} />
                <span>Back to all themes</span>
              </button>
            </div>
          )
        )}
      </section>
    );
  }

  const loadingInitial = q.isFetching && !data;
  const activeSpotlight = spotlights[spotlightIdx % Math.max(1, spotlights.length)];

  return (
    <section className="discover" aria-busy={q.isFetching}>
      <header className="discover-hero">
        <div className="discover-hero-copy">
          <div className="discover-hero-kicker">
            <IconCompass size={15} />
            <span>Discover</span>
          </div>
          <p className="discover-hero-text">
            {totalRepos != null
              ? `Curated random slices across ${totalRepos.toLocaleString()} repositories.`
              : "Curated random slices across the catalog."}
          </p>
        </div>

        <div className="discover-hero-actions">
          {waitLabel && (
            <span className="discover-wait muted small" role="status">
              <IconLoader size={12} />
              <span>{waitLabel}</span>
            </span>
          )}
          <button type="button" className="btn" onClick={handleShuffleAll}>
            {delayedLoading ? <IconLoader size={14} /> : <IconShuffle size={14} />}
            <span>Shuffle all</span>
          </button>
          <button
            type="button"
            className="btn discover-browse-btn"
            onClick={() => onChange({ view: "list", theme: "" })}
          >
            <span>Browse all</span>
            <IconChevronRight size={14} />
          </button>
        </div>
      </header>

      {errorBanner}

      {!loadingInitial && activeSpotlight && (
        <SpotlightCard
          picks={spotlights}
          index={spotlightIdx}
          onCycle={setSpotlightIdx}
          saved={isSaved(activeSpotlight.repo.full_name)}
          onOpenRepo={onOpenRepo}
          onToggleSaved={onToggleSaved}
          onOpenTheme={(themeKey) => onChange({ theme: themeKey }, false)}
        />
      )}

      {!loadingInitial && shelves.length > 0 && (
        <nav className="discover-jump-bar" aria-label="Jump to theme">
          {shelves.map((shelf) => {
            const visual = themeVisual(shelf.key);
            const active = activeJumpKey === shelf.key;
            return (
              <button
                key={shelf.key}
                type="button"
                className={`discover-jump-pill${active ? " active" : ""}`}
                style={{ "--theme-accent": visual.accent } as CSSProperties}
                aria-current={active ? "true" : undefined}
                onClick={() => handleJumpToTheme(shelf.key)}
              >
                <visual.Icon size={13} />
                <span>{shelf.title}</span>
              </button>
            );
          })}
        </nav>
      )}

      {loadingInitial ? (
        <div className="discover-shelves">
          {Array.from({ length: SKELETON_SHELF_COUNT }).map((_, shelfIdx) => (
            <div
              key={shelfIdx}
              className="discover-shelf discover-shelf-skeleton"
              aria-hidden="true"
              style={{ "--theme-accent": "var(--accent)" } as CSSProperties}
            >
              <div className="discover-shelf-head discover-shelf-band">
                <span className="discover-shelf-icon" />
                <div className="discover-shelf-meta">
                  <div className="skeleton-line w-40" />
                </div>
              </div>
              <div className="discover-rail">
                {Array.from({ length: SKELETON_TILE_COUNT }).map((__, tileIdx) => (
                  <PosterSkeleton key={tileIdx} />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : shelves.length > 0 ? (
        <div className={`discover-shelves${delayedLoading ? " stale" : ""}`}>
          {shelves.map((shelf) => {
            const busy = Boolean(shelfBusy[shelf.key]);
            const err = shelfError[shelf.key];
            const visual = themeVisual(shelf.key);
            return (
              <section
                key={shelf.key}
                ref={(el) => {
                  shelfRefs.current[shelf.key] = el;
                }}
                data-theme-key={shelf.key}
                className="discover-shelf"
                aria-label={shelf.title}
                style={{ "--theme-accent": visual.accent } as CSSProperties}
              >
                <div className="discover-shelf-head discover-shelf-band">
                  <span className="discover-shelf-icon" aria-hidden="true">
                    <visual.Icon size={18} />
                  </span>
                  <div className="discover-shelf-meta">
                    <div className="discover-shelf-title-row">
                      <h2 className="discover-shelf-title">{shelf.title}</h2>
                      <span className="discover-count" title={`${shelf.total.toLocaleString()} repositories`}>
                        {shelf.total.toLocaleString()}
                      </span>
                    </div>
                    {shelf.blurb && <p className="discover-shelf-blurb">{shelf.blurb}</p>}
                  </div>

                  <div className="discover-shelf-actions">
                    <button
                      type="button"
                      className="btn discover-shelf-btn"
                      title={`Shuffle ${shelf.title}`}
                      aria-label={`Shuffle ${shelf.title}`}
                      disabled={busy}
                      onClick={() => handleShuffleShelf(shelf.key)}
                    >
                      {busy ? <IconLoader size={12} /> : <IconShuffle size={12} />}
                      <span>Shuffle</span>
                    </button>
                    <button
                      type="button"
                      className="btn discover-shelf-btn discover-more-btn"
                      title={`View all ${shelf.title}`}
                      onClick={() => onChange({ theme: shelf.key }, false)}
                    >
                      <span>View all</span>
                      <IconChevronRight size={12} />
                    </button>
                  </div>
                </div>

                {err && (
                  <div className="discover-inline-error" role="alert">
                    {err}
                  </div>
                )}

                <DiscoverRail label={shelf.title} stale={busy}>
                  {shelf.items.slice(0, 6).map((repo) => (
                    <PosterCard
                      key={repo.ghr_id}
                      repo={repo}
                      selected={selectedRepoLower === repo.full_name.toLowerCase()}
                      saved={isSaved(repo.full_name)}
                      onOpenRepo={onOpenRepo}
                      onToggleSaved={onToggleSaved}
                    />
                  ))}
                </DiscoverRail>
              </section>
            );
          })}
        </div>
      ) : (
        !q.error && (
          <div className="discover-empty">
            <div className="empty-icon">
              <IconCompass size={24} />
            </div>
            <div>No themed shelves are available yet.</div>
            <button
              type="button"
              className="btn"
              onClick={() => onChange({ view: "list", theme: "" })}
            >
              <span>Browse all</span>
              <IconChevronRight size={14} />
            </button>
          </div>
        )
      )}
    </section>
  );
}
