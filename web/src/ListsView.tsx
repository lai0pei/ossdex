import "./explore.css";
import { useEffect, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { agoWithDate } from "./ago";
import { fetchExploreListDetail, fetchExploreLists } from "./api";
import { SimilarSheet } from "./DiscoverView";
import { IconAward, IconChevronLeft, IconChevronRight, IconGitHub, IconHash, IconSearch, IconStar } from "./icons";
import CollectionTools from "./paper/CollectionTools";
import { PosterCard, PosterSkeleton } from "./PosterCard";
import { fmtStars } from "./RepoList";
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
  const blurb = card.description || card.top_sections.slice(0, 3).map((x) => x.name).join(" · ");
  return (
    <article className="directory-card">
      <div className="directory-bar">
        <strong>
          {card.sections_count} {card.sections_count === 1 ? "chapter" : "chapters"} · {card.curated_repos.toLocaleString()} indexed
        </strong>
        <IconChevronRight size={15} />
      </div>
      <h2>
        <button type="button" onClick={() => onFocus(card.full_name)}>{card.full_name}</button>
      </h2>
      <p>{blurb}</p>
      <div className="directory-bar">
        <span title={card.list_stars != null ? `${card.list_stars.toLocaleString()} stars` : undefined}>
          <IconStar size={15} />{card.list_stars != null ? fmtStars(card.list_stars) : "—"}
        </span>
        <span className="directory-gain">{card.gain_7d > 0 && "+"}{fmtStars(card.gain_7d)} / 7d</span>
      </div>
    </article>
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
  });
  const items = query.data ?? [];
  return (
    <div className="paper-chapter">
      <header className="chapter-head">
        <h1><IconAward size={18} /> Curated lists</h1>
        <p>
          Awesome lists are hand-curated by the community. ossdex indexes the repos they link to,
          so you can read each list by chapter with live stars and growth.
        </p>
      </header>
      <div className="chapter-tools">
        <label className="chapter-search">
          <IconSearch size={16} />
          <input
            type="search"
            placeholder="Search lists"
            aria-label="Search lists"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <div className="chapter-switch" role="group" aria-label="Sort lists">
          {SORTS.map(([v, label]) => (
            <button type="button" key={v} aria-pressed={sort === v} onClick={() => setSort(v)}>{label}</button>
          ))}
        </div>
      </div>
      {items.length > 0 && <div className="chapter-count" role="status">{items.length} lists</div>}
      {query.error && !query.data ? (
        <div className="error-banner" role="alert">Could not load lists: {query.error.message}</div>
      ) : query.isLoading ? (
        <div className="directory-grid" aria-busy="true">
          {Array.from({ length: 9 }, (_, i) => <div key={i} className="explore-skeleton" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="explore-empty">No lists match.</div>
      ) : (
        <div className="directory-grid">
          {items.map((c) => <ListCard key={c.full_name} card={c} onFocus={(n) => onChange({ focus: n }, false)} />)}
        </div>
      )}
    </div>
  );
}

const PAGE_STEP = 48;

function Reader({ state, onChange, onOpenRepo, savedRepos, onToggleSaved }: Props) {
  const name = state.focus;
  const [section, setSection] = useState<string | null>(null);
  const [sort, setSort] = useState<InSort>("stars");
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP);
  const [similar, setSimilar] = useState<Repo | null>(null);
  const debouncedSearch = useDebounced(search, 200);
  useEffect(() => {
    setSection(null);
    setSearch("");
  }, [name]);
  const query = useQuery({
    queryKey: ["explore", "list", name],
    queryFn: ({ signal }) => fetchExploreListDetail(name, signal),
  });
  const d = query.data;
  const saved = useMemo(() => new Set(savedRepos.map((r) => r.toLowerCase())), [savedRepos]);
  const selected = state.repo.toLowerCase();
  const needle = debouncedSearch.trim().toLowerCase();

  useEffect(() => {
    setVisibleCount(PAGE_STEP);
  }, [name, section, sort, needle]);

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

  const total = d?.repos.length ?? 0;

  return (
    <div className="explore topic-hub">
      <header className="explore-hero explore-hero--list">
        <button type="button" className="chapter-back" onClick={() => onChange({ focus: "" }, false)}>
          <IconChevronLeft size={13} /> All lists
        </button>
        <div className="explore-hero-row">
          <h1><IconHash size={18} /> {name}</h1>
          <a className="chapter-back" href={`https://github.com/${name}`} target="_blank" rel="noopener noreferrer">
            <IconGitHub size={13} /> GitHub
          </a>
          <span className="explore-spacer" />
          <button
            type="button"
            className="chapter-cta"
            onClick={() => onChange({ view: "list", in_lists: [name], focus: "" })}
          >
            Filter in table <IconChevronRight size={15} />
          </button>
        </div>
        {d?.description && <p>{d.description}</p>}
        <div className="chapter-metrics">
          {d?.list_stars != null && <span><b>{fmtStars(d.list_stars)}</b>List stars</span>}
          <span><b>{total.toLocaleString()}</b>Indexed repos</span>
          <span><b>{d?.sections.length ?? 0}</b>Chapters</span>
          {d?.pushed_at && <span><b>{agoWithDate(d.pushed_at)}</b>Updated</span>}
        </div>
        <CollectionTools search={search} onSearch={setSearch} total={d ? shown.length : undefined}>
          <div className="chapter-switch" role="group" aria-label="Sort repos">
            {IN_SORTS.map(([v, label]) => (
              <button type="button" key={v} aria-pressed={sort === v} onClick={() => setSort(v)}>{label}</button>
            ))}
          </div>
        </CollectionTools>
      </header>
      {d && d.sections.length > 0 && (
        <nav className="explore-rail" aria-label="Chapters">
          <ul>
            <li>
              <button type="button" className="explore-chip" aria-pressed={section === null} onClick={() => setSection(null)}>
                All<small>{total}</small>
              </button>
            </li>
            {d.sections.map((s) => (
              <li key={s.name}>
                <button
                  type="button"
                  className="explore-chip"
                  aria-pressed={section === s.name}
                  onClick={() => setSection(s.name)}
                >
                  {s.name}<small>{s.count}</small>
                </button>
              </li>
            ))}
          </ul>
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
        <>
          <div className="explore-posters">
            {shown.slice(0, visibleCount).map((r) => (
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
          {shown.length > visibleCount && (
            <div style={{ display: "flex", justifyContent: "center", marginTop: 20 }}>
              <button
                type="button"
                className="btn"
                onClick={() => setVisibleCount((n) => n + PAGE_STEP)}
              >
                Show more ({Math.min(PAGE_STEP, shown.length - visibleCount)} of {shown.length - visibleCount} remaining)
              </button>
            </div>
          )}
        </>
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
