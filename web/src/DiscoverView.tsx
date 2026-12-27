import PaperPicker from "./paper/SortPicker";
import {
  Children,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchDiscover, fetchDiscoverNiches, fetchRepos, fetchSimilar, isTransient } from "./api";
import {
  ActivityDot,
  AwesomeMark,
  LicenseMark,
  MoneyMark,
  PaperMark,
  ribbonFor,
  starTier,
  themeIcon,
} from "./discoverBadges";
import {
  IconBookmark,
  IconChevronLeft,
  IconChevronRight,
  IconLayers,
  IconCompass,
  IconBookOpen,
  IconHistory,
  IconLoader,
  IconPause,
  IconPlay,
  IconReset,
  IconSparkles,
  IconShuffle,
  IconStar,
  IconTerminal,
  IconTrendingUp,
  IconX,
} from "./icons";
import { useDelayedFlag, useElapsed } from "./loading";
import { PosterCard, PosterSkeleton, RepoInitial, RepoName } from "./PosterCard";
import { fmtStars } from "./RepoList";
import { PROFILE_STORAGE_KEY, type ListState } from "./state";
import type { DiscoverNiche, DiscoverProfileId, DiscoverTheme, Facet, Repo } from "./types";

const SEED_STORAGE_KEY = "ossdex.discoverSeed";
const MAX_SEED = 2_147_483_647;
const AUTO_SEED_BOUND = 1024;
const SKELETON_SHELF_COUNT = 4;
const SKELETON_TILE_COUNT = 5;
const SKELETON_EXPANDED_COUNT = 12;
const MAX_SPOTLIGHTS = 3;
const SHELF_CARD_COUNT = 15;
const EXPANDED_CARD_COUNT = 24;
const MOTION_STORAGE_KEY = "ossdex.discoverMotion";
const MARQUEE_MIN_ITEMS = 6;
const QUICK_LANGUAGES = ["Python", "TypeScript", "Rust", "Go", "JavaScript"];
const EXTRA_LANGUAGES = ["Java", "C++", "C#", "C", "Ruby", "PHP", "Swift", "Kotlin", "Dart", "Shell", "Zig", "Elixir"];

const LANGUAGE_LABELS = new Map([...QUICK_LANGUAGES, ...EXTRA_LANGUAGES].map((name) => [name.toLowerCase(), name]));
const languageLabel = (name: string) => LANGUAGE_LABELS.get(name.toLowerCase()) ?? name;

interface ProfileDef {
  id: DiscoverProfileId;
  label: string;
  blurb: string;
  Icon: (props: { size?: number }) => ReactNode;
  themes: string[];
}

const PROFILES: ProfileDef[] = [
  {
    id: "all",
    label: "Explorer",
    blurb: "Across the catalog",
    Icon: IconCompass,
    themes: ["rising", "gems", "new", "open", "alternatives", "agents", "llm", "money", "devtools", "ml", "finance", "security", "random"],
  },
  {
    id: "founder",
    label: "Builders & Founders",
    blurb: "SaaS and apps",
    Icon: IconLayers,
    themes: ["money", "alternatives", "starters", "rising", "finance", "open", "gems"],
  },
  {
    id: "ai",
    label: "AI & Research",
    blurb: "Models and tools",
    Icon: IconSparkles,
    themes: ["agents", "llm", "ml", "papers", "rising", "new"],
  },
  {
    id: "dev",
    label: "Dev & Infra",
    blurb: "Tools and databases",
    Icon: IconTerminal,
    themes: ["devtools", "infra", "frontend", "security", "alternatives", "gems"],
  },
  {
    id: "learn",
    label: "Learn & Curated",
    blurb: "Projects to study",
    Icon: IconBookOpen,
    themes: ["curated", "learning", "rising", "gems", "new", "random"],
  },
  {
    id: "solutions",
    label: "Solutions",
    blurb: "Ship, reuse, learn",
    Icon: IconTerminal,
    themes: ["ship", "coding_agents", "starters", "automate", "learning", "productivity", "alternatives"],
  },
];

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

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

