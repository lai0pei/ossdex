import "./poster.css";
import { langColor } from "./ago";
import {
  ActivityDot,
  CardWave,
  LicenseMark,
  MoneyMark,
  ribbonFor,
  RibbonTag,
  starTier,
} from "./discoverBadges";
import { IconBookmark, IconStar } from "./icons";
import { DetailsButton, fmtStars, OwnerAvatar } from "./RepoList";
import type { Repo } from "./types";

function RepoName({ fullName }: { fullName: string }) {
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
export function PosterCard({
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
  const owner = repo.full_name.split("/")[0] || "";
  const ghUrl = repo.url || `https://github.com/${repo.full_name}`;
  const ribbon = ribbonFor(repo);
  const tier = starTier(repo.stars);

  return (
    <article
      className={`poster-card${selected ? " active" : ""}`}
      role="button"
      tabIndex={0}
      title={repo.description ?? undefined}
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
      <div className="poster-wave-wrap" aria-hidden="true">
        <CardWave points={repo.sparkline} />
      </div>

      <div className="poster-top">
        <RibbonTag kind={ribbon} repo={repo} />
        <div className={`poster-actions${saved ? " saved" : ""}`}>
          <DetailsButton
            fullName={repo.full_name}
            onOpen={() => onOpenRepo(repo.full_name)}
            compact
          />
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
            <IconBookmark size={14} filled={saved} />
          </button>
        </div>
      </div>

      <div className="poster-head">
        <OwnerAvatar owner={owner} size={36} />
        <a
          className="poster-name"
          href={ghUrl}
          target="_blank"
          rel="noreferrer"
          title={repo.full_name}
          onClick={(e) => e.stopPropagation()}
        >
          <RepoName fullName={repo.full_name} />
        </a>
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
            <IconStar size={12} filled />
            <span>{fmtStars(repo.stars)}</span>
          </span>

          {repo.gain_7d != null && repo.gain_7d > 0 && (
            <span className="poster-gain" title={`+${repo.gain_7d.toLocaleString()} stars in 7 days`}>
              +{fmtStars(repo.gain_7d)}
            </span>
          )}

          {repo.language && (
            <span className="poster-lang" title={repo.language}>
              <span
                className="poster-lang-dot"
                style={{ backgroundColor: langColor(repo.language) }}
                aria-hidden="true"
              />
              <span className="poster-lang-name">{repo.language}</span>
            </span>
          )}
        </div>

        <div className="poster-meta-right">
          <ActivityDot pushedAt={repo.pushed_at} />
          <LicenseMark kind={repo.license_kind} license={repo.license} />
          <MoneyMark signals={repo.money_signals} />
        </div>
      </div>
    </article>
  );
}

/** Loading placeholder matching the 196px editorial PosterCard dimensions. */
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
        <div className="skeleton-line w-70" />
      </div>
      <div className="skeleton-line poster-skel-wave" />
    </div>
  );
}
