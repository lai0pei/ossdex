import "./explore.css";
import { useEffect, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { agoWithDate } from "./ago";
import { fetchExploreListDetail, fetchExploreLists } from "./api";
import { SimilarSheet } from "./DiscoverView";
import { IconAward, IconChevronLeft, IconGitHub, IconSearch, IconTable } from "./icons";
import { PosterCard, PosterSkeleton } from "./PosterCard";
import { fmtStars, OwnerAvatar } from "./RepoList";
import type { ListState } from "./state";
import type { ExploreListCard, Repo } from "./types";

type ListSort = "repos" | "stars" | "gain_7d" | "pushed";
const SORTS: [ListSort, string][] = [
  ["repos", "Most curated repos"],
  ["stars", "List stars"],
  ["gain_7d", "Curated 7d gain"],
  ["pushed", "Recently updated"],
];

type InSort = "stars" | "gain_7d" | "pushed";
const IN_SORTS: [InSort, string][] = [
  ["stars", "Stars"],
  ["gain_7d", "Rising 7d"],
  ["pushed", "Recently pushed"],
];

interface Props {
  state: ListState;
  onChange: (patch: Partial<ListState>, resetPage?: boolean) => void;
  onOpenRepo: (fullName: string) => void;
  savedRepos: string[];
  onToggleSaved: (fullName: string) => void;
}

function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function ListCard({ card, onFocus }: { card: ExploreListCard; onFocus: (n: string) => void }) {
  const owner = card.full_name.split("/")[0] || "";
  return (
    <div
      className="explore-card explore-card--list"
      role="button"
      tabIndex={0}
      onClick={() => onFocus(card.full_name)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onFocus(card.full_name);
        }
      }}
    >
      <div className="explore-card-head">
        <OwnerAvatar owner={owner} size={32} />
        <span className="explore-card-title">{card.full_name}</span>
        <a
          href={`https://github.com/${card.full_name}`}
          target="_blank"
          rel="noreferrer"
          aria-label={`${card.full_name} on GitHub`}
          onClick={(e) => e.stopPropagation()}
        >
          <IconGitHub size={14} />
        </a>
      </div>
      {card.description && <p className="explore-card-desc">{card.description}</p>}
      <div className="explore-card-meta">
        {card.list_stars != null && <span>★ {fmtStars(card.list_stars)}</span>}
        <span>{card.curated_repos.toLocaleString()} indexed repos</span>
        <span>{card.sections_count} chapters</span>
        <span>{Math.round(card.active_pct)}% active</span>
        {card.gain_7d > 0 && <span className="explore-gain">+{fmtStars(card.gain_7d)} 7d</span>}
      </div>
      {card.top_sections.length > 0 && (
        <div className="explore-chips">
          {card.top_sections.slice(0, 4).map((s) => (
            <span key={s.name} className="explore-chip">{s.name}<small>{s.count}</small></span>
          ))}
        </div>
      )}
      <div className="explore-avatars">
        {card.sample_repos.slice(0, 5).map((r) => (
          <OwnerAvatar key={r.full_name} owner={r.full_name.split("/")[0] || ""} size={22} />
        ))}
      </div>
    </div>
  );
}

