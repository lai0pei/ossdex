import type { ComponentType } from "react";
import type { Repo } from "./types";
import { agoWithDate } from "./ago";
import {
  IconBrain,
  IconCandles,
  IconChat,
  IconCoin,
  IconCompass,
  IconDice,
  IconDoorOpen,
  IconFlame,
  IconGem,
  IconLock,
  IconRobot,
  IconScale,
  IconServer,
  IconShieldCheck,
  IconSprout,
  IconTerminal,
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
};

const DEFAULT_THEME_VISUAL: ThemeVisual = {
  Icon: IconCompass,
  accent: "var(--accent)",
};

/** Returns the icon component and accent color for a discover theme key. */
export function themeVisual(key: string): ThemeVisual {
  return THEME_VISUALS[key] ?? DEFAULT_THEME_VISUAL;
}

/** Renders a normalized background sparkline wave; returns null for flat or short series. */
export function CardWave({ points }: { points: number[] | undefined }) {
  if (!points || points.length < 2) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) return null;

  const span = max - min;
  const lastIdx = points.length - 1;
  const coords = points.map((v, i) => {
    const x = ((i / lastIdx) * 100).toFixed(1);
    const y = (28 - ((v - min) / span) * 24).toFixed(1);
    return `${x} ${y}`;
  });
  const linePath = `M ${coords.join(" L ")}`;
  const areaPath = `${linePath} L 100 30 L 0 30 Z`;

  return (
    <svg
      className="poster-wave"
      viewBox="0 0 100 30"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={areaPath} fill="currentColor" fillOpacity={0.15} />
      <path
        d={linePath}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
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