function StarTrend({ points }: { points: number[] | undefined }) {
  if (!points || points.length < 2) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const n = points.length;
  const chartY = (value: number) => 52 - ((value - min) / span) * 44;
  const coords = points.map((v, i) => {
    const x = (i / (n - 1)) * 200;
    const y = chartY(v);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = `M${coords.join(" L")}`;
  const gained = points[n - 1] - points[0];
  return (
    <figure className="discover-spotlight-chart">
      <svg viewBox="-3 0 206 60" preserveAspectRatio="none" role="img" aria-label={`Star trend over the last ${n} days`}>
        <path className="spot-chart-grid" d="M0 8H200 M0 30H200 M0 52H200" />
        <path d={`${line} L200,60 L0,60 Z`} className="spot-chart-fill" />
        <path d={line} pathLength={1} className="spot-chart-line" vectorEffect="non-scaling-stroke" />
        <circle cx={200} cy={chartY(points[n - 1])} r={2} />
      </svg>
      <figcaption>
        {n}-day stars {gained > 0 && <b>+{fmtStars(gained)}</b>}
      </figcaption>
    </figure>
  );
}

function SpotlightCard({
  picks,
  savedSet,
  autoRotate,
  onOpenRepo,
  onToggleSaved,
  onOpenTheme,
  onOpenTopic,
}: {
  picks: SpotlightPick[];
  savedSet: ReadonlySet<string>;
  autoRotate: boolean;
  onOpenRepo: (fullName: string) => void;
  onToggleSaved: (fullName: string) => void;
  onOpenTheme: (themeKey: string) => void;
  onOpenTopic: (topic: string) => void;
}) {
  // Keep rotation state local so the 8s spotlight advance never re-renders the shelves below.
  const [index, setIndex] = useState(0);
  // Suspend the auto-advance progress animation while offscreen or in a background tab.
  const cardRef = useRef<HTMLElement | null>(null);
  const [offscreen, setOffscreen] = useState(false);
  const [tabHidden, setTabHidden] = useState(
    () => typeof document !== "undefined" && document.hidden,
  );
  const hasPicks = picks.length > 0;
  useEffect(() => {
    const onVis = () => setTabHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    const el = cardRef.current;
    const io =
      el && typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            setOffscreen(!entries.some((e) => e.isIntersecting));
          })
        : null;
    if (el && io) io.observe(el);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      io?.disconnect();
    };
  }, [hasPicks]);

  const current = picks[index % picks.length];
  if (!current) return null;

  const { shelf, repo } = current;
  const saved = savedSet.has(repo.full_name);
  const ghUrl = repo.url || `https://github.com/${repo.full_name}`;
  const tier = starTier(repo.stars);
  const topics = (repo.topics ?? []).slice(0, 4);

  return (
    <article
      ref={cardRef}
      className="discover-spotlight"
      aria-label={`Spotlight repository: ${repo.full_name}`}
    >
      <div className="discover-spotlight-top">
        <div className="discover-spotlight-kicker">
          <span className="discover-spotlight-badge"><IconSparkles size={16} /> Spotlight</span>
          <button
            type="button"
            className="discover-spotlight-theme"
            onClick={() => onOpenTheme(shelf.key)}
          >
            <span>{shelf.title}</span>
          </button>
        </div>

        {picks.length > 1 && (
          <div className="discover-spotlight-pager" role="group" aria-label="Spotlight picks">
            <button
              type="button"
              className="btn discover-spotlight-nav"
              aria-label="Previous spotlight"
              onClick={() => setIndex((i) => (i - 1 + picks.length) % picks.length)}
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
              onClick={() => setIndex((i) => (i + 1) % picks.length)}
            >
              <IconChevronRight size={13} />
            </button>
          </div>
        )}
      </div>

      <div className="discover-spotlight-body">
        <div className="discover-spotlight-main">
          <div className="discover-spotlight-title-row">
            <RepoInitial fullName={repo.full_name} />
            <div className="discover-spotlight-names">
              <a
                className="discover-spotlight-repo"
                href={ghUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                <RepoName fullName={repo.full_name} />
              </a>
              <div className="discover-spotlight-stats">
                <span className={`poster-star tier-${tier}`}>
                  <IconStar size={13} filled />
                  <span>{fmtStars(repo.stars)}</span>
                </span>
                {repo.gain_7d != null && repo.gain_7d > 0 && (
                  <span className="poster-gain">+{fmtStars(repo.gain_7d)} / 7d</span>
                )}
                {repo.language && <span>{repo.language}</span>}
                <ActivityDot pushedAt={repo.pushed_at} />
                <AwesomeMark count={repo.lists_count} />
                <PaperMark count={repo.papers_count} />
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
                <button
                  key={topic}
                  type="button"
                  className="discover-spotlight-topic"
                  title={`Browse ${topic}`}
                  onClick={() => onOpenTopic(topic)}
                >
                  #{topic}
                </button>
              ))}
            </div>
          )}
        </div>

        <StarTrend key={repo.ghr_id} points={repo.sparkline} />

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
            <IconBookmark size={16} filled={saved} />
            <span>{saved ? "Saved" : "Save"}</span>
          </button>
        </div>
      </div>

      {autoRotate && picks.length > 1 && (
        <span
          key={`${index}-${repo.ghr_id}`}
          className="discover-spotlight-progress"
          aria-hidden="true"
          style={offscreen || tabHidden ? { animationPlayState: "paused" } : undefined}
          onAnimationEnd={() => setIndex((i) => (i + 1) % picks.length)}
        />
      )}
    </article>
  );
}

