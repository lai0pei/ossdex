import "./explore.css";
import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import CollectionTools from "./paper/CollectionTools";
import DirectoryCard from "./paper/DirectoryCard";
import { fetchExploreTopics, fetchRepos } from "./api";
import { SimilarSheet } from "./DiscoverView";
import { IconChevronLeft, IconHash, IconSearch, IconChevronRight } from "./icons";
import { PosterCard, PosterSkeleton } from "./PosterCard";
import { fmtStars } from "./RepoList";
import type { ListState } from "./state";
import type { Repo } from "./types";

type TopicSort = "gain_7d" | "repos" | "stars";
const SORTS: [TopicSort, string][] = [
  ["repos", "Most repos"],
  ["gain_7d", "Rising 7d"],
  ["stars", "Most stars"],
];

const DOMAINS: [string, RegExp | null][] = [
  ["All", null],
  ["AI & agents", /\b(ai|llm|agent|agents|gpt|mcp|rag|ml|machine-learning|deep-learning|openai|claude|transformers?|diffusion|neural)\b|^(ai|llm|mcp)-/],
  ["Web & UI", /react|vue|svelte|angular|css|html|frontend|web|ui|nextjs|tailwind|javascript|typescript|browser/],
  ["Cloud & infra", /kubernetes|docker|cloud|aws|azure|gcp|terraform|devops|serverless|infra|k8s|helm|self-hosted/],
  ["Data & DBs", /database|sql|postgres|mysql|sqlite|redis|mongo|data|analytics|etl|vector|olap|duckdb/],
  ["Security", /security|crypto|auth|privacy|pentest|vulnerab|malware|encrypt|oauth|password/],
  ["Finance", /financ|trading|bitcoin|blockchain|ethereum|payment|bank|invest|stock|defi|accounting/],
  ["Dev tools", /cli|tool|editor|lint|build|test|compiler|debug|git|ide|terminal|developer|sdk/],
];

