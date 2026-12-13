import { useState } from "react";
import "./trending.css";
import { langColor } from "./ago";
import {
  ActivityDot,
  AwesomeMark,
  CardWave,
  LicenseMark,
  MoneyMark,
  PaperMark,
  ribbonFor,
  RibbonTag,
  starTier,
} from "./discoverBadges";
import {
  IconBookmark,
  IconExternal,
  IconFork,
  IconGlobe,
  IconRepo,
  IconSimilar,
  IconStar,
} from "./icons";
import { DetailsButton, fmtStars, OwnerAvatar } from "./RepoList";
import type { TrendingDev, TrendingRepo, TrendingSince } from "./types";

const PERIOD_LABEL: Record<TrendingSince, string> = {
  daily: "today",
  weekly: "week",
  monthly: "month",
};

const PERIOD_MEASURED: Record<TrendingSince, string> = {
  daily: "the last day",
  weekly: "the last 7 days",
  monthly: "the last 30 days",
};

function openExternal(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

function RankPill({ rank }: { rank: number }) {
  const cls = rank <= 3 ? `rank-${rank}` : "rank-n";
  return (
    <span className={`trending-rank ${cls}`} aria-label={`Rank ${rank}`}>
      #{rank}
    </span>
  );
}

export function TrendingRepoCard({
  item,
  rank,
  podium,
  isSaved,
  onOpenRepo,
  onToggleSave,
  onFindSimilar,
  onLanguage,
  period,
}: {
  item: TrendingRepo;
  rank: number;
  podium?: boolean;
  isSaved: boolean;
  onOpenRepo: (fullName: string) => void;
  onToggleSave: (fullName: string) => void;
  onFindSimilar: (fullName: string) => void;
  onLanguage: (lang: string) => void;
  period: TrendingSince;
}) {
  const slash = item.full_name.indexOf("/");
  const owner = slash === -1 ? "" : item.full_name.slice(0, slash);
  const slug = slash === -1 ? item.full_name : item.full_name.slice(slash + 1);
  const ghUrl = item.url || `https://github.com/${item.full_name}`;
  const indexed = item.indexed;
  const isOssdex = item.source === "ossdex";
  const ribbonRaw = indexed ? ribbonFor(item) : null;
  const ribbon = ribbonRaw === "hot" ? null : ribbonRaw;
  const liveUrl = item.homepage && /^https?:\/\//i.test(item.homepage) ? item.homepage : null;
  const tier = starTier(item.stars);
  const avatar = podium ? 44 : 38;
  const builtBy = item.built_by.slice(0, 5);

  const open = () => (indexed ? onOpenRepo(item.full_name) : openExternal(ghUrl));
  const gainTitle =
    item.stars_gained != null
      ? isOssdex
        ? `${item.stars_gained.toLocaleString()} stars in ${PERIOD_MEASURED[period]} (measured from ossdex snapshots)`
        : `${item.stars_gained.toLocaleString()} stars ${period === "daily" ? "today" : `this ${PERIOD_LABEL[period]}`} (GitHub Trending)`
      : undefined;

  return (
    <article
      className={`trending-card${podium ? " podium" : ""}${indexed ? "" : " external"}`}
      role="button"
      tabIndex={0}
      title={item.description ?? undefined}
      aria-label={indexed ? `Open ${item.full_name}` : `Open ${item.full_name} on GitHub`}
      onClick={open}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      }}
    >
      {indexed && <CardWave points={item.sparkline} />}
      <div className="trending-card-top">
        <div className="trending-card-status">
          <RankPill rank={rank} />
          {isOssdex && <span className="trending-pill ossdex">ossdex</span>}
          {ribbon && <RibbonTag kind={ribbon} repo={item} />}
          {!indexed && (
            <span className="trending-pill github">
              <IconExternal size={10} /> GitHub
            </span>
          )}
        </div>
        <div className={`trending-card-actions${isSaved ? " saved" : ""}`}>
          {indexed ? (
            <>
              <button
                type="button"
                className="gh-ext-link"
                title="Similar repos"
                aria-label={`Find repos similar to ${item.full_name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onFindSimilar(item.full_name);
                }}
              >
                <IconSimilar size={14} />
              </button>
              {liveUrl && (
                <a
                  className="gh-ext-link"
                  href={liveUrl}
                  target="_blank"
                  rel="noreferrer"
                  title="Live site / demo"
                  aria-label={`Open live site for ${item.full_name}`}
                  onClick={(e) => e.stopPropagation()}
                >
                  <IconGlobe size={14} />
                </a>
              )}
              <DetailsButton fullName={item.full_name} onOpen={() => onOpenRepo(item.full_name)} compact />
              <button
                type="button"
                className={`gh-ext-link bookmark-btn${isSaved ? " saved" : ""}`}
                title={isSaved ? "Remove from saved" : "Save repository"}
                aria-label={isSaved ? `Unsave ${item.full_name}` : `Save ${item.full_name}`}
                aria-pressed={isSaved}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSave(item.full_name);
                }}
              >
                <IconBookmark size={14} filled={isSaved} />
              </button>
            </>
          ) : (
            <a
              className="gh-ext-link"
              href={ghUrl}
              target="_blank"
              rel="noreferrer"
              title="Open on GitHub"
              aria-label={`Open ${item.full_name} on GitHub`}
              onClick={(e) => e.stopPropagation()}
            >
              <IconExternal size={14} />
            </a>
          )}
        </div>
      </div>

      <div className="trending-card-head">
        <OwnerAvatar owner={owner} size={avatar} />
        <a
          className="trending-card-name"
          href={ghUrl}
          target="_blank"
          rel="noreferrer"
          title={item.full_name}
          onClick={(e) => e.stopPropagation()}
        >
          {owner && <span className="trending-card-owner">{owner} / </span>}
          <span className="trending-card-slug">{slug}</span>
        </a>
      </div>

      <p className={`trending-card-desc${item.description ? "" : " empty"}`}>
        {item.description || "No description provided."}
      </p>

      {builtBy.length > 0 && (
        <div className="trending-built-by" title={`Built by ${item.built_by.map((l) => `@${l}`).join(", ")}`}>
          <span className="trending-built-by-label">Built by</span>
          <span className="built-by-stack">
            {builtBy.map((login) => (
              <OwnerAvatar key={login} owner={login} size={20} />
            ))}
          </span>
        </div>
      )}

      <div className="trending-card-meta">
        <div className="trending-card-meta-left">
          {item.stars_gained != null && (
            <span className="trending-gain" title={gainTitle}>
              +{fmtStars(item.stars_gained)} <IconStar size={11} filled /> {PERIOD_LABEL[period]}
            </span>
          )}
          <span
            className={`poster-star tier-${tier}`}
            title={item.stars != null ? `${item.stars.toLocaleString()} stars` : undefined}
          >
            <IconStar size={12} filled />
            <span>{fmtStars(item.stars)}</span>
          </span>
          {item.forks != null && (
            <span className="trending-forks" title={`${item.forks.toLocaleString()} forks`}>
              <IconFork size={12} />
              <span>{fmtStars(item.forks)}</span>
            </span>
          )}
          {item.language && (
            <button
              type="button"
              className="trending-lang"
              title={`Show ${item.language} repos`}
              onClick={(e) => {
                e.stopPropagation();
                onLanguage(item.language!);
              }}
            >
              <span
                className="poster-lang-dot"
                style={{ backgroundColor: langColor(item.language) }}
                aria-hidden="true"
              />
              <span>{item.language}</span>
            </button>
          )}
        </div>
        {indexed && (
          <div className="trending-card-meta-right">
            <ActivityDot pushedAt={item.pushed_at} />
            <AwesomeMark count={item.lists_count} />
            <PaperMark count={item.papers_count} />
            <LicenseMark kind={item.license_kind} license={item.license} />
            <MoneyMark signals={item.money_signals} />
          </div>
        )}
      </div>
    </article>
  );
}

function DevAvatar({ url, login }: { url: string | null; login: string }) {
  const [failed, setFailed] = useState(false);
  const src = url || `https://github.com/${encodeURIComponent(login)}.png?size=104`;
  if (failed) {
    return (
      <span className="avatar-fallback trending-dev-avatar" style={{ width: 52, height: 52 }}>
        <IconRepo size={26} />
      </span>
    );
  }
  return (
    <img
      className="owner-avatar trending-dev-avatar"
      src={src}
      alt=""
      width={52}
      height={52}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

export function TrendingDevCard({
  dev,
  rank,
  onOpenRepo,
}: {
  dev: TrendingDev;
  rank: number;
  onOpenRepo: (fullName: string) => void;
}) {
  const display = dev.name && dev.name !== dev.login ? dev.name : dev.login;
  const repo = dev.popular_repo;
  const repoUrl = repo ? `https://github.com/${repo}` : null;
  const openRepo = () => {
    if (!repo) return;
    if (dev.popular_repo_indexed) onOpenRepo(repo);
    else openExternal(repoUrl!);
  };

  return (
    <article className="trending-dev-card">
      <div className="trending-card-top">
        <RankPill rank={rank} />
        <a
          className="gh-ext-link trending-dev-ext"
          href={dev.url}
          target="_blank"
          rel="noreferrer"
          title={`Open @${dev.login} on GitHub`}
          aria-label={`Open @${dev.login} on GitHub`}
        >
          <span>@{dev.login}</span>
          <IconExternal size={13} />
        </a>
      </div>

      <div className="trending-dev-head">
        <DevAvatar url={dev.avatar_url} login={dev.login} />
        <div className="trending-dev-id">
          <a className="trending-dev-name" href={dev.url} target="_blank" rel="noreferrer">
            {display}
          </a>
          <span className="trending-dev-login">@{dev.login}</span>
        </div>
      </div>

      {repo ? (
        <div
          className="trending-dev-repo-box"
          role="button"
          tabIndex={0}
          aria-label={dev.popular_repo_indexed ? `Open ${repo}` : `Open ${repo} on GitHub`}
          onClick={openRepo}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openRepo();
            }
          }}
        >
          <span className="trending-dev-repo-label">Popular repository</span>
          <span className="trending-dev-repo-title">
            <IconRepo size={13} />
            <span className="trending-dev-repo-name">{repo}</span>
            {dev.popular_repo_indexed && <span className="trending-pill indexed">Indexed</span>}
          </span>
          {dev.popular_repo_desc && <p className="trending-dev-repo-desc">{dev.popular_repo_desc}</p>}
        </div>
      ) : (
        <div className="trending-dev-repo-box empty">No popular repository listed.</div>
      )}
    </article>
  );
}

export function TrendingRepoSkeleton({ podium }: { podium?: boolean }) {
  return (
    <div className={`trending-card trending-skeleton${podium ? " podium" : ""}`} aria-hidden="true">
      <div className="skeleton-line w-30" />
      <div className="trending-skel-head">
        <div className="skeleton-line trending-skel-avatar" />
        <div className="trending-skel-lines">
          <div className="skeleton-line w-70" />
          <div className="skeleton-line w-40" />
        </div>
      </div>
      <div className="trending-skel-body">
        <div className="skeleton-line w-85" />
        <div className="skeleton-line w-70" />
        <div className="skeleton-line w-40" />
      </div>
      <div className="skeleton-line w-40" />
    </div>
  );
}

export function TrendingDevSkeleton() {
  return (
    <div className="trending-dev-card trending-skeleton" aria-hidden="true">
      <div className="skeleton-line w-30" />
      <div className="trending-skel-head">
        <div className="skeleton-line trending-skel-avatar dev" />
        <div className="trending-skel-lines">
          <div className="skeleton-line w-70" />
          <div className="skeleton-line w-40" />
        </div>
      </div>
      <div className="skeleton-line trending-skel-box" />
    </div>
  );
}