function NativeRail({ label, stale, children }: { label: string; stale: boolean; children: ReactNode }) {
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
        <button type="button" className="discover-rail-btn prev" aria-label={`Scroll ${label} left`} onClick={() => scrollByPage(-1)}>
          <IconChevronLeft size={16} />
        </button>
      )}
      <div ref={railRef} className={`discover-rail${stale ? " stale" : ""}`} onScroll={syncButtons}>
        {children}
      </div>
      {canRight && (
        <button type="button" className="discover-rail-btn next" aria-label={`Scroll ${label} right`} onClick={() => scrollByPage(1)}>
          <IconChevronRight size={16} />
        </button>
      )}
    </div>
  );
}

interface MarqueeState {
  offset: number;
  nudge: number; // remaining px of an eased Prev/Next step
  half: number;
  raf: number;
  last: number;
  visible: boolean;
  hovered: boolean;
  focused: boolean;
  paused: boolean;
}

/** Continuous right-to-left glide: a primary card set plus an inert clone, wrapped modulo one set width. */
function MarqueeRail({
  label,
  stale,
  rowIndex,
  paused,
  children,
}: {
  label: string;
  stale: boolean;
  rowIndex: number;
  paused: boolean;
  children: ReactNode;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const setRef = useRef<HTMLDivElement | null>(null);
  const st = useRef<MarqueeState>({
    offset: 0, nudge: 0, half: 0, raf: 0, last: 0,
    visible: false, hovered: false, focused: false, paused,
  });
  const speed = 22 + (rowIndex % 3) * 4;
  const speedRef = useRef(speed);
  speedRef.current = speed;

  const apply = () => {
    const s = st.current;
    if (s.half > 0) s.offset = ((s.offset % s.half) + s.half) % s.half;
    const el = trackRef.current;
    if (el) el.style.transform = `translate3d(${-s.offset}px,0,0)`;
  };

  const kick = useCallback(() => {
    const s = st.current;
    if (s.raf) return;
    s.last = 0;
    const tick = (now: number) => {
      s.raf = 0;
      const dt = s.last ? Math.min(0.1, (now - s.last) / 1000) : 0;
      s.last = now;
      const gliding = s.visible && !s.paused && !s.hovered && !s.focused;
      if (gliding) s.offset += speedRef.current * dt;
      if (Math.abs(s.nudge) > 0.5) {
        const step = s.nudge * Math.min(1, dt * 7);
        s.offset += step;
        s.nudge -= step;
      } else {
        s.nudge = 0;
      }
      apply();
      if (s.visible && (gliding || s.nudge !== 0)) s.raf = requestAnimationFrame(tick);
    };
    s.raf = requestAnimationFrame(tick);
  }, []);

  useEffect(() => {
    st.current.paused = paused;
    kick();
  }, [paused, kick]);

  const count = Children.count(children);

  useEffect(() => {
    const wrap = wrapRef.current;
    const set = setRef.current;
    if (!wrap || !set) return;
    const s = st.current;
    const measure = () => {
      s.half = set.getBoundingClientRect().width;
      apply();
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(set);
    const io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            s.visible = entries.some((e) => e.isIntersecting);
            if (s.visible) kick();
          })
        : null;
    if (io) io.observe(wrap);
    else {
      s.visible = true;
      kick();
    }
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      e.preventDefault();
      s.offset += e.deltaX;
      apply();
    };
    wrap.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      ro?.disconnect();
      io?.disconnect();
      wrap.removeEventListener("wheel", onWheel);
      cancelAnimationFrame(s.raf);
      s.raf = 0;
    };
  }, [kick, count]);

  const step = (dir: -1 | 1) => {
    const first = setRef.current?.firstElementChild as HTMLElement | null;
    const card = (first?.getBoundingClientRect().width ?? 270) + 14;
    st.current.nudge += dir * card * 2;
    kick();
  };

  const setHover = (v: boolean) => {
    st.current.hovered = v;
    kick();
  };

  return (
    <div
      className="discover-rail-wrap"
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={() => {
        st.current.focused = true;
        kick();
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          st.current.focused = false;
          kick();
        }
      }}
    >
      <button type="button" className="discover-rail-btn prev" aria-label={`Slide ${label} back`} onClick={() => step(-1)}>
        <IconChevronLeft size={16} />
      </button>
      <div ref={wrapRef} className={`discover-rail discover-rail-marquee${stale ? " stale" : ""}`}>
        <div ref={trackRef} className="discover-marquee-track">
          <div ref={setRef} className="discover-marquee-set">
            {children}
          </div>
          <div
            className="discover-marquee-set"
            aria-hidden="true"
            // @ts-expect-error `inert` is not in this React version's typings
            inert=""
            data-count={count}
          >
            {children}
          </div>
        </div>
      </div>
      <button type="button" className="discover-rail-btn next" aria-label={`Slide ${label} forward`} onClick={() => step(1)}>
        <IconChevronRight size={16} />
      </button>
    </div>
  );
}

