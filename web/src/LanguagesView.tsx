import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import "./explore-lang.css";
import { langColor } from "./ago";
import { fetchExploreLanguages, fetchRepos } from "./api";
import { SimilarSheet } from "./DiscoverView";
import CollectionTools from "./paper/CollectionTools";
import DirectoryCard from "./paper/DirectoryCard";
import { IconChevronLeft, IconSearch, IconCode, IconChevronRight } from "./icons";
import { PosterCard } from "./PosterCard";
import { fmtStars } from "./RepoList";
import type { ListState } from "./state";
import type { ExploreLanguageCard, Repo } from "./types";

type Sort = "repos" | "gain_7d" | "stars";
const SORTS: { id: Sort; label: string }[] = [
  { id: "repos", label: "Most repos" },
  { id: "gain_7d", label: "Rising 7d" },
  { id: "stars", label: "Most stars" },
];

type LensId = "rising" | "classics" | "created" | "pushed" | "new" | "gems" | "commercial";
const LENSES: { id: LensId; label: string }[] = [
  { id: "rising", label: "Rising 7d" },
  { id: "classics", label: "Most stars" },
  { id: "created", label: "Newest" },
  { id: "pushed", label: "Recently pushed" },
  { id: "gems", label: "Hidden gems" },
  { id: "commercial", label: "Commercial OSS" },
  { id: "new", label: "New this year" },
];

const HUB_PAGE = 24;

interface Props {
  state: ListState;
  onChange: (patch: Partial<ListState>, resetPage?: boolean) => void;
  onOpenRepo: (fullName: string) => void;
  savedRepos: string[];
  onToggleSaved: (fullName: string) => void;
}

const signed = (n: number) => `${n > 0 ? "+" : ""}${fmtStars(n)}`;
const pct = (n: number) => `${Math.round(n)}%`;

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function ShareBar({
  label,
  items,
  total,
  value,
  fmt,
  onPick,
}: {
  label: string;
  items: ExploreLanguageCard[];
  total: number;
  value: (c: ExploreLanguageCard) => number;
  fmt: (n: number) => string;
  onPick: (lang: string) => void;
}) {
  const shown = items.filter((c) => value(c) > 0);
  const used = shown.reduce((a, c) => a + value(c), 0);
  const rest = Math.max(0, total - used);
  return (
    <div className="lang-bar-row">
      <span className="lang-bar-label">{label}</span>
      <div className="lang-bar" role="list">
        {shown.map((c) => (
          <button
            key={c.language}
            type="button"
            role="listitem"
            className="lang-bar-seg"
            style={{ width: `${total > 0 ? (value(c) / total) * 100 : 0}%`, backgroundColor: langColor(c.language) }}
            title={`${c.language}: ${fmt(value(c))} (${total > 0 ? ((value(c) / total) * 100).toFixed(1) : 0}%)`}
            aria-label={`${c.language}: ${fmt(value(c))}`}
            onClick={() => onPick(c.language)}
          />
        ))}
        {rest > 0 && <span className="lang-bar-seg other" style={{ width: `${(rest / total) * 100}%` }} title="Other languages" />}
      </div>
    </div>
  );
}

