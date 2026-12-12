import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { agoWithDate, langColor } from "./ago";
import { fetchDiscover, isTransient } from "./api";
import {
  IconBookmark,
  IconChevronLeft,
  IconChevronRight,
  IconCompass,
  IconLoader,
  IconShuffle,
  IconSparkles,
  IconStar,
} from "./icons";
import { useDelayedFlag, useElapsed } from "./loading";
import { fmtStars } from "./RepoList";
import type { ListState } from "./state";
import type { DiscoverTheme, Repo } from "./types";

const SEED_STORAGE_KEY = "ossdex.discoverSeed";
const MAX_SEED = 2_147_483_647;
const AUTO_SEED_BOUND = 1024;
const SKELETON_SHELF_COUNT = 6;
const SKELETON_TILE_COUNT = 6;
const SKELETON_EXPANDED_COUNT = 12;

let memorySeedFallback: number | null = null;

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

function RepoName({ fullName }: { fullName: string }) {
  const slash = fullName.indexOf("/");
  if (slash === -1) {
    return <span className="discover-tile-slug">{fullName}</span>;
  }
  return (
    <>
      <span className="discover-tile-owner">{fullName.slice(0, slash + 1)}</span>
      <span className="discover-tile-slug">{fullName.slice(slash + 1)}</span>
    </>
  );
}

function DiscoverTile({
  repo,
  selected,
  saved,
  onOpenRepo,
  onToggleSaved,
}: {
  repo: Repo;
  selected: boolean;
  saved: boolean;
  onOpenRepo: (fullName: string) => void;
  onToggleSaved: (fullName: string) => void;
}) {
  const topics = repo.topics.slice(0, 3);
  return (
    <article
      className={`discover-tile${selected ? " active" : ""}`}
      role="button"
      tabIndex={0}
      aria-label={`Open ${repo.full_name}`}
      onClick={() => onOpenRepo(repo.full_name)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpenRepo(repo.full_name);
        }
      }}
    >
      <div className="discover-tile-top">
        <div className="discover-tile-name" title={repo.full_name}>
          <RepoName fullName={repo.full_name} />
        </div>
        <button
          type="button"
          className={`gh-ext-link bookmark-btn discover-tile-save${saved ? " saved" : ""}`}
          title={saved ? "Remove from saved" : "Save repository"}
          aria-label={saved ? `Unsave ${repo.full_name}` : `Save ${repo.full_name}`}
          aria-pressed={saved}
          onClick={(e) => {
            e.stopPropagation();
            onToggleSaved(repo.full_name);
          }}
        >
          <IconBookmark size={14} filled={saved} />
        </button>
      </div>

      {repo.description && (
        <p className="discover-tile-desc" title={repo.description}>
          {repo.description}
        </p>
      )}

      <div className="discover-tile-meta">
        <span
          className="discover-stars"
          title={repo.stars != null ? `${repo.stars.toLocaleString()} stars` : undefined}
        >
          <IconStar size={12} filled className="discover-star-icon" />
          <span>{fmtStars(repo.stars)}</span>
        </span>

        {repo.language && (
          <span className="discover-lang">
            <span className="lang-dot" style={{ backgroundColor: langColor(repo.language) }} />
            <span>{repo.language}</span>
          </span>
        )}

        {repo.pushed_at && (
          <span className="discover-pushed" title={`Last push ${repo.pushed_at.slice(0, 10)}`}>
            {agoWithDate(repo.pushed_at)}
          </span>
        )}
      </div>

      {topics.length > 0 && (
        <div className="discover-topics">
          {topics.map((topic) => (
            <span key={topic} className="discover-topic" title={topic}>
              {topic}
            </span>
          ))}
        </div>
      )}
    </article>
  );
}

