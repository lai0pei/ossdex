import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchDiscover, isTransient } from "./api";
import { themeVisual } from "./discoverBadges";
import {
  IconChevronLeft,
  IconChevronRight,
  IconCompass,
  IconInfo,
  IconLoader,
  IconShuffle,
} from "./icons";
import { useDelayedFlag, useElapsed } from "./loading";
import { PosterCard, PosterSkeleton } from "./PosterCard";
import type { ListState } from "./state";
import type { DiscoverTheme } from "./types";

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
              <div className="discover-shelf-tiles">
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
                      {shelf.blurb && (
                        <button
                          type="button"
                          className="discover-info"
                          title={shelf.blurb}
                          aria-label={shelf.blurb}
                        >
                          <IconInfo size={14} />
                        </button>
                      )}
                    </div>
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