function Directory({ onChange }: Props) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<ListSort>("repos");
  const q = useDebounced(search);
  const query = useQuery({
    queryKey: ["explore", "lists", q, sort],
    queryFn: ({ signal }) => fetchExploreLists({ q, sort, limit: 60 }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const items = query.data ?? [];
  return (
    <div className="explore">
      <header className="explore-hero explore-hero--list">
        <h1><IconAward size={18} /> Curated lists</h1>
        <p>
          Awesome lists are hand-curated by the community. ossdex indexes the repos they link to,
          so you can read each list by chapter with live stars and growth.
        </p>
        <div className="explore-hero-row">
          <label className="explore-search">
            <IconSearch size={14} />
            <input
              type="search"
              placeholder="Search lists"
              aria-label="Search lists"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <div className="explore-seg" role="group" aria-label="Sort lists">
            {SORTS.map(([v, label]) => (
              <button type="button" key={v} aria-pressed={sort === v} onClick={() => setSort(v)}>{label}</button>
            ))}
          </div>
        </div>
      </header>
      {query.error && !query.data ? (
        <div className="error-banner" role="alert">Could not load lists: {query.error.message}</div>
      ) : query.isLoading ? (
        <div className="explore-grid" aria-busy="true">
          {Array.from({ length: 9 }, (_, i) => <div key={i} className="explore-skeleton" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="explore-empty">No lists match.</div>
      ) : (
        <div className="explore-grid">
          {items.map((c) => <ListCard key={c.full_name} card={c} onFocus={(n) => onChange({ focus: n }, false)} />)}
        </div>
      )}
    </div>
  );
}

function Reader({ state, onChange, onOpenRepo, savedRepos, onToggleSaved }: Props) {
  const name = state.focus;
  const [section, setSection] = useState<string | null>(null);
  const [sort, setSort] = useState<InSort>("stars");
  const [search, setSearch] = useState("");
  const [similar, setSimilar] = useState<Repo | null>(null);
  useEffect(() => {
    setSection(null);
    setSearch("");
  }, [name]);
  const query = useQuery({
    queryKey: ["explore", "list", name],
    queryFn: ({ signal }) => fetchExploreListDetail(name, signal),
    staleTime: 60_000,
  });
  const d = query.data;
  const saved = new Set(savedRepos.map((r) => r.toLowerCase()));
  const selected = state.repo.toLowerCase();
  const needle = search.trim().toLowerCase();

  const shown = useMemo(() => {
    let rows = (d?.repos ?? []).filter(
      (r) =>
        (section === null || r.list_section === section) &&
        (!needle || r.full_name.toLowerCase().includes(needle) || (r.description ?? "").toLowerCase().includes(needle)),
    );
    const key = (r: Repo): number => {
      if (sort === "gain_7d") return r.gain_7d ?? 0;
      if (sort === "pushed") return r.pushed_at ? Date.parse(r.pushed_at) || 0 : 0;
      return r.stars ?? 0;
    };
    rows = [...rows].sort((a, b) => key(b) - key(a));
    return rows;
  }, [d, section, needle, sort]);

  const owner = name.split("/")[0] || "";
  const total = d?.repos.length ?? 0;

  return (
    <div className="explore">
      <header className="explore-hero explore-hero--list">
        <button type="button" className="btn explore-back" onClick={() => onChange({ focus: "" }, false)}>
          <IconChevronLeft size={13} /> All lists
        </button>
        <div className="explore-hero-row">
          <OwnerAvatar owner={owner} size={40} />
          <h1>{name}</h1>
          <a className="btn" href={`https://github.com/${name}`} target="_blank" rel="noreferrer">
            <IconGitHub size={13} /> GitHub
          </a>
          <span className="explore-spacer" />
          <button
            type="button"
            className="btn"
            onClick={() => onChange({ view: "list", in_lists: [name], focus: "" })}
          >
            <IconTable size={13} /> Filter in Table →
          </button>
        </div>
        {d?.description && <p>{d.description}</p>}
        <div className="explore-stats">
          {d?.list_stars != null && <span><b>★ {fmtStars(d.list_stars)}</b>list stars</span>}
          <span><b>{total.toLocaleString()}</b>indexed repos</span>
          <span><b>{d?.sections.length ?? 0}</b>chapters</span>
          {d?.pushed_at && <span><b>{agoWithDate(d.pushed_at)}</b>updated</span>}
        </div>
        <div className="explore-hero-row">
          <label className="explore-search">
            <IconSearch size={14} />
            <input
              type="search"
              placeholder="Search within this list"
              aria-label="Search within list"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <div className="explore-seg" role="group" aria-label="Sort repos">
            {IN_SORTS.map(([v, label]) => (
              <button type="button" key={v} aria-pressed={sort === v} onClick={() => setSort(v)}>{label}</button>
            ))}
          </div>
        </div>
      </header>
      {d && d.sections.length > 0 && (
        <nav className="explore-rail" aria-label="Chapters">
          <button type="button" className="explore-chip" aria-pressed={section === null} onClick={() => setSection(null)}>
            All<small>{total}</small>
          </button>
          {d.sections.map((s) => (
            <button
              type="button"
              key={s.name}
              className="explore-chip"
              aria-pressed={section === s.name}
              onClick={() => setSection(s.name)}
            >
              {s.name}<small>{s.count}</small>
            </button>
          ))}
        </nav>
      )}
      {query.error ? (
        <div className="error-banner" role="alert">Could not load list: {query.error.message}</div>
      ) : query.isLoading ? (
        <div className="explore-posters" aria-busy="true">
          {Array.from({ length: 8 }, (_, i) => <PosterSkeleton key={i} />)}
        </div>
      ) : shown.length === 0 ? (
        <div className="explore-empty">No repositories match.</div>
      ) : (
        <div className="explore-posters">
          {shown.map((r) => (
            <div key={r.ghr_id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {section === null && r.list_section && <span className="explore-section-tag">{r.list_section}</span>}
              <PosterCard
                repo={r}
                selected={selected === r.full_name.toLowerCase()}
                saved={saved.has(r.full_name.toLowerCase())}
                onOpenRepo={onOpenRepo}
                onToggleSaved={onToggleSaved}
                onFindSimilar={setSimilar}
              />
            </div>
          ))}
        </div>
      )}
      {similar && (
        <SimilarSheet
          repo={similar}
          selectedLower={selected}
          isSaved={(n) => saved.has(n.toLowerCase())}
          onOpenRepo={onOpenRepo}
          onToggleSaved={onToggleSaved}
          onClose={() => setSimilar(null)}
        />
      )}
    </div>
  );
}

export function ListsView(props: Props) {
  return props.state.focus ? <Reader {...props} /> : <Directory {...props} />;
}

export default ListsView;