function SkeletonTile() {
  return (
    <div className="discover-tile discover-tile-skeleton" aria-hidden="true">
      <div className="skeleton-line w-40" />
      <div className="skeleton-line w-85" />
      <div className="skeleton-line w-70" />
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

  const [surpriseLoading, setSurpriseLoading] = useState(false);
  const [surpriseError, setSurpriseError] = useState<string | null>(null);
  const surpriseCtrlRef = useRef<AbortController | null>(null);

  const [shelfOverrides, setShelfOverrides] = useState<Record<string, DiscoverTheme>>({});
  const [shelfBusy, setShelfBusy] = useState<Record<string, boolean>>({});
  const [shelfError, setShelfError] = useState<Record<string, string>>({});
  const shelfCtrlsRef = useRef<Record<string, AbortController>>({});
  const shelfReqIdRef = useRef<Record<string, number>>({});
  const shelfSeedsRef = useRef<Record<string, number>>({});

  useEffect(() => {
    for (const ctrl of Object.values(shelfCtrlsRef.current)) {
      ctrl.abort();
    }
    shelfCtrlsRef.current = {};
    shelfSeedsRef.current = {};
    setShelfOverrides({});
    setShelfBusy({});
    setShelfError({});
  }, [seed]);

  useEffect(() => {
    return () => {
      surpriseCtrlRef.current?.abort();
      for (const ctrl of Object.values(shelfCtrlsRef.current)) {
        ctrl.abort();
      }
    };
  }, []);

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
    setSurpriseError(null);
    const nextSeed = randomAutoSeed(seed % AUTO_SEED_BOUND);
    onChange({ seed: String(nextSeed) }, false);
  };

  const handleSurprise = async () => {
    surpriseCtrlRef.current?.abort();
    const ctrl = new AbortController();
    surpriseCtrlRef.current = ctrl;
    setSurpriseLoading(true);
    setSurpriseError(null);
    try {
      const rand = Math.floor(Math.random() * MAX_SEED);
      const res = await fetchDiscover(rand, { theme: "random", per: 1 }, ctrl.signal);
      if (ctrl.signal.aborted) return;
      const pick = res.themes[0]?.items[0];
      if (!pick) {
        setSurpriseError("No repositories available for Surprise me right now.");
        return;
      }
      onOpenRepo(pick.full_name);
    } catch (err) {
      if (ctrl.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      setSurpriseError(err instanceof Error ? err.message : "Could not pick a random repository.");
    } finally {
      if (surpriseCtrlRef.current === ctrl) {
        surpriseCtrlRef.current = null;
        if (!ctrl.signal.aborted) setSurpriseLoading(false);
      }
    }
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

  const data = q.data;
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

    return (
      <section className="discover" aria-busy={q.isFetching}>
        <div className="discover-expanded-head">
          <div className="discover-expanded-left">
            <button
              type="button"
              className="btn discover-back-btn"
              onClick={() => onChange({ theme: "" }, false)}
            >
              <IconChevronLeft size={14} />
              <span>All themes</span>
            </button>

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
              <SkeletonTile key={idx} />
            ))}
          </div>
        ) : expandedTheme && expandedTheme.items.length > 0 ? (
          <div className={`discover-expanded-grid${delayedLoading ? " stale" : ""}`}>
            {expandedTheme.items.map((repo) => (
              <DiscoverTile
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

  const shelves = (data?.themes ?? []).map((shelf) => shelfOverrides[shelf.key] ?? shelf);
  const loadingInitial = q.isFetching && !data;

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
              ? `Not sure what to look for? Here's a random slice of ${totalRepos.toLocaleString()} repos.`
              : "Not sure what to look for? Here's a random slice of the catalog."}
          </p>
          {surpriseError && (
            <div className="discover-inline-error" role="alert">
              {surpriseError}
            </div>
          )}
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
            className="btn discover-surprise-btn"
            onClick={handleSurprise}
            disabled={surpriseLoading}
          >
            {surpriseLoading ? <IconLoader size={14} /> : <IconSparkles size={14} />}
            <span>{surpriseLoading ? "Picking…" : "Surprise me"}</span>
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

      {loadingInitial ? (
        <div className="discover-shelves">
          {Array.from({ length: SKELETON_SHELF_COUNT }).map((_, shelfIdx) => (
            <div key={shelfIdx} className="discover-shelf discover-shelf-skeleton" aria-hidden="true">
              <div className="discover-shelf-head">
                <div className="discover-shelf-meta">
                  <div className="skeleton-line w-40" />
                  <div className="skeleton-line w-70" />
                </div>
              </div>
              <div className="discover-shelf-tiles">
                {Array.from({ length: SKELETON_TILE_COUNT }).map((__, tileIdx) => (
                  <SkeletonTile key={tileIdx} />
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
            return (
              <section key={shelf.key} className="discover-shelf" aria-label={shelf.title}>
                <div className="discover-shelf-head">
                  <div className="discover-shelf-meta">
                    <div className="discover-shelf-title-row">
                      <h2 className="discover-shelf-title">{shelf.title}</h2>
                      <span className="discover-count" title={`${shelf.total.toLocaleString()} repositories`}>
                        {shelf.total.toLocaleString()}
                      </span>
                    </div>
                    <p className="discover-shelf-blurb">{shelf.blurb}</p>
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
                      title={`View more ${shelf.title}`}
                      onClick={() => onChange({ theme: shelf.key }, false)}
                    >
                      <span>More</span>
                      <IconChevronRight size={12} />
                    </button>
                  </div>
                </div>

                {err && (
                  <div className="discover-inline-error" role="alert">
                    {err}
                  </div>
                )}

                <div className={`discover-shelf-tiles${busy ? " stale" : ""}`}>
                  {shelf.items.slice(0, 6).map((repo) => (
                    <DiscoverTile
                      key={repo.ghr_id}
                      repo={repo}
                      selected={selectedRepoLower === repo.full_name.toLowerCase()}
                      saved={isSaved(repo.full_name)}
                      onOpenRepo={onOpenRepo}
                      onToggleSaved={onToggleSaved}
                    />
                  ))}
                </div>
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
