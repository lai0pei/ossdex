import type { ComponentType } from "react";
import type { Repo } from "./types";
import { agoWithDate } from "./ago";
import {
  IconAward,
  IconBrain,
  IconCandles,
  IconChat,
  IconCoin,
  IconCompass,
  IconDatabase,
  IconDice,
  IconDoorOpen,
  IconFlame,
  IconFlask,
  IconGem,
  IconGraduationCap,
  IconLayers,
  IconLayout,
  IconLock,
  IconRobot,
  IconScale,
  IconServer,
  IconShieldCheck,
  IconSprout,
  IconTerminal,
  IconTrendingUp,
} from "./icons";
import "./discoverBadges.css";

const DAY_MS = 86_400_000;

const EARNS_SIGNALS = new Set([
  "hosted_cloud",
  "pricing",
  "enterprise",
  "support_consulting",
]);

const MONEY_SIGNAL_LABELS: Record<string, string> = {
  hosted_cloud: "Hosted cloud",
  pricing: "Pricing",
  enterprise: "Enterprise",
  support_consulting: "Support",
  sponsors: "Sponsors",
};

const COPYLEFT_KINDS = new Set([
  "weak_copyleft",
  "copyleft",
  "network_copyleft",
]);

function formatMoneySignals(signals: string[]): string {
  return signals
    .map((s) => MONEY_SIGNAL_LABELS[s] ?? s.replace(/_/g, " "))
    .join(", ");
}

export type Ribbon = "hot" | "new" | "earns" | null;

/** Determines the highest-priority corner ribbon for a repository (hot > new > earns). */
export function ribbonFor(r: Repo, now = Date.now()): Ribbon {
  if (
    r.gain_7d != null &&
    r.gain_7d > 0 &&
    (r.gain_7d >= 200 || (r.stars != null && r.stars > 0 && r.gain_7d >= r.stars * 0.01))
  ) {
    return "hot";
  }
  if (r.created_at) {
    const createdMs = Date.parse(r.created_at);
    if (Number.isFinite(createdMs) && now - createdMs <= 365 * DAY_MS) {
      return "new";
    }
  }
  if (r.money_signals?.some((s) => EARNS_SIGNALS.has(s))) {
    return "earns";
  }
  return null;
}

export type StarTier = 1 | 2 | 3;

/** Maps star count to visual tier: <5k -> 1, 5k-49,999 -> 2, >=50k -> 3, null -> 1. */
export function starTier(stars: number | null): StarTier {
  if (stars == null || stars < 5000) return 1;
  if (stars < 50_000) return 2;
  return 3;
}

export type Activity = "active" | "slowing" | "stale";

/** Classifies repository recency based on last push timestamp. */
export function activityOf(pushed_at: string | null, now = Date.now()): Activity {
  if (!pushed_at) return "stale";
  const pushedMs = Date.parse(pushed_at);
  if (!Number.isFinite(pushedMs)) return "stale";
  const ageMs = now - pushedMs;
  if (ageMs <= 30 * DAY_MS) return "active";
  if (ageMs <= 365 * DAY_MS) return "slowing";
  return "stale";
}

export interface ThemeVisual {
  Icon: ComponentType<{ size?: number }>;
  accent: string;
}

const THEME_VISUALS: Record<string, ThemeVisual> = {
  open: { Icon: IconDoorOpen, accent: "#0ea5e9" },
  alternatives: { Icon: IconServer, accent: "#14b8a6" },
  llm: { Icon: IconChat, accent: "#8b5cf6" },
  agents: { Icon: IconRobot, accent: "#6366f1" },
  money: { Icon: IconCoin, accent: "#16a34a" },
  finance: { Icon: IconCandles, accent: "#ca8a04" },
  ml: { Icon: IconBrain, accent: "#ec4899" },
  devtools: { Icon: IconTerminal, accent: "#64748b" },
  security: { Icon: IconLock, accent: "#dc2626" },
  gems: { Icon: IconGem, accent: "#06b6d4" },
  new: { Icon: IconSprout, accent: "#22c55e" },
  random: { Icon: IconDice, accent: "#f97316" },
  rising: { Icon: IconTrendingUp, accent: "#f43f5e" },
  starters: { Icon: IconLayers, accent: "#0d9488" },
  papers: { Icon: IconFlask, accent: "#a855f7" },
  infra: { Icon: IconDatabase, accent: "#3b82f6" },
  frontend: { Icon: IconLayout, accent: "#d946ef" },
  curated: { Icon: IconAward, accent: "#eab308" },
  learning: { Icon: IconGraduationCap, accent: "#10b981" },
};

