import "./explore.css";
import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { langColor } from "./ago";
import { fetchExploreTopics, fetchRepos } from "./api";
import { SimilarSheet } from "./DiscoverView";
import { IconChevronLeft, IconHash, IconSearch, IconTable } from "./icons";
import { PosterCard, PosterSkeleton } from "./PosterCard";
import { fmtStars, OwnerAvatar } from "./RepoList";
import type { ListState } from "./state";
import type { ExploreTopicCard, Repo } from "./types";

type TopicSort = "gain_7d" | "repos" | "stars";
const SORTS: [TopicSort, string][] = [
  ["gain_7d", "Fastest growing 7d"],
  ["repos", "Most repos"],
  ["stars", "Most stars"],
];

const DOMAINS: [string, RegExp | null][] = [
  ["All", null],
  ["AI & Agents", /\b(ai|llm|agent|agents|gpt|mcp|rag|ml|machine-learning|deep-learning|openai|claude|transformers?|diffusion|neural)\b|^(ai|llm|mcp)-/],
  ["Web & UI", /react|vue|svelte|angular|css|html|frontend|web|ui|nextjs|tailwind|javascript|typescript|browser/],
  ["Cloud & Infra", /kubernetes|docker|cloud|aws|azure|gcp|terraform|devops|serverless|infra|k8s|helm|self-hosted/],
  ["Data & DBs", /database|sql|postgres|mysql|sqlite|redis|mongo|data|analytics|etl|vector|olap|duckdb/],
  ["Security", /security|crypto|auth|privacy|pentest|vulnerab|malware|encrypt|oauth|password/],
  ["Finance", /financ|trading|bitcoin|blockchain|ethereum|payment|bank|invest|stock|defi|accounting/],
  ["DevTools", /cli|tool|editor|lint|build|test|compiler|debug|git|ide|terminal|developer|sdk/],
];