type HubSort = "gain_7d" | "stars" | "created" | "pushed" | "gems";
const HUB_SORTS: [HubSort, string][] = [
  ["gain_7d", "Rising 7d"],
  ["stars", "Most stars"],
  ["created", "Newest"],
  ["pushed", "Recently pushed"],
  ["gems", "Hidden gems"],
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

function Directory({ onChange, onOpenRepo }: Props) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<TopicSort>("gain_7d");
  const [domain, setDomain] = useState(0);
  const q = useDebounced(search);
  const re = DOMAINS[domain][1];
  const query = useQuery({
    queryKey: ["explore", "topics", q, sort, re ? "wide" : "std"],
    queryFn: ({ signal }) => fetchExploreTopics({ q, sort, limit: re ? 200 : 60 }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const items = (query.data?.items ?? []).filter((c) => !re || re.test(c.topic));
  const focus = (t: string) => onChange({ focus: t }, false);

  return (
    <div className="paper-chapter">
      <header className="chapter-head">
        <h1><IconHash /> Topics</h1>
        <p>Explore {query.data?.total_topics.toLocaleString()} topics by project count and recent growth.</p>
      </header>
      <div className="chapter-tools">
        <label className="chapter-search">
          <IconSearch size={16} />
          <input
            type="search"
            placeholder="Search topics"
            aria-label="Search topics"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <div className="chapter-switch" role="group" aria-label="Sort topics">
          {SORTS.map(([v, label]) => (
            <button type="button" key={v} aria-pressed={sort === v} onClick={() => setSort(v)}>{label}</button>
          ))}
        </div>
      </div>
      <div className="chapter-switch" role="group" aria-label="Domain">
        {DOMAINS.map(([label], i) => (
          <button type="button" key={label} aria-pressed={domain === i} onClick={() => setDomain(i)}>
            {label}
          </button>
        ))}
      </div>
      {items.length > 0 && <div className="chapter-count" role="status">{items.length} topics</div>}
      {query.error && !query.data ? (
        <div className="error-banner" role="alert">Could not load topics: {query.error.message}</div>
      ) : query.isLoading ? (
        <div className="directory-grid" aria-busy="true">
          {Array.from({ length: 9 }, (_, i) => <div key={i} className="explore-skeleton" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="explore-empty">No topics match.</div>
      ) : (
        <div className="directory-grid">
          {items.map((c) => <DirectoryCard key={c.topic} card={c} onFocus={focus} onOpenRepo={onOpenRepo} />)}
        </div>
      )}
    </div>
  );
}

function Hub({ state, onChange, onOpenRepo, savedRepos, onToggleSaved }: Props) {
  const topic = state.focus;
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim());
  const [sort, setSort] = useState<HubSort>("gain_7d");
  const [similar, setSimilar] = useState<Repo | null>(null);
  const meta = useQuery({
    queryKey: ["explore", "topics", "focus", topic],
    queryFn: ({ signal }) => fetchExploreTopics({ q: topic, focus: topic, limit: 5 }, signal),
    staleTime: 60_000,
  });
  const card = meta.data?.items.find((c) => c.topic === topic);
  const repos = useQuery({
    queryKey: ["explore", "topic-repos", topic, sort, q],
    queryFn: ({ signal }) => {
      const p = new URLSearchParams({ page: "1", page_size: "48" });
      p.append("topics", topic);
      if (q) p.set("q", q);
      if (sort === "gems") {
        p.set("sort", "gain_7d");
        p.set("max_stars", "3000");
      } else p.set("sort", sort);
      return fetchRepos(p, signal);
    },
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const saved = new Set(savedRepos.map((r) => r.toLowerCase()));
  const selected = state.repo.toLowerCase();

  return (
    <div className="explore topic-hub">
      <header className="explore-hero explore-hero--topic">
        <button type="button" className="chapter-back" onClick={() => onChange({ focus: "" }, false)}>
          <IconChevronLeft size={13} /> All topics
        </button>
        <div className="explore-hero-row">
          <h1><IconHash size={18} /> {topic}</h1>
          <span className="explore-spacer" />
          <button
            type="button"
            className="chapter-cta"
            onClick={() => onChange({ view: "list", topics: [topic], focus: "" })}
          >
            Filter in table <IconChevronRight size={15} />
          </button>
        </div>
        {card && (
          <div className="chapter-metrics">
            <span><b>{card.repos.toLocaleString()}</b>Repositories</span>
            <span><b>{fmtStars(card.total_stars)}</b>Total stars</span>
            <span><b>{card.gain_7d > 0 && "+"}{fmtStars(card.gain_7d)}</b>Stars this week</span>
            <span><b>{Math.round(card.active_pct)}%</b>Active</span>
            {card.top_language && <span><b>{card.top_language}</b>Top language</span>}
          </div>
        )}
        {meta.data?.related_topics && meta.data.related_topics.length > 0 && (
          <div className="explore-chips" role="group" aria-label="Related topics">
            <strong>Related</strong>
            {meta.data.related_topics.map((r) => (
              <button type="button" key={r.topic} className="explore-chip" onClick={() => onChange({ focus: r.topic }, false)}>
                #{r.topic}<small>{r.count}</small>
              </button>
            ))}
          </div>
        )}
        <CollectionTools search={search} onSearch={setSearch} total={repos.data?.total}>
          <div className="chapter-switch" role="group" aria-label="Sort repos">
            {HUB_SORTS.map(([v, label]) => (
              <button type="button" key={v} aria-pressed={sort === v} onClick={() => setSort(v)}>{label}</button>
            ))}
          </div>
        </CollectionTools>
      </header>
      {repos.error && !repos.data ? (
        <div className="error-banner" role="alert">Could not load repos: {repos.error.message}</div>
      ) : repos.isLoading ? (
        <div className="explore-posters" aria-busy="true">
          {Array.from({ length: 8 }, (_, i) => <PosterSkeleton key={i} />)}
        </div>
      ) : (repos.data?.items.length ?? 0) === 0 ? (
        <div className="explore-empty">No repositories for this topic.</div>
      ) : (
        <div className="explore-posters">
          {repos.data!.items.map((r) => (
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

export function TopicsView(props: Props) {
  return props.state.focus ? <Hub {...props} /> : <Directory {...props} />;
}

export default TopicsView;