const DEFAULT_THEME_VISUAL: ThemeVisual = {
  Icon: IconCompass,
  accent: "var(--accent)",
};

/** Returns the icon component and accent color for a discover theme key. */
export function themeVisual(key: string): ThemeVisual {
  return THEME_VISUALS[key] ?? DEFAULT_THEME_VISUAL;
}

/** Displays a permissive or copyleft license icon mark. */
export function LicenseMark({
  kind,
  license,
}: {
  kind: string | null | undefined;
  license: string | null;
}) {
  if (kind === "permissive") {
    const label = license ? `${license} (permissive)` : "Permissive license";
    return (
      <span
        className="mark-license permissive"
        role="img"
        aria-label={label}
        title={label}
      >
        <IconShieldCheck size={13} />
      </span>
    );
  }
  if (kind && COPYLEFT_KINDS.has(kind)) {
    const label = license ? `${license} (copyleft)` : "Copyleft license";
    return (
      <span
        className="mark-license copyleft"
        role="img"
        aria-label={label}
        title={label}
      >
        <IconScale size={13} />
      </span>
    );
  }
  return null;
}

/** Displays a monetization signal mark when commercial or sponsorship signals are present. */
export function MoneyMark({ signals }: { signals: string[] | undefined }) {
  if (!signals || signals.length === 0) return null;
  const label = formatMoneySignals(signals);
  return (
    <span
      className="mark-money"
      role="img"
      aria-label={label}
      title={label}
    >
      <IconCoin size={13} />
    </span>
  );
}

/** Displays a corner ribbon badge for HOT, NEW, or EARNS repositories. */
export function RibbonTag({ kind, repo }: { kind: Ribbon; repo: Repo }) {
  if (!kind) return null;

  if (kind === "hot") {
    const label =
      repo.gain_7d != null
        ? `+${repo.gain_7d.toLocaleString()} stars this week`
        : "Trending this week";
    return (
      <span
        className="poster-ribbon hot"
        role="img"
        aria-label={label}
        title={label}
      >
        <IconFlame size={11} />
        <span>HOT</span>
      </span>
    );
  }

  if (kind === "new") {
    const label = repo.created_at
      ? `Created ${repo.created_at.slice(0, 10)}`
      : "New repository";
    return (
      <span
        className="poster-ribbon new"
        role="img"
        aria-label={label}
        title={label}
      >
        <IconSprout size={11} />
        <span>NEW</span>
      </span>
    );
  }

  const label = repo.money_signals?.length
    ? formatMoneySignals(repo.money_signals)
    : "Commercial signals";
  return (
    <span
      className="poster-ribbon earns"
      role="img"
      aria-label={label}
      title={label}
    >
      <IconCoin size={11} />
      <span>EARNS</span>
    </span>
  );
}

/** Displays a color-coded activity dot indicating how recently the repo was pushed. */
export function ActivityDot({ pushedAt }: { pushedAt: string | null }) {
  const status = activityOf(pushedAt);
  const label = pushedAt ? `Last push ${agoWithDate(pushedAt)}` : "Last push unknown";
  return (
    <span
      className={`activity-dot ${status}`}
      role="img"
      aria-label={label}
      title={label}
    />
  );
}

/** Normalized 14-day star-growth sparkline pinned to the bottom of a poster card. */
export function CardWave({ points }: { points: number[] | undefined }) {
  if (!points || points.length < 2) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  if (max === min) return null;
  const n = points.length;
  const coords = points.map((v, i) => {
    const x = (i / (n - 1)) * 100;
    const y = 25 - ((v - min) / (max - min)) * 22;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });
  const line = `M${coords.join(" L")}`;
  return (
    <svg
      className="card-wave"
      viewBox="0 0 100 28"
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      <path d={`${line} L100,28 L0,28 Z`} className="card-wave-fill" />
      <path d={line} className="card-wave-line" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** Mark shown when a repo is featured in Awesome lists. */
export function AwesomeMark({ count }: { count: number | undefined }) {
  if (!count || count <= 0) return null;
  const label = `Featured in ${count} Awesome list${count === 1 ? "" : "s"}`;
  return (
    <span className="mark-awesome" role="img" aria-label={label} title={label}>
      <IconAward size={13} />
      <span className="mark-count">{count}</span>
    </span>
  );
}

/** Mark shown when a repo's README links arXiv papers. */
export function PaperMark({ count }: { count: number | undefined }) {
  if (!count || count <= 0) return null;
  const label = `Links ${count} arXiv paper${count === 1 ? "" : "s"}`;
  return (
    <span className="mark-paper" role="img" aria-label={label} title={label}>
      <IconFlask size={13} />
      <span className="mark-count">{count}</span>
    </span>
  );
}