function DiscoverRail({
  label,
  stale,
  rowIndex,
  paused,
  itemCount,
  nativeRail,
  children,
}: {
  label: string;
  stale: boolean;
  rowIndex: number;
  paused: boolean;
  itemCount: number;
  nativeRail: boolean;
  children: ReactNode;
}) {
  if (nativeRail || itemCount < MARQUEE_MIN_ITEMS) {
    return (
      <NativeRail label={label} stale={stale}>
        {children}
      </NativeRail>
    );
  }
  return (
    <MarqueeRail label={label} stale={stale} rowIndex={rowIndex} paused={paused}>
      {children}
    </MarqueeRail>
  );
}

function PersonalShelf({
  title,
  blurb,
  icon,
  repos,
  rowIndex,
  paused,
  nativeRail,
  selectedLower,
  isSaved,
  onOpenRepo,
  onToggleSaved,
  onFindSimilar,
  action,
}: {
  title: string;
  blurb?: string;
  icon: ReactNode;
  repos: Repo[];
  rowIndex: number;
  paused: boolean;
  nativeRail: boolean;
  selectedLower: string;
  isSaved: (fullName: string) => boolean;
  onOpenRepo: (fullName: string) => void;
  onToggleSaved: (fullName: string) => void;
  onFindSimilar: (repo: Repo) => void;
  action?: ReactNode;
}) {
  return (
    <section
      className="discover-shelf discover-shelf-personal"
      aria-label={title}
    >
      <div className="discover-shelf-head discover-shelf-band">
        <span className="discover-shelf-icon" aria-hidden="true">{icon}</span>
        <div className="discover-shelf-meta">
          <div className="discover-shelf-title-row">
            <h2 className="discover-shelf-title">{title}</h2>
            <span className="discover-count">{repos.length}</span>
          </div>
          {blurb && <p className="discover-shelf-blurb">{blurb}</p>}
        </div>
        {action && <div className="discover-shelf-actions">{action}</div>}
      </div>
      <DiscoverRail label={title} stale={false} rowIndex={rowIndex} paused={paused} itemCount={repos.length} nativeRail={nativeRail}>
        {repos.map((repo) => (
          <PosterCard
            key={repo.ghr_id}
            repo={repo}
            selected={selectedLower === repo.full_name.toLowerCase()}
            saved={isSaved(repo.full_name)}
            onOpenRepo={onOpenRepo}
            onToggleSaved={onToggleSaved}
            onFindSimilar={onFindSimilar}
          />
        ))}
      </DiscoverRail>
    </section>
  );
}

