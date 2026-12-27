import { memo } from "react";
import "./poster.css";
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
import { IconBookmark, IconExternal, IconGlobe, IconSimilar, IconStar } from "./icons";
import { DetailsButton, fmtStars, openExternal } from "./RepoList";
import type { Repo } from "./types";

export function RepoInitial({ fullName }: { fullName: string }) {
  const slug = fullName.slice(fullName.lastIndexOf("/") + 1);
  return <span className="repo-initial" aria-hidden="true">{slug.charAt(0).toUpperCase()}</span>;
}

export function RepoName({ fullName }: { fullName: string }) {
  const slash = fullName.indexOf("/");
  if (slash === -1) {
    return <span className="poster-slug">{fullName}</span>;
  }
  return (
    <>
      <span className="poster-owner">{fullName.slice(0, slash + 1)}</span>
      <span className="poster-slug">{fullName.slice(slash + 1)}</span>
    </>
  );
}

/** Visual editorial poster card for Discover rails and expanded theme grids. */
export const PosterCard = memo(function PosterCard({
  repo,
  selected,
  saved,
  onOpenRepo,
  onToggleSaved,
  onFindSimilar,
}: {
  repo: Repo;
  selected: boolean;
  saved: boolean;
  onOpenRepo: (fullName: string) => void;
  onToggleSaved: (fullName: string) => void;
  onFindSimilar?: (repo: Repo) => void;
}) {
  const ghUrl = repo.url || `https://github.com/${repo.full_name}`;
  const ribbon = ribbonFor(repo);
  const tier = starTier(repo.stars);
  const liveUrl = repo.homepage && /^https?:\/\//i.test(repo.homepage) ? repo.homepage : null;

  return (
    <article
      className={`poster-card${selected ? " active" : ""}`}
      role="button"
      tabIndex={0}
      title={repo.description ?? undefined}
      aria-label={`Open ${repo.full_name} on GitHub`}
      onClick={() => openExternal(ghUrl)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openExternal(ghUrl);
        }
      }}
    >
      <CardWave points={repo.sparkline} />
      <div className="poster-top">
        <RibbonTag kind={ribbon} repo={repo} />
        <div className={`poster-actions${saved ? " saved" : ""}`}>
          {onFindSimilar && (
            <button
              type="button"
              className="gh-ext-link poster-similar"
              title="Similar repos"
              aria-label={`Find repos similar to ${repo.full_name}`}
              onClick={(e) => {
                e.stopPropagation();
                onFindSimilar(repo);
              }}
            >
              <IconSimilar size={14} />
            </button>
          )}
          {liveUrl && (
            <a
              className="gh-ext-link poster-live"
              href={liveUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="Live site / demo"
              aria-label={`Open live site for ${repo.full_name}`}
              onClick={(e) => e.stopPropagation()}
            >
              <IconGlobe size={16} />
            </a>
          )}
          <DetailsButton
            fullName={repo.full_name}
            onOpen={() => onOpenRepo(repo.full_name)}
            compact
          />
          <a
            className="gh-ext-link poster-github"
            href={ghUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="View on GitHub"
            aria-label={`View ${repo.full_name} on GitHub`}
            onClick={(e) => e.stopPropagation()}
          >
            <IconExternal size={16} />
          </a>
          <button
            type="button"
            className={`gh-ext-link bookmark-btn poster-save${saved ? " saved" : ""}`}
            title={saved ? "Remove from saved" : "Save repository"}
            aria-label={saved ? `Unsave ${repo.full_name}` : `Save ${repo.full_name}`}
            aria-pressed={saved}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSaved(repo.full_name);
            }}
          >
            <IconBookmark size={16} filled={saved} />
          </button>
        </div>
      </div>

      <div className="poster-head">
        <RepoInitial fullName={repo.full_name} />
        <span className="poster-name" title={repo.full_name}>
          <RepoName fullName={repo.full_name} />
        </span>
      </div>

      <p className={`poster-summary${repo.description ? "" : " empty"}`}>
        {repo.description || "No description provided."}
      </p>

      <div className="poster-meta">
        <div className="poster-meta-left">
          <span
            className={`poster-star tier-${tier}`}
            title={repo.stars != null ? `${repo.stars.toLocaleString()} stars` : undefined}
          >
            <IconStar size={14} filled />
            <span>{fmtStars(repo.stars)}</span>
          </span>

          {repo.gain_7d != null && repo.gain_7d > 0 && (
            <span className="poster-gain" title={`+${repo.gain_7d.toLocaleString()} stars in 7 days`}>
              +{fmtStars(repo.gain_7d)} / 7d
            </span>
          )}

          {repo.language && (
            <span className="poster-lang" title={repo.language}>
              <span className="poster-lang-name">{repo.language}</span>
            </span>
          )}
        </div>

        <div className="poster-meta-right">
          <ActivityDot pushedAt={repo.pushed_at} />
          <AwesomeMark count={repo.lists_count} />
          <PaperMark count={repo.papers_count} />
          <LicenseMark kind={repo.license_kind} license={repo.license} />
          <MoneyMark signals={repo.money_signals} />
        </div>
      </div>
    </article>
  );
});

/** Loading placeholder matching the editorial PosterCard dimensions. */
export function PosterSkeleton() {
  return (
    <div className="poster-card poster-skeleton" aria-hidden="true">
      <div className="poster-skel-head">
        <div className="skeleton-line poster-skel-avatar" />
        <div className="poster-skel-lines">
          <div className="skeleton-line w-70" />
          <div className="skeleton-line w-40" />
        </div>
      </div>
      <div className="poster-skel-body">
        <div className="skeleton-line w-90" />
        <div className="skeleton-line w-85" />
        <div className="skeleton-line w-70" />
      </div>
      <div className="skeleton-line w-40 poster-skel-meta" />
    </div>
  );
}
