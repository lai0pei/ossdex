import { Fragment } from "react";
import { langColor } from "../ago";
import { IconChevronRight, IconStar } from "../icons";
import { fmtStars } from "../RepoList";
import type { ExploreLanguageCard, ExploreTopicCard } from "../types";

interface Props {
  card: ExploreLanguageCard | ExploreTopicCard;
  onFocus: (name: string) => void;
  onOpenRepo: (fullName: string) => void;
}

export default function DirectoryCard({ card, onFocus, onOpenRepo }: Props) {
  const language = "language" in card;
  const name = language ? card.language : card.topic;
  return (
    <article className="directory-card">
      <div className="directory-bar">
        <strong>{card.repos.toLocaleString()} {card.repos === 1 ? "repository" : "repositories"}</strong>
        <IconChevronRight size={15} />
      </div>
      <h2>
        <button type="button" onClick={() => onFocus(name)}>
          {language ? <span className="lang-dot" style={{ backgroundColor: langColor(name) }} /> : "#"}
          {name}
        </button>
      </h2>
      <p>
        {card.top_repos.slice(0, 3).map(({ full_name, stars }, i) => (
          <Fragment key={full_name}>
            {i > 0 && " · "}
            <button
              type="button"
              aria-label={`Open ${full_name}`}
              title={`${full_name} · ${fmtStars(stars)} stars`}
              onClick={() => onOpenRepo(full_name)}
            >
              {full_name.slice(full_name.lastIndexOf("/") + 1)}
            </button>
          </Fragment>
        ))}
      </p>
      <div className="directory-bar">
        <span title={`${card.total_stars.toLocaleString()} stars`}><IconStar size={15} />{fmtStars(card.total_stars)}</span>
        <span className="directory-gain">{card.gain_7d > 0 && "+"}{fmtStars(card.gain_7d)} / 7d</span>
      </div>
    </article>
  );
}