export function SimilarSheet({
  repo,
  selectedLower,
  isSaved,
  onOpenRepo,
  onToggleSaved,
  onClose,
}: {
  repo: Repo;
  selectedLower: string;
  isSaved: (fullName: string) => boolean;
  onOpenRepo: (fullName: string) => void;
  onToggleSaved: (fullName: string) => void;
  onClose: () => void;
}) {
  const q = useQuery({
    queryKey: ["repo", repo.full_name, "similar"],
    queryFn: () => fetchSimilar(repo.full_name),
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const repos = q.data?.repos ?? [];

  return (
    <div className="discover-similar-backdrop" onClick={onClose}>
      <aside
        className="discover-similar-sheet"
        role="dialog"
        aria-label={`Similar to ${repo.full_name}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="discover-similar-head">
          <h2>Similar to {repo.full_name}</h2>
          <button type="button" className="btn" aria-label="Close similar repos" onClick={onClose}>
            <IconX size={14} />
          </button>
        </div>
        {q.isLoading ? (
          <div className="muted small"><IconLoader size={12} /> Finding similar repos...</div>
        ) : q.error ? (
          <div className="error-banner" role="alert">Could not load similar repos: {q.error.message}</div>
        ) : repos.length === 0 ? (
          <div className="muted small">No similar repositories found.</div>
        ) : (
          <div className="discover-similar-grid">
            {repos.slice(0, 12).map((r) => (
              <PosterCard
                key={r.ghr_id}
                repo={r}
                selected={selectedLower === r.full_name.toLowerCase()}
                saved={isSaved(r.full_name)}
                onOpenRepo={onOpenRepo}
                onToggleSaved={onToggleSaved}
              />
            ))}
          </div>
        )}
      </aside>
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
  recentRepos?: string[];
  onClearRecent?: () => void;
  languageOptions?: Facet[];
  /** A dialog owned by the shell (Guide) is open: suspend automatic motion. */
  overlayOpen?: boolean;
}) {
  const {
    state, onChange, onOpenRepo, savedRepos, onToggleSaved, totalRepos,
    recentRepos = [], onClearRecent, languageOptions, overlayOpen = false,
  } = props;
  const [sessionSeed] = useState<number>(() => getOrCreateSessionSeed());
  const seed = parseSeedParam(state.seed) ?? sessionSeed;
  const isExpanded = Boolean(state.theme);
  const per = isExpanded ? EXPANDED_CARD_COUNT : SHELF_CARD_COUNT;
  const profile = PROFILES.find((p) => p.id === state.profile) ?? PROFILES[0];

  const lens = useMemo(
    () => ({
      languages: state.dlanguages,
      permissive_only: state.dpermissive,
      active_only: state.dactive,
    }),
    [state.dlanguages, state.dpermissive, state.dactive],
  );
  const lensKey = `${state.dlanguages.join(",")}|${state.dpermissive}|${state.dactive}`;
  const lensActive = state.dlanguages.length > 0 || state.dpermissive || state.dactive;

  const [motionOn, setMotionOn] = useState(() => {
    try {
      return localStorage.getItem(MOTION_STORAGE_KEY) !== "off";
    } catch {
      return true;
    }
  });
  const toggleMotion = () => {
    setMotionOn((prev) => {
      try { localStorage.setItem(MOTION_STORAGE_KEY, prev ? "off" : "on"); } catch { /* ignore */ }
      return !prev;
    });
  };
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const coarsePointer = useMediaQuery("(pointer: coarse)");
  const nativeRail = reducedMotion || coarsePointer;
  const [similarFor, setSimilarFor] = useState<Repo | null>(null);
  const railsPaused = !motionOn || overlayOpen || Boolean(state.repo) || similarFor !== null;

  const q = useQuery({
    queryKey: ["discover", seed, state.theme, state.theme ? "" : profile.id, lensKey] as const,
    queryFn: ({ signal }) =>
      fetchDiscover(
        seed,
        state.theme ? { theme: state.theme, per, ...lens } : { themes: profile.themes, per, ...lens },
        signal,
      ),
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[2] === state.theme ? prev : undefined,
  });

  const niches = useQuery({
    queryKey: ["discover-niches", lensKey] as const,
    queryFn: ({ signal }) => fetchDiscoverNiches({ limit: 8, ...lens }, signal),
    enabled: !isExpanded,
    retry: false,
  });

  const savedSources = useMemo(() => savedRepos.slice(-3).reverse(), [savedRepos]);
  const savedKey = savedSources.join("|");
  const becauseSaved = useQuery({
    queryKey: ["discover-because-saved", savedKey] as const,
    enabled: !isExpanded && savedSources.length > 0,
    retry: false,
    queryFn: async () => {
      const results = await Promise.allSettled(savedSources.map((name) => fetchSimilar(name)));
      const savedLower = new Set(savedRepos.map((r) => r.toLowerCase()));
      const seen = new Set<number>();
      const out: Repo[] = [];
      const used: string[] = [];
      const lists = results.map((r) => (r.status === "fulfilled" ? r.value.repos : []));
      for (let round = 0; round < 15 && out.length < SHELF_CARD_COUNT; round++) {
        lists.forEach((list, i) => {
          const repo = list[round];
          if (!repo || out.length >= SHELF_CARD_COUNT) return;
          if (seen.has(repo.ghr_id) || savedLower.has(repo.full_name.toLowerCase())) return;
          seen.add(repo.ghr_id);
          out.push(repo);
          if (!used.includes(savedSources[i])) used.push(savedSources[i]);
        });
      }
      return { repos: out, sources: used };
    },
  });

  const recentKey = recentRepos.join("|");
  const recent = useQuery({
    queryKey: ["discover-recent", recentKey] as const,
    enabled: !isExpanded && recentRepos.length > 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams();
      recentRepos.forEach((n) => params.append("names", n));
      params.set("page_size", String(recentRepos.length));
      const page = await fetchRepos(params, signal);
      const order = new Map(recentRepos.map((n, i) => [n.toLowerCase(), i]));
      return [...page.items].sort(
        (a, b) => (order.get(a.full_name.toLowerCase()) ?? 99) - (order.get(b.full_name.toLowerCase()) ?? 99),
      );
    },
  });

  const [shelfOverrides, setShelfOverrides] = useState<Record<string, DiscoverTheme>>({});
  const [shelfBusy, setShelfBusy] = useState<Record<string, boolean>>({});
  const [shelfError, setShelfError] = useState<Record<string, string>>({});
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
  }, [seed, profile.id, lensKey]);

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
  const elapsed = useElapsed(q.isFetching, `${seed}-${state.theme}-${profile.id}-${lensKey}`);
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
      const res = await fetchDiscover(nextShelfSeed, { theme: themeKey, per: SHELF_CARD_COUNT, ...lens }, ctrl.signal);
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

  const selectProfile = (id: DiscoverProfileId) => {
    try { localStorage.setItem(PROFILE_STORAGE_KEY, id); } catch { /* ignore */ }
    onChange({ profile: id }, false);
  };
  const selectedLanguages = new Set(state.dlanguages.map((name) => name.toLowerCase()));
  const toggleLanguage = (lang: string) => {
    const next = selectedLanguages.has(lang.toLowerCase())
      ? state.dlanguages.filter((l) => l.toLowerCase() !== lang.toLowerCase())
      : [...state.dlanguages, lang];
    onChange({ dlanguages: next }, false);
  };
  const resetLenses = () => onChange({ dlanguages: [], dpermissive: false, dactive: false }, false);
  const openTopic = (topic: string) =>
    onChange({ view: "list", theme: "", topics: [topic], languages: state.dlanguages });
  const openNiche = (n: DiscoverNiche) =>
    onChange({ view: "list", theme: "", topics: [n.topic], sort: "gain_7d", languages: state.dlanguages });

  const selectedRepoLower = state.repo.toLowerCase();
  const savedSet = useMemo(() => new Set(savedRepos), [savedRepos]);
  const isSaved = useCallback((fullName: string) => savedSet.has(fullName), [savedSet]);
  const findSimilar = useCallback((repo: Repo) => setSimilarFor(repo), []);
  const closeSimilar = useCallback(() => setSimilarFor(null), []);

  const errorBanner = retrying ? (
    <div className="error-banner" role="status">Server is busy, retrying…</div>
  ) : (
    q.error && (
      <div className="error-banner" role="alert">
        Could not load Discover picks: {q.error.message}
      </div>
    )
  );

  const quickLangs = [...new Set([...QUICK_LANGUAGES, ...state.dlanguages.map(languageLabel)])];
  const quickKeys = new Set(quickLangs.map((name) => name.toLowerCase()));
  const pickerLangs = (
    languageOptions && languageOptions.length > 0
      ? languageOptions.slice(0, 40).map((f) => f.value)
      : EXTRA_LANGUAGES
  ).filter((l) => !quickKeys.has(l.toLowerCase()));

  const lensBar = (
    <div className="discover-lens-bar" role="group" aria-label="Discover lenses">
      <span className="discover-lens-label">Lenses</span>
      {quickLangs.map((lang) => {
        const on = selectedLanguages.has(lang.toLowerCase());
        return (
          <button
            key={lang}
            type="button"
            className={`discover-lens-chip${on ? " active" : ""}`}
            aria-pressed={on}
            onClick={() => toggleLanguage(lang)}
          >
            <span>{lang}</span>
          </button>
        );
      })}
      {pickerLangs.length > 0 && (
        <PaperPicker
          kind="lens"
          options={pickerLangs.map((lang) => [lang, languageLabel(lang)] as const)}
          value=""
          onChange={toggleLanguage}
        />
      )}
      <button
        type="button"
        className={`discover-lens-chip${state.dpermissive ? " active" : ""}`}
        aria-pressed={state.dpermissive}
        title="Only permissively licensed repos (safe for commercial use)"
        onClick={() => onChange({ dpermissive: !state.dpermissive }, false)}
      >
        Permissive
      </button>
      <button
        type="button"
        className={`discover-lens-chip${state.dactive ? " active" : ""}`}
        aria-pressed={state.dactive}
        title="Pushed within the last 30 days"
        onClick={() => onChange({ dactive: !state.dactive }, false)}
      >
        Active &lt;30d
      </button>
      {lensActive && (
        <button type="button" className="discover-lens-reset" onClick={resetLenses}>
          <IconReset size={12} />
          <span>Reset lenses</span>
        </button>
      )}
    </div>
  );

  const similarSheet = similarFor && (
    <SimilarSheet
      repo={similarFor}
      selectedLower={selectedRepoLower}
      isSaved={isSaved}
      onOpenRepo={onOpenRepo}
      onToggleSaved={onToggleSaved}
      onClose={closeSimilar}
    />
  );

  if (isExpanded) {
    const expandedTheme =
      data?.themes.find((t) => t.key === state.theme) ??
      (data?.themes.length === 1 ? data.themes[0] : undefined);
    const loadingExpanded = q.isFetching && !expandedTheme;
    const ExpandedIcon = themeIcon(expandedTheme?.key ?? state.theme);

    return (
      <section className="discover" aria-busy={q.isFetching}>
        <div
          className="discover-expanded-head discover-shelf-band"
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
              <ExpandedIcon size={18} />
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

        {lensBar}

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
                onFindSimilar={findSimilar}
              />
            ))}
          </div>
        ) : (
          !q.error && (
            <div className="discover-empty">
              <div className="empty-icon">
                <IconCompass size={24} />
              </div>
              <div>No repositories found for this theme{lensActive ? " with these lenses" : ""}.</div>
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
        {similarSheet}
      </section>
    );
  }

  const loadingInitial = q.isFetching && !data;
  const nicheList = niches.data ?? [];
  const savedShelf = becauseSaved.data;
  const recentList = recent.data ?? [];

  return (
    <section className="discover" aria-busy={q.isFetching}>
      <header className="discover-hero">
        <div className="discover-hero-copy">
          <h2 className="discover-hero-kicker">
            <IconCompass size={20} />
            Discover
          </h2>
          <p className="discover-hero-text">
            {totalRepos != null
              ? `Curated picks across ${totalRepos.toLocaleString()} open-source repositories.`
              : "Curated picks across the catalog."}
          </p>
        </div>

        <div className="discover-hero-actions">
          {waitLabel && (
            <span className="discover-wait muted small" role="status">
              <IconLoader size={12} />
              <span>{waitLabel}</span>
            </span>
          )}
          {!reducedMotion && (
            <button
              type="button"
              className="btn"
              aria-pressed={!motionOn}
              title={motionOn ? "Pause shelf motion" : "Resume shelf motion"}
              onClick={toggleMotion}
            >
              {motionOn ? <IconPause size={14} /> : <IconPlay size={14} />}
              <span>{motionOn ? "Pause motion" : "Play motion"}</span>
            </button>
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

      <div className="discover-profile-bar" role="radiogroup" aria-label="Discover profile">
        {PROFILES.map((p) => {
          const on = p.id === profile.id;
          return (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={on}
              className={`discover-profile-btn${on ? " active" : ""}`}
              title={p.blurb}
              onClick={() => selectProfile(p.id)}
            >
              <p.Icon size={16} />
              <span className="discover-profile-label">{p.label}</span>
              <span className="discover-profile-blurb">{p.blurb}</span>
            </button>
          );
        })}
      </div>

      {lensBar}

      {errorBanner}

      {nicheList.length > 0 && (
        <div className="discover-niches" role="group" aria-label="Breakout niches this week">
          <span className="discover-niches-label">
            <IconTrendingUp size={16} />
            <span>Breakout niches</span>
          </span>
          <div className="discover-niches-strip">
            {nicheList.map((n) => (
              <button
                key={n.topic}
                type="button"
                className="discover-niche"
                title={`${n.repos} repos, median +${n.median_gain}/7d${n.top_repo ? `, top: ${n.top_repo}` : ""}`}
                onClick={() => openNiche(n)}
              >
                <span className="discover-niche-topic">#{n.topic}</span>
                <span className="discover-niche-gain">+{fmtStars(n.gain_7d)} / 7d</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {!loadingInitial && spotlights.length > 0 && (
        <SpotlightCard
          key={`${seed}-${profile.id}-${lensKey}`}
          picks={spotlights}
          savedSet={savedSet}
          autoRotate={motionOn && !reducedMotion && !overlayOpen && !state.repo && similarFor === null}
          onOpenRepo={onOpenRepo}
          onToggleSaved={onToggleSaved}
          onOpenTheme={(themeKey) => onChange({ theme: themeKey }, false)}
          onOpenTopic={openTopic}
        />
      )}

      {!loadingInitial && shelves.length > 0 && (
        <nav className="discover-jump-bar" aria-label="Jump to theme">
          {shelves.map((shelf) => {
            const ShelfIcon = themeIcon(shelf.key);
            const active = activeJumpKey === shelf.key;
            return (
              <button
                key={shelf.key}
                type="button"
                className={`discover-jump-pill${active ? " active" : ""}`}
                aria-current={active ? "true" : undefined}
                onClick={() => handleJumpToTheme(shelf.key)}
              >
                <ShelfIcon size={16} />
                <span>{shelf.title}</span>
              </button>
            );
          })}
        </nav>
      )}

      {savedShelf && savedShelf.repos.length > 0 && (
        <div className="discover-shelves">
          <PersonalShelf
            title="Because you saved…"
            blurb={`Similar to ${savedShelf.sources.join(", ")}`}
            icon={<IconBookmark size={18} />}
            repos={savedShelf.repos}
            rowIndex={0}
            paused={railsPaused}
            nativeRail={nativeRail}
            selectedLower={selectedRepoLower}
            isSaved={isSaved}
            onOpenRepo={onOpenRepo}
            onToggleSaved={onToggleSaved}
            onFindSimilar={findSimilar}
          />
        </div>
      )}

      {loadingInitial ? (
        <div className="discover-shelves">
          {Array.from({ length: SKELETON_SHELF_COUNT }).map((_, shelfIdx) => (
            <div
              key={shelfIdx}
              className="discover-shelf discover-shelf-skeleton"
              aria-hidden="true"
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
          {shelves.map((shelf, shelfIdx) => {
            const busy = Boolean(shelfBusy[shelf.key]);
            const err = shelfError[shelf.key];
            const ShelfIcon = themeIcon(shelf.key);
            return (
              <section
                key={shelf.key}
                ref={(el) => {
                  shelfRefs.current[shelf.key] = el;
                }}
                data-theme-key={shelf.key}
                className="discover-shelf"
                aria-label={shelf.title}
              >
                <div className="discover-shelf-head discover-shelf-band">
                  <span className="discover-shelf-icon" aria-hidden="true">
                    <ShelfIcon size={18} />
                  </span>
                  <div className="discover-shelf-meta">
                    <div className="discover-shelf-title-row">
                      <h2 className="discover-shelf-title" title={shelf.blurb || undefined}>{shelf.title}</h2>
                      <span className="discover-count" title={`${shelf.total.toLocaleString()} repositories`}>
                        {shelf.total.toLocaleString()}
                      </span>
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
                      title={`View all ${shelf.title}`}
                      onClick={() => onChange({ theme: shelf.key }, false)}
                    >
                      <span>See all</span>
                      <IconChevronRight size={12} />
                    </button>
                  </div>
                </div>

                {err && (
                  <div className="discover-inline-error" role="alert">
                    {err}
                  </div>
                )}

                <DiscoverRail
                  label={shelf.title}
                  stale={busy}
                  rowIndex={shelfIdx}
                  paused={railsPaused}
                  itemCount={Math.min(shelf.items.length, SHELF_CARD_COUNT)}
                  nativeRail={nativeRail}
                >
                  {shelf.items.slice(0, SHELF_CARD_COUNT).map((repo) => (
                    <PosterCard
                      key={repo.ghr_id}
                      repo={repo}
                      selected={selectedRepoLower === repo.full_name.toLowerCase()}
                      saved={isSaved(repo.full_name)}
                      onOpenRepo={onOpenRepo}
                      onToggleSaved={onToggleSaved}
                      onFindSimilar={findSimilar}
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
            <div>
              {lensActive ? "No shelves match these lenses." : "No themed shelves are available yet."}
            </div>
            {lensActive ? (
              <button type="button" className="btn" onClick={resetLenses}>
                <IconReset size={14} />
                <span>Reset lenses</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn"
                onClick={() => onChange({ view: "list", theme: "" })}
              >
                <span>Browse all</span>
                <IconChevronRight size={14} />
              </button>
            )}
          </div>
        )
      )}

      {recentList.length > 0 && (
        <div className="discover-shelves">
          <PersonalShelf
            title="Recently viewed"
            icon={<IconHistory size={18} />}
            repos={recentList}
            rowIndex={1}
            paused={railsPaused}
            nativeRail={nativeRail}
            selectedLower={selectedRepoLower}
            isSaved={isSaved}
            onOpenRepo={onOpenRepo}
            onToggleSaved={onToggleSaved}
            onFindSimilar={findSimilar}
            action={
              onClearRecent && (
                <button type="button" className="btn discover-shelf-btn" onClick={onClearRecent}>
                  <IconX size={12} />
                  <span>Clear</span>
                </button>
              )
            }
          />
        </div>
      )}
      {similarSheet}
    </section>
  );
}