function Directory({ onOpen, onOpenRepo }: { onOpen: (lang: string) => void; onOpenRepo: Props["onOpenRepo"] }) {
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>("repos");
  const dq = useDebounced(q, 250);
  const query = useQuery({
    queryKey: ["explore", "languages", dq, sort],
    queryFn: ({ signal }) => fetchExploreLanguages({ q: dq, sort }, signal),
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });
  const data = query.data;
  const items = data?.items ?? [];
  const top = useMemo(() => items.slice(0, 12), [items]);
  const topGain = top.reduce((a, c) => a + Math.max(0, c.gain_7d), 0);

  return (
    <div className="paper-chapter">
      <header className="chapter-head">
        <h1><IconCode /> Languages</h1>
        <p>
          {data && `${data.total_languages.toLocaleString()} languages across ${data.total_repos.toLocaleString()} projects. `}
          Select a language to explore its repositories.
        </p>
      </header>

      {data && top.length > 0 && (
        <section className="lang-panel" aria-label="Repository share and weekly growth">
          <h2>Repository share and weekly growth</h2>
          <ShareBar label="Repositories" items={top} total={data.total_repos} value={(c) => c.repos} fmt={(n) => `${n.toLocaleString()} repos`} onPick={onOpen} />
          <ShareBar label="7-day stars" items={top} total={Math.max(data.total_gain_7d, topGain)} value={(c) => Math.max(0, c.gain_7d)} fmt={(n) => `${signed(n)} stars`} onPick={onOpen} />
          <div className="lang-legend">
            {top.map((c) => (
              <button type="button" key={c.language} onClick={() => onOpen(c.language)}><span className="lang-dot" style={{ backgroundColor: langColor(c.language) }} />{c.language}</button>
            ))}
          </div>
        </section>
      )}

      <div className="chapter-tools">
        <label className="chapter-search">
          <IconSearch size={16} />
          <input
            type="search"
            value={q}
            placeholder="Search languages"
            aria-label="Search languages"
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
        <div className="chapter-switch" role="group" aria-label="Sort languages">
          {SORTS.map((s) => (
            <button key={s.id} type="button" aria-pressed={sort === s.id} onClick={() => setSort(s.id)}>
              {s.label}
            </button>
          ))}
        </div>
      </div>

      {items.length > 0 && <div className="chapter-count" role="status">{items.length} languages</div>}
      {query.error && !data ? (
        <div className="lang-error" role="alert">Could not load languages: {query.error.message}</div>
      ) : !data ? (
        <div className="directory-grid" aria-busy="true">
          {Array.from({ length: 6 }, (_, i) => <div key={i} className="lang-skel" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="lang-empty">No languages match "{dq}".</div>
      ) : (
        <div className="directory-grid">
          {items.map((c) => <DirectoryCard key={c.language} card={c} onFocus={onOpen} onOpenRepo={onOpenRepo} />)}
        </div>
      )}
    </div>
  );
}

function lensParams(lens: LensId, language: string, topic: string): URLSearchParams {
  const p = new URLSearchParams();
  p.append("languages", language);
  if (topic) p.append("topics", topic);
  p.set("page_size", String(HUB_PAGE));
  switch (lens) {
    case "rising":
      p.set("sort", "gain_7d");
      break;
    case "classics":
      p.set("sort", "stars");
      break;
    case "created":
    case "pushed":
      p.set("sort", lens);
      break;
    case "new":
      p.set("sort", "stars");
      p.set("created_after", `${new Date().getFullYear()}-01-01`);
      break;
    case "gems":
      p.set("sort", "gain_30d");
      p.set("min_stars", "1000");
      p.set("max_stars", "5000");
      break;
    case "commercial":
      p.set("sort", "stars");
      p.append("license_kinds", "permissive");
      for (const m of ["hosted_cloud", "pricing", "enterprise", "support_consulting"]) p.append("money", m);
      break;
  }
  return p;
}

function Hub({ language, onBack, onTable, onOpenRepo, savedRepos, onToggleSaved, selected }: {
  language: string;
  onBack: () => void;
  onTable: () => void;
  onOpenRepo: (n: string) => void;
  savedRepos: string[];
  onToggleSaved: (n: string) => void;
  selected: string;
}) {
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 250);
  const [lens, setLens] = useState<LensId>("rising");
  const [topic, setTopic] = useState("");
  const [similar, setSimilar] = useState<Repo | null>(null);

  const langs = useQuery({
    queryKey: ["explore", "languages", "", "repos"],
    queryFn: ({ signal }) => fetchExploreLanguages({ q: "", sort: "repos" }, signal),
    staleTime: 60_000,
  });
  const card = langs.data?.items.find((c) => c.language.toLowerCase() === language.toLowerCase());
  const name = card?.language ?? language;

  const repos = useQuery({
    queryKey: ["explore", "language-repos", name, lens, topic, q],
    queryFn: ({ signal }) => {
      const params = lensParams(lens, name, topic);
      if (q) params.set("q", q);
      return fetchRepos(params, signal);
    },
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });
  const items = repos.data?.items ?? [];
  const saved = useMemo(() => new Set(savedRepos.map((s) => s.toLowerCase())), [savedRepos]);

  return (
    <div className="lang-page">
      <button type="button" className="chapter-back" onClick={onBack}>
        <IconChevronLeft size={14} /> All languages
      </button>
      <div className="lang-hub-head">
        <h1>
          <IconCode />
          {name}
        </h1>
        <button type="button" className="chapter-cta" onClick={onTable}>
          Filter in table <IconChevronRight size={15} />
        </button>
      </div>

      {card ? (
        <section className="chapter-metrics" aria-label={`${name} scorecard`}>
          <div><b>{card.repos.toLocaleString()}</b><span>Repositories</span></div>
          <div><b>{fmtStars(card.total_stars)}</b><span>Total stars</span></div>
          <div><b>{signed(card.gain_7d)}</b><span>Stars this week</span></div>
          <div><b>{pct(card.active_pct)}</b><span>Active</span></div>
          <div><b>{pct(card.permissive_pct)}</b><span>Permissive</span></div>
        </section>
      ) : langs.isLoading ? (
        <div className="lang-skel" style={{ height: 80 }} />
      ) : null}

      {card && card.top_topics.length > 0 && (
        <section aria-label={`Top topics in ${name}`}>
          <div className="lang-pills">
            <button type="button" className="lang-pill" aria-pressed={topic === ""} onClick={() => setTopic("")}>All topics</button>
            {card.top_topics.map((t) => (
              <button
                key={t}
                type="button"
                className="lang-pill"
                aria-pressed={topic === t}
                onClick={() => setTopic(topic === t ? "" : t)}
              >
                #{t}
              </button>
            ))}
          </div>
        </section>
      )}

      <CollectionTools search={search} onSearch={setSearch} total={repos.data?.total}>
        <div className="lang-tabs" role="tablist" aria-label="Lenses">
          {LENSES.map((l) => (
            <button key={l.id} type="button" role="tab" className="lang-tab" aria-selected={lens === l.id} onClick={() => setLens(l.id)}>
              {l.label}
            </button>
          ))}
        </div>
      </CollectionTools>

      {repos.error && !repos.data ? (
        <div className="lang-error" role="alert">Could not load repos: {repos.error.message}</div>
      ) : !repos.data ? (
        <div className="lang-repo-grid" aria-busy="true">
          {Array.from({ length: 6 }, (_, i) => <div key={i} className="lang-skel" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="lang-empty">No repos for this lens{topic ? ` with #${topic}` : ""}.</div>
      ) : (
        <div className="lang-repo-grid">
          {items.map((r) => (
            <PosterCard
              key={r.ghr_id}
              repo={r}
              selected={selected === r.full_name.toLowerCase()}
              saved={saved.has(r.full_name.toLowerCase())}
              onOpenRepo={onOpenRepo}
              onToggleSaved={onToggleSaved}
              onFindSimilar={setSimilar}
            />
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

/** Languages directory (no focus) and per-language hub (focus = language). */
export default function LanguagesView({ state, onChange, onOpenRepo, savedRepos, onToggleSaved }: Props) {
  const focus = state.focus;
  if (!focus) {
    return <Directory onOpenRepo={onOpenRepo} onOpen={(lang) => onChange({ view: "languages", focus: lang }, false)} />;
  }
  return (
    <Hub
      language={focus}
      selected={state.repo.toLowerCase()}
      onBack={() => onChange({ view: "languages", focus: "" }, false)}
      onTable={() => onChange({ view: "list", languages: [focus], focus: "" })}
      onOpenRepo={onOpenRepo}
      savedRepos={savedRepos}
      onToggleSaved={onToggleSaved}
    />
  );
}
