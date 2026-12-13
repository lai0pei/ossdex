import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import "./explore-lang.css";
import { langColor } from "./ago";
import { fetchExploreLanguages, fetchRepos } from "./api";
import { SimilarSheet } from "./DiscoverView";
import { IconChevronLeft, IconSearch, IconTable } from "./icons";
import { PosterCard } from "./PosterCard";
import { fmtStars } from "./RepoList";
import type { ListState } from "./state";
import type { ExploreLanguageCard, Repo } from "./types";

type Sort = "repos" | "gain_7d" | "stars";
const SORTS: { id: Sort; label: string }[] = [
  { id: "repos", label: "Most Repos" },
  { id: "gain_7d", label: "Rising 7d" },
  { id: "stars", label: "Most Stars" },
];

type LensId = "rising" | "classics" | "new" | "gems" | "commercial";
const LENSES: { id: LensId; label: string }[] = [
  { id: "rising", label: "Rising This Week" },
  { id: "classics", label: "All-Time Classics" },
  { id: "new", label: "New This Year" },
  { id: "gems", label: "Hidden Gems" },
  { id: "commercial", label: "Commercial OSS" },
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

function Meter({ label, value, safe }: { label: string; value: number; safe?: boolean }) {
  const w = Math.max(0, Math.min(100, value));
  return (
    <div className="lang-meter">
      <span>{label} {pct(value)}</span>
      <div className="lang-meter-track" role="img" aria-label={`${label} ${pct(value)}`}>
        <div className={`lang-meter-fill${safe ? " safe" : ""}`} style={{ width: `${w}%` }} />
      </div>
    </div>
  );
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

function LanguageCard({ c, onOpen }: { c: ExploreLanguageCard; onOpen: (lang: string) => void }) {
  const color = langColor(c.language);
  return (
    <div
      className="lang-card"
      role="button"
      tabIndex={0}
      aria-label={`Open ${c.language} hub`}
      onClick={() => onOpen(c.language)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen(c.language);
        }
      }}
    >
      <span className="lang-card-accent" style={{ backgroundColor: color }} aria-hidden="true" />
      <div className="lang-card-head">
        <span className="lang-card-title">
          <span className="lang-dot" style={{ backgroundColor: color }} aria-hidden="true" />
          {c.language}
        </span>
        {c.gain_7d > 0 && <span className="lang-gain" title="Stars gained across the language this week">{signed(c.gain_7d)} / 7d</span>}
      </div>
      <div className="lang-card-stats">
        <span><b>{c.repos.toLocaleString()}</b> repos</span>
        <span><b>{fmtStars(c.total_stars)}</b> stars</span>
      </div>
      <div className="lang-meters">
        <Meter label="Active" value={c.active_pct} />
        <Meter label="Permissive" value={c.permissive_pct} safe />
      </div>
      {c.top_topics.length > 0 && (
        <div className="lang-pills">
          {c.top_topics.slice(0, 3).map((t) => (
            <span key={t} className="lang-pill static">#{t}</span>
          ))}
        </div>
      )}
      {c.top_repos.length > 0 && (
        <div className="lang-toprepos">
          {c.top_repos.slice(0, 3).map((r) => (
            <div
              key={r.full_name}
              className="lang-toprepo"
              onClick={(e) => e.stopPropagation()}
            >
              <span>{r.full_name}</span>
              {r.gain_7d ? <em>{signed(r.gain_7d)}</em> : <span>{fmtStars(r.stars)}★</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Directory({ onOpen }: { onOpen: (lang: string) => void }) {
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
    <div className="lang-page">
      <header className="lang-hero">
        <h1>Languages</h1>
        <p>Compare programming ecosystems by catalog size, weekly momentum, upkeep and license posture.</p>
        {data && (
          <div className="lang-hero-stats">
            <span><b>{data.total_languages.toLocaleString()}</b> languages</span>
            <span><b>{data.total_repos.toLocaleString()}</b> repos</span>
            <span><b>{signed(data.total_gain_7d)}</b> stars this week</span>
          </div>
        )}
      </header>

      {data && top.length > 0 && (
        <section className="lang-panel" aria-label="Ecosystem share and weekly velocity">
          <h2>Ecosystem share vs. weekly velocity</h2>
          <ShareBar label="Repos" items={top} total={data.total_repos} value={(c) => c.repos} fmt={(n) => `${n.toLocaleString()} repos`} onPick={onOpen} />
          <ShareBar label="7d stars" items={top} total={Math.max(data.total_gain_7d, topGain)} value={(c) => Math.max(0, c.gain_7d)} fmt={(n) => `${signed(n)} stars`} onPick={onOpen} />
          <div className="lang-legend">
            {top.slice(0, 8).map((c) => (
              <span key={c.language}><span className="lang-dot" style={{ backgroundColor: langColor(c.language) }} />{c.language}</span>
            ))}
          </div>
        </section>
      )}

      <div className="lang-controls">
        <label className="lang-search">
          <IconSearch size={14} />
          <input
            type="search"
            value={q}
            placeholder="Search languages"
            aria-label="Search languages"
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
        <div className="lang-seg" role="group" aria-label="Sort languages">
          {SORTS.map((s) => (
            <button key={s.id} type="button" aria-pressed={sort === s.id} onClick={() => setSort(s.id)}>
              {s.label}
            </button>
          ))}
        </div>
      </div>

      {query.error && !data ? (
        <div className="lang-error" role="alert">Could not load languages: {query.error.message}</div>
      ) : !data ? (
        <div className="lang-grid" aria-busy="true">
          {Array.from({ length: 6 }, (_, i) => <div key={i} className="lang-skel" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="lang-empty">No languages match "{dq}".</div>
      ) : (
        <div className="lang-grid">
          {items.map((c) => <LanguageCard key={c.language} c={c} onOpen={onOpen} />)}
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
    queryKey: ["explore", "language-repos", name, lens, topic],
    queryFn: ({ signal }) => fetchRepos(lensParams(lens, name, topic), signal),
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });
  const items = repos.data?.items ?? [];
  const saved = useMemo(() => new Set(savedRepos.map((s) => s.toLowerCase())), [savedRepos]);
  const color = langColor(name);

  return (
    <div className="lang-page">
      <button type="button" className="lang-back" onClick={onBack}>
        <IconChevronLeft size={14} /> All languages
      </button>
      <div className="lang-hub-head">
        <h1>
          <span className="lang-dot" style={{ backgroundColor: color, width: 14, height: 14 }} aria-hidden="true" />
          {name}
        </h1>
        <button type="button" className="lang-cta" onClick={onTable}>
          <IconTable size={14} /> Filter in Table →
        </button>
      </div>

      {card ? (
        <section className="lang-panel lang-score" aria-label={`${name} scorecard`}>
          <div className="lang-score-item"><b>{card.repos.toLocaleString()}</b><span>Repos</span></div>
          <div className="lang-score-item"><b>{fmtStars(card.total_stars)}</b><span>Total stars</span></div>
          <div className="lang-score-item"><b>{signed(card.gain_7d)}</b><span>Stars / 7d</span></div>
          <div className="lang-score-item"><b>{pct(card.active_pct)}</b><span>Active</span></div>
          <div className="lang-score-item"><b>{pct(card.permissive_pct)}</b><span>Permissive</span></div>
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

      <div className="lang-tabs" role="tablist" aria-label="Lenses">
        {LENSES.map((l) => (
          <button key={l.id} type="button" role="tab" className="lang-tab" aria-selected={lens === l.id} onClick={() => setLens(l.id)}>
            {l.label}
          </button>
        ))}
      </div>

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
    return <Directory onOpen={(lang) => onChange({ view: "languages", focus: lang }, false)} />;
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