type HubSort = "gain_7d" | "stars" | "created" | "gems";
const HUB_SORTS: [HubSort, string][] = [
  ["gain_7d", "Rising 7d"],
  ["stars", "Most stars"],
  ["created", "Newest"],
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

function TopicCard({
  card, onFocus, onOpenRepo,
}: {
  card: ExploreTopicCard;
  onFocus: (t: string) => void;
  onOpenRepo: (fullName: string) => void;
}) {
  return (
    <div
      className="explore-card explore-card--topic"
      role="button"
      tabIndex={0}
      onClick={() => onFocus(card.topic)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onFocus(card.topic);
        }
      }}
    >
      <div className="explore-card-head">
        <span className="explore-card-title">#{card.topic}</span>
        {card.gain_7d > 0 && <span className="explore-gain">+{fmtStars(card.gain_7d)} 7d</span>}
      </div>
      <div className="explore-card-meta">
        <span>{card.repos.toLocaleString()} repos</span>
        <span>★ {fmtStars(card.total_stars)}</span>
        {card.top_language && (
          <span>
            <span className="explore-lang-dot" style={{ background: langColor(card.top_language) }} />
            {card.top_language}
          </span>
        )}
      </div>
      <div>
        <div className="explore-meter-label"><span>Actively maintained</span><span>{Math.round(card.active_pct)}%</span></div>
        <div className="explore-meter"><span style={{ width: `${Math.min(100, Math.max(0, card.active_pct))}%` }} /></div>
      </div>
      <div className="explore-previews">
        {card.top_repos.slice(0, 3).map((r) => (
          <button
            type="button"
            key={r.full_name}
            className="explore-preview"
            onClick={(e) => {
              e.stopPropagation();
              onOpenRepo(r.full_name);
            }}
          >
            <OwnerAvatar owner={r.full_name.split("/")[0] || ""} size={18} />
            <span className="n">{r.full_name}</span>
            <span className="s">★ {fmtStars(r.stars)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Directory({ state, onChange, onOpenRepo }: Props) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<TopicSort>("gain_7d");
  const [domain, setDomain] = useState(0);
  const q = useDebounced(search);
  const re = DOMAINS[domain][1];
  const query = useQuery({
    queryKey: ["explore", "topics", q, sort, re ? "wide" : "std"],
    queryFn: ({ signal }) => fetchExploreTopics({ q, sort, limit: re ? 300 : 60 }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const items = (query.data?.items ?? []).filter((c) => !re || re.test(c.topic));
  const focus = (t: string) => onChange({ focus: t }, false);
  void state;

  return (
    <div className="explore">
      <header className="explore-hero explore-hero--topic">
        <h1><IconHash size={18} /> Topics</h1>
        <p>
          Browse GitHub topics by momentum, size and maintenance health.
          {query.data ? ` ${query.data.total_topics.toLocaleString()} topics indexed.` : ""}
        </p>
        <div className="explore-hero-row">
          <label className="explore-search">
            <IconSearch size={14} />
            <input
              type="search"
              placeholder="Search topics"
              aria-label="Search topics"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <div className="explore-seg" role="group" aria-label="Sort topics">
            {SORTS.map(([v, label]) => (
              <button type="button" key={v} aria-pressed={sort === v} onClick={() => setSort(v)}>{label}</button>
            ))}
          </div>
        </div>
        <div className="explore-chips" role="group" aria-label="Domain">
          {DOMAINS.map(([label], i) => (
            <button type="button" key={label} className="explore-chip" aria-pressed={domain === i} onClick={() => setDomain(i)}>
              {label}
            </button>
          ))}
        </div>
      </header>
      {query.error && !query.data ? (
        <div className="error-banner" role="alert">Could not load topics: {query.error.message}</div>
      ) : query.isLoading ? (
        <div className="explore-grid" aria-busy="true">
          {Array.from({ length: 9 }, (_, i) => <div key={i} className="explore-skeleton" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="explore-empty">No topics match.</div>
      ) : (
        <div className="explore-grid">
          {items.map((c) => <TopicCard key={c.topic} card={c} onFocus={focus} onOpenRepo={onOpenRepo} />)}
        </div>
      )}
    </div>
  );
}

function Hub({ state, onChange, onOpenRepo, savedRepos, onToggleSaved }: Props) {
  const topic = state.focus;
  const [sort, setSort] = useState<HubSort>("gain_7d");
  const [similar, setSimilar] = useState<Repo | null>(null);
  const meta = useQuery({
    queryKey: ["explore", "topics", "focus", topic],
    queryFn: ({ signal }) => fetchExploreTopics({ q: topic, focus: topic, limit: 5 }, signal),
    staleTime: 60_000,
  });
  const card = meta.data?.items.find((c) => c.topic === topic);
  const repos = useQuery({
    queryKey: ["explore", "topic-repos", topic, sort],
    queryFn: ({ signal }) => {
      const p = new URLSearchParams({ page: "1", page_size: "48" });
      p.append("topics", topic);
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
    <div className="explore">
      <header className="explore-hero explore-hero--topic">
        <button type="button" className="btn explore-back" onClick={() => onChange({ focus: "" }, false)}>
          <IconChevronLeft size={13} /> All topics
        </button>
        <div className="explore-hero-row">
          <h1><IconHash size={18} /> {topic}</h1>
          {card && card.gain_7d > 0 && <span className="explore-gain">+{fmtStars(card.gain_7d)} 7d</span>}
          <span className="explore-spacer" />
          <button
            type="button"
            className="btn"
            onClick={() => onChange({ view: "list", topics: [topic], focus: "" })}
          >
            <IconTable size={13} /> Filter in Table →
          </button>
        </div>
        {card && (
          <div className="explore-stats">
            <span><b>{card.repos.toLocaleString()}</b>repos</span>
            <span><b>★ {fmtStars(card.total_stars)}</b>total stars</span>
            <span><b>{Math.round(card.active_pct)}%</b>active</span>
            {card.top_language && <span><b>{card.top_language}</b>top language</span>}
          </div>
        )}
        {meta.data?.related_topics && meta.data.related_topics.length > 0 && (
          <div className="explore-chips" role="group" aria-label="Related topics">
            {meta.data.related_topics.map((r) => (
              <button type="button" key={r.topic} className="explore-chip" onClick={() => onChange({ focus: r.topic }, false)}>
                #{r.topic}<small>{r.count}</small>
              </button>
            ))}
          </div>
        )}
        <div className="explore-seg" role="group" aria-label="Sort repos">
          {HUB_SORTS.map(([v, label]) => (
            <button type="button" key={v} aria-pressed={sort === v} onClick={() => setSort(v)}>{label}</button>
          ))}
        </div>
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
