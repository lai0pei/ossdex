import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useFacetValues } from "./api";
import type { Facet, Facets } from "./types";
import type { ListState } from "./state";
import { DEFAULTS } from "./state";
import { langColor } from "./ago";
import {
  IconAward,
  IconBookmark,
  IconChevronDown,
  IconCode,
  IconHash,
  IconReset,
  IconShieldCheck,
  IconSliders,
  IconSort,
  IconSparkles,
  IconTrendingUp,
  IconX,
} from "./icons";

type Patch = (p: Partial<ListState>) => void;

const LICENSE_KINDS = [
  { id: "permissive", label: "Permissive", hint: "MIT, Apache 2.0, BSD (business friendly)" },
  { id: "weak_copyleft", label: "Weak Copyleft", hint: "LGPL, MPL (library copyleft)" },
  { id: "copyleft", label: "Copyleft", hint: "GPL (source sharing required)" },
  { id: "network_copyleft", label: "Network Copyleft", hint: "AGPL (covers SaaS usage)" },
  { id: "other", label: "Other / Source-Available", hint: "BSL, SSPL, custom licenses" },
];

export const SORTS: [string, string][] = [
  ["relevance", "Relevance"],
  ["stars", "Most stars"],
  ["gain_1d", "Rising (Daily)"],
  ["gain_7d", "Rising (Weekly)"],
  ["gain_30d", "Rising (Monthly)"],
  ["pushed", "Recently updated"],
  ["created", "Newest"],
  ["oldest", "Oldest"],
  ["forks", "Most forks"],
];

const GAIN_PRESETS = [10, 50, 100, 500];

const GAIN_WINDOWS: [string, string, string][] = [
  ["1", "Day", "1d (daily)"],
  ["7", "Week", "7d (weekly)"],
  ["30", "Month", "30d (monthly)"],
];

function FacetMenu(props: {
  title: string;
  items: Facet[];
  selected: string[];
  showColorDot?: boolean;
  kind?: "topics" | "lists";
  state?: ListState;
  autoFocus?: boolean;
  onChange: (v: string[]) => void;
}) {
  const [text, setText] = useState("");
  const { items, selected, showColorDot, kind, state } = props;
  const trimmed = text.trim().toLowerCase();
  const useRemote = Boolean(kind && state && trimmed.length > 0);
  const remote = useFacetValues(kind, text, state);

  const source = useRemote
    ? (remote.data ?? [])
    : items.filter((f) => !trimmed || f.value.toLowerCase().includes(trimmed));

  const countByVal = new Map<string, number>();
  for (const f of items) countByVal.set(f.value, f.count);
  for (const f of source) countByVal.set(f.value, f.count);

  const pinned: Facet[] = selected
    .filter((v) => !trimmed || v.toLowerCase().includes(trimmed))
    .map((v) => ({ value: v, count: countByVal.get(v) ?? 0 }));
  const pinnedSet = new Set(pinned.map((f) => f.value));
  const shown: Facet[] = [...pinned, ...source.filter((f) => !pinnedSet.has(f.value))];

  const toggle = (v: string) =>
    props.onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v]);

  return (
    <div className="pop-menu">
      <input
        type="search"
        className="filter-search"
        placeholder={`Filter ${props.title.toLowerCase()}…`}
        value={text}
        autoFocus={props.autoFocus}
        onChange={(e) => setText(e.target.value)}
      />
      <ul className="facet-list">
        {shown.map((f) => {
          const isSel = selected.includes(f.value);
          return (
            <li key={f.value}>
              <button
                type="button"
                className={isSel ? "selected" : ""}
                onClick={() => toggle(f.value)}
              >
                <span className="facet-name" title={f.value}>
                  {showColorDot && <span className="lang-dot" style={{ backgroundColor: langColor(f.value) }} />}
                  <span className="facet-text">{f.value}</span>
                </span>
                <span className="count">{isSel ? "✓" : f.count.toLocaleString()}</span>
              </button>
            </li>
          );
        })}
        {useRemote && remote.isFetching && shown.length === 0 && (
          <li className="muted small empty-facet">Searching…</li>
        )}
        {!(useRemote && remote.isFetching) && shown.length === 0 && (
          <li className="muted small empty-facet">No matches</li>
        )}
      </ul>
    </div>
  );
}

function FacetPill(props: {
  label: string;
  title: string;
  icon: ReactNode;
  tint?: "topic" | "list";
  items: Facet[];
  selected: string[];
  kind?: "topics" | "lists";
  showColorDot?: boolean;
  state: ListState;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onChange: (v: string[]) => void;
}) {
  const { label, title, icon, tint, items, selected, kind, showColorDot, state, open, onToggle, onClose, onChange } = props;
  const btnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 60, left: 20 });

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = btnRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = 280;
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      setPos({ top: rect.bottom + 6, left });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  const active = selected.length > 0;
  const dotColor = showColorDot && active ? langColor(selected[0]) : null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={[
          "filter-pill",
          tint && `filter-pill--${tint}`,
          open && "open",
          active && "active",
        ].filter(Boolean).join(" ")}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={title}
        onClick={onToggle}
      >
        {dotColor ? <span className="lang-dot pill-lang-dot" style={{ backgroundColor: dotColor }} /> : icon}
        <span className="topbar-filter-label">{label}</span>
        {active && <span className="pill-badge">{selected.length}</span>}
        <IconChevronDown size={12} className="chev" />
      </button>

      {open && createPortal(
        <>
          <div className="facet-backdrop" onClick={onClose} />
          <div
            className="facet-popover"
            style={{ top: pos.top, left: pos.left }}
            role="dialog"
            aria-label={label}
          >
            <div className="popover-mobile-head">
              <span className="popover-mobile-title">{label}</span>
              <button type="button" className="popover-mobile-close" onClick={onClose} aria-label={`Close ${label.toLowerCase()}`}>
                <IconX size={15} />
              </button>
            </div>
            <FacetMenu
              title={label}
              items={items}
              selected={selected}
              showColorDot={showColorDot}
              kind={kind}
              state={state}
              autoFocus={window.matchMedia("(pointer: fine) and (min-width: 721px)").matches}
              onChange={onChange}
            />
          </div>
        </>,
        document.body,
      )}
    </>
  );
}

function daysAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

function rangeText(min: string, max: string): string {
  const lo = min ? `≥ ${Number(min).toLocaleString()}` : "";
  const hi = max ? `≤ ${Number(max).toLocaleString()}` : "";
  return lo && hi ? `${lo} – ${hi}` : lo || hi;
}

/** "1,500", "1.5k" or "2m" → "1500"; anything else → "". */
function parseCount(text: string): string {
  const m = text.trim().toLowerCase().replace(/[,_\s]/g, "").match(/^(\d+(?:\.\d+)?)([km]?)$/);
  if (!m) return "";
  return String(Math.round(Number(m[1]) * (m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : 1)));
}

/** Number box that applies on blur or Enter, so typing doesn't refetch on every keystroke. */
function CountInput(props: { value: string; placeholder: string; label: string; onCommit: (v: string) => void }) {
  const [draft, setDraft] = useState(props.value);
  useEffect(() => setDraft(props.value), [props.value]);
  const commit = () => {
    const v = parseCount(draft);
    setDraft(v);
    if (v !== props.value) props.onCommit(v);
  };
  return (
    <input
      type="text"
      inputMode="numeric"
      className="adv-input"
      aria-label={props.label}
      placeholder={props.placeholder}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
      }}
    />
  );
}

function RangeField(props: {
  label: string;
  min: string;
  max: string;
  presets?: number[];
  onChange: (min: string, max: string) => void;
}) {
  const { label, min, max } = props;
  const hasValue = Boolean(min || max);
  const commit = (lo: string, hi: string) => {
    if (lo && hi && Number(lo) > Number(hi)) [lo, hi] = [hi, lo];
    props.onChange(lo, hi);
  };
  return (
    <div className="adv-field">
      <div className="adv-field-head">
        <span className="adv-label">{label}</span>
        {hasValue && (
          <button type="button" className="adv-field-clear" onClick={() => props.onChange("", "")}>
            Clear
          </button>
        )}
      </div>
      <div className="adv-range">
        <CountInput value={min} placeholder="Min" label={`Minimum ${label.toLowerCase()}`} onCommit={(v) => commit(v, max)} />
        <span className="adv-dash" aria-hidden="true">–</span>
        <CountInput value={max} placeholder="Max" label={`Maximum ${label.toLowerCase()}`} onCommit={(v) => commit(min, v)} />
      </div>
      {props.presets && (
        <div className="preset-grid">
          {props.presets.map((p) => {
            const on = min === String(p) && !max;
            return (
              <button
                key={p}
                type="button"
                className={`preset-btn ${on ? "active" : ""}`}
                onClick={() => commit(on ? "" : String(p), "")}
              >
                {p >= 1000 ? `${p / 1000}k` : p}+
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DateField(props: { label: string; value: string; onChange: (v: string) => void; quick: [string, number][] }) {
  return (
    <div className="adv-field">
      <div className="adv-field-head">
        <span className="adv-label">{props.label}</span>
        {props.value && (
          <button type="button" className="adv-field-clear" onClick={() => props.onChange("")}>
            Clear
          </button>
        )}
      </div>
      <input
        type="date"
        className="adv-input"
        aria-label={props.label}
        value={props.value}
        max={daysAgo(0)}
        onChange={(e) => props.onChange(e.target.value)}
      />
      <div className="adv-quick">
        {props.quick.map(([text, days]) => {
          const on = props.value === daysAgo(days);
          return (
            <button
              key={text}
              type="button"
              className={`preset-btn ${on ? "active" : ""}`}
              onClick={() => props.onChange(on ? "" : daysAgo(days))}
            >
              {text}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Toggle(props: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      title={props.hint}
      className={`adv-toggle ${props.checked ? "on" : ""}`}
      onClick={() => props.onChange(!props.checked)}
    >
      <span className="adv-toggle-text">
        <span className="adv-toggle-label">{props.label}</span>
        <span className="adv-toggle-hint">{props.hint}</span>
      </span>
      <span className="adv-switch" aria-hidden="true" />
    </button>
  );
}

function AdvancedPanel(props: {
  state: ListState;
  facets: Facets | undefined;
  onChange: Patch;
  unlicensedKept?: boolean;
  activeCount: number;
  resultCount?: number;
  onClose: () => void;
}) {
  const { state: s, facets, onChange } = props;
  const toggleLicenseKind = (kind: string) =>
    onChange({
      license_kinds: s.license_kinds.includes(kind)
        ? s.license_kinds.filter((k) => k !== kind)
        : [...s.license_kinds, kind],
    });
  const trendedHint = facets?.trended != null
    ? `On GitHub Trending in the last 30 days (${facets.trended.toLocaleString()} repos)`
    : "On GitHub Trending in the last 30 days";
  return (
    <>
      <div className="adv-backdrop" onClick={props.onClose} />
      <div className="adv-panel" role="region" aria-label="Advanced filters">
        <div className="popover-mobile-head">
          <span className="popover-mobile-title">Advanced filters</span>
          <button type="button" className="popover-mobile-close" onClick={props.onClose} aria-label="Close advanced filters">
            <IconX size={15} />
          </button>
        </div>

        <div className="adv-body">
          <div className="adv-grid">
            <div className="adv-col">
              <section className="adv-section" aria-label="Quality">
                <h3 className="adv-legend">Quality</h3>
                <Toggle
                  label="Has a README"
                  hint="Skip repos with no documentation"
                  checked={s.with_readme}
                  onChange={(with_readme) => onChange({ with_readme })}
                />
                <Toggle
                  label="Cites a research paper"
                  hint="README links to an arXiv paper"
                  checked={s.mentions_paper}
                  onChange={(mentions_paper) => onChange({ mentions_paper })}
                />
                {props.unlicensedKept && (
                  <Toggle
                    label="Licensed only"
                    hint="Hide repos with no license"
                    checked={s.licensed_only}
                    onChange={(licensed_only) => onChange({ licensed_only })}
                  />
                )}
              </section>

              <section className="adv-section" aria-label="License">
                <h3 className="adv-legend"><IconShieldCheck size={12} /> License</h3>
                <div className="license-kind-list">
                  {LICENSE_KINDS.map((k) => {
                    const checked = s.license_kinds.includes(k.id);
                    return (
                      <button
                        key={k.id}
                        type="button"
                        title={k.hint}
                        className={`license-kind-btn ${checked ? "active" : ""}`}
                        aria-pressed={checked}
                        onClick={() => toggleLicenseKind(k.id)}
                      >
                        <div className="kind-header">
                          <span className="kind-title">{k.label}</span>
                          {checked && <span className="kind-check">✓</span>}
                        </div>
                        <span className="kind-hint">{k.hint}</span>
                      </button>
                    );
                  })}
                </div>
                {facets?.licenses && facets.licenses.length > 0 && (
                  <FacetMenu
                    title="Specific licenses"
                    items={facets.licenses}
                    selected={s.licenses}
                    onChange={(licenses) => onChange({ licenses })}
                  />
                )}
              </section>
            </div>

            <div className="adv-col">
              <section className="adv-section" aria-label="Popularity">
                <h3 className="adv-legend">Popularity</h3>
                <RangeField
                  label="Stars"
                  min={s.min_stars}
                  max={s.max_stars}
                  presets={[100, 1000, 10000, 50000]}
                  onChange={(min_stars, max_stars) => onChange({ min_stars, max_stars })}
                />
                <RangeField
                  label="Forks"
                  min={s.min_forks}
                  max={s.max_forks}
                  onChange={(min_forks, max_forks) => onChange({ min_forks, max_forks })}
                />
              </section>

              <section className="adv-section" aria-label="Momentum">
                <h3 className="adv-legend">Momentum</h3>
                <Toggle
                  label="Trended on GitHub"
                  hint={trendedHint}
                  checked={s.trended}
                  onChange={(trended) => onChange({ trended })}
                />
                <div className="adv-field">
                  <div className="adv-field-head">
                    <span className="adv-label">Star gain</span>
                    {s.min_gain && (
                      <button type="button" className="adv-field-clear" onClick={() => onChange({ min_gain: "" })}>
                        Clear
                      </button>
                    )}
                  </div>
                  <div className="adv-gain-row">
                    <CountInput
                      value={s.min_gain}
                      placeholder="Min"
                      label="Minimum stars gained"
                      onCommit={(min_gain) => onChange({ min_gain })}
                    />
                    <span className="adv-unit">stars in</span>
                    <div
                      className={`segmented ${s.min_gain ? "" : "segmented--muted"}`}
                      role="radiogroup"
                      aria-label="Gain window"
                    >
                      {GAIN_WINDOWS.map(([days, label]) => (
                        <button
                          key={days}
                          type="button"
                          role="radio"
                          aria-checked={s.gain_days === days}
                          className={`seg-btn ${s.gain_days === days ? "active" : ""}`}
                          onClick={() => onChange({ gain_days: days })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="preset-grid">
                    {GAIN_PRESETS.map((p) => {
                      const on = s.min_gain === String(p);
                      return (
                        <button
                          key={p}
                          type="button"
                          className={`preset-btn ${on ? "active" : ""}`}
                          onClick={() => onChange({ min_gain: on ? "" : String(p) })}
                        >
                          +{p}
                        </button>
                      );
                    })}
                  </div>
                  <span className="adv-hint">Rising repos — needs a few days of star history.</span>
                </div>
              </section>
            </div>

            <div className="adv-col">
              <section className="adv-section" aria-label="Activity">
                <h3 className="adv-legend">Activity</h3>
                <DateField
                  label="Updated after"
                  value={s.pushed_after}
                  quick={[["Last 30d", 30], ["Last 6m", 182], ["Last 1y", 365]]}
                  onChange={(pushed_after) =>
                    onChange(
                      pushed_after && s.pushed_before && pushed_after >= s.pushed_before
                        ? { pushed_after, pushed_before: "" }
                        : { pushed_after },
                    )
                  }
                />
                <DateField
                  label="Created after"
                  value={s.created_after}
                  quick={[["Last 90d", 90], ["Last 1y", 365], ["Last 3y", 1095]]}
                  onChange={(created_after) => onChange({ created_after })}
                />
                <DateField
                  label="Not updated since"
                  value={s.pushed_before}
                  quick={[["1y+ ago", 365], ["2y+ ago", 730]]}
                  onChange={(pushed_before) =>
                    onChange(
                      pushed_before && s.pushed_after && pushed_before <= s.pushed_after
                        ? { pushed_before, pushed_after: "" }
                        : { pushed_before },
                    )
                  }
                />
              </section>

              {facets?.money && facets.money.length > 0 && (
                <section className="adv-section" aria-label="Business signals">
                  <h3 className="adv-legend"><IconSparkles size={12} /> Business signals</h3>
                  <FacetMenu
                    title="Business signals"
                    items={facets.money}
                    selected={s.money}
                    onChange={(money) => onChange({ money })}
                  />
                </section>
              )}
            </div>
          </div>
        </div>

        <div className="adv-foot">
          <button
            type="button"
            className="reset-btn"
            disabled={props.activeCount === 0}
            onClick={() => onChange({
              min_stars: "", max_stars: "", min_forks: "", max_forks: "", min_gain: "", trended: false,
              ...(s.sort.startsWith("gain_") ? {} : { gain_days: DEFAULTS.gain_days }),
              pushed_after: "", pushed_before: "", created_after: "",
              with_readme: false, mentions_paper: false, licensed_only: false,
              money: [], licenses: [], license_kinds: [],
            })}
          >
            <IconReset size={12} />
            <span>Clear advanced</span>
          </button>
          <button type="button" className="btn adv-done" onClick={props.onClose}>
            {props.resultCount != null ? `Show ${props.resultCount.toLocaleString()} repos` : "Done"}
          </button>
        </div>
      </div>
    </>
  );
}

/** How many filters the Advanced panel holds (excludes top-bar Topics, Lists, Language and Saved). */
function advancedCount(s: ListState): number {
  return [
    s.min_stars || s.max_stars, s.min_forks || s.max_forks, s.min_gain, s.trended, s.pushed_after, s.pushed_before,
    s.created_after, s.with_readme, s.mentions_paper, s.licensed_only,
  ].filter(Boolean).length
    + s.licenses.length + s.license_kinds.length + s.money.length;
}

function showingSaved(s: ListState, savedRepos: string[]): boolean {
  return savedRepos.length > 0 && s.names.length === savedRepos.length && savedRepos.every((r) => s.names.includes(r));
}

type OpenPopover = null | "topics" | "lists" | "language" | "advanced";

/** The filter controls in the top bar: Topics, Lists, Language, Trending, Saved, Advanced and Sort. */
export default function Filters(props: {
  state: ListState;
  facets: Facets | undefined;
  onChange: Patch;
  unlicensedKept?: boolean;
  savedRepos?: string[];
  resultCount?: number;
}) {
  const { state: s, facets, onChange, savedRepos = [] } = props;
  const [open, setOpen] = useState<OpenPopover>(null);

  useEffect(() => {
    if (s.view === "trending") setOpen(null);
  }, [s.view]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const count = advancedCount(s);
  const isShowingSaved = showingSaved(s, savedRepos);
  const inTrending = s.view === "trending";
  const searching = s.q.trim() !== "" || s.within.length > 0;
  const currentSort = (s.sort === "relevance" && !searching ? "" : s.sort) || (searching ? "relevance" : "stars");
  const toggleOpen = (id: Exclude<OpenPopover, null>) => setOpen((cur) => (cur === id ? null : id));

  return (
    <div className="topbar-filters" role="group" aria-label="Filters and sort">
      {!inTrending && (
        <>
          <FacetPill
            label="Topics"
            title="Filter by GitHub topics"
            icon={<IconHash size={13} />}
            tint="topic"
            items={facets?.topics ?? []}
            selected={s.topics}
            kind="topics"
            state={s}
            open={open === "topics"}
            onToggle={() => toggleOpen("topics")}
            onClose={() => setOpen(null)}
            onChange={(topics) => onChange({ topics })}
          />

          <FacetPill
            label="Lists"
            title="Filter by curated Awesome lists"
            icon={<IconAward size={13} />}
            tint="list"
            items={facets?.lists ?? []}
            selected={s.in_lists}
            kind="lists"
            state={s}
            open={open === "lists"}
            onToggle={() => toggleOpen("lists")}
            onClose={() => setOpen(null)}
            onChange={(in_lists) => onChange({ in_lists })}
          />

          <FacetPill
            label="Language"
            title="Filter by programming language"
            icon={<IconCode size={13} />}
            items={facets?.languages ?? []}
            selected={s.languages}
            showColorDot
            state={s}
            open={open === "language"}
            onToggle={() => toggleOpen("language")}
            onClose={() => setOpen(null)}
            onChange={(languages) => onChange({ languages })}
          />
        </>
      )}

      <button
        type="button"
        className={`filter-pill filter-pill--trend ${inTrending ? "active" : ""}`}
        title="GitHub Trending repositories and developers"
        aria-pressed={inTrending}
        onClick={() => onChange({ view: inTrending ? "list" : "trending" })}
      >
        <IconTrendingUp size={13} />
        <span className="topbar-filter-label">Trending</span>
      </button>

      {savedRepos.length > 0 && (
        <button
          type="button"
          className={`filter-pill ${!inTrending && isShowingSaved ? "active" : ""}`}
          title="Show your bookmarked repositories"
          onClick={() => onChange({ view: "list", names: isShowingSaved ? [] : savedRepos })}
        >
          <IconBookmark size={13} filled={!inTrending && isShowingSaved} />
          <span className="topbar-filter-label">Saved</span>
          <span className="pill-badge">{savedRepos.length}</span>
        </button>
      )}

      {!inTrending && (
        <>
          <button
            type="button"
            className={`filter-pill adv-trigger ${open === "advanced" ? "open" : ""} ${count > 0 ? "active" : ""}`}
            aria-expanded={open === "advanced"}
            title="Quality, license, stars, momentum, activity and business signals"
            onClick={() => toggleOpen("advanced")}
          >
            <IconSliders size={13} />
            <span className="topbar-filter-label">Advanced</span>
            {count > 0 && <span className="pill-badge">{count}</span>}
            <IconChevronDown size={12} className="chev" />
          </button>

          <div className="filter-sort-wrap">
            <span className="sort-icon-cue"><IconSort size={12} /></span>
            <select
              className="filter-sort-select"
              aria-label="Sort repositories"
              value={currentSort}
              onChange={(e) => {
                const nextSort = e.target.value;
                const win = /^gain_(1|7|30)d$/.exec(nextSort);
                onChange(win ? { sort: nextSort, gain_days: win[1] } : { sort: nextSort });
              }}
            >
              {SORTS.filter(([v]) => v !== "relevance" || searching).map(([v, label]) => (
                <option key={v} value={v}>{label}</option>
              ))}
            </select>
          </div>
        </>
      )}

      {/* in <body>: the top bar's backdrop-filter would otherwise trap the fixed overlay inside it */}
      {!inTrending && open === "advanced" && createPortal(
        <AdvancedPanel
          state={s}
          facets={facets}
          onChange={onChange}
          unlicensedKept={props.unlicensedKept}
          activeCount={count}
          resultCount={props.resultCount}
          onClose={() => setOpen(null)}
        />,
        document.body,
      )}
    </div>
  );
}

type ChipKind = "topic" | "list" | "lang" | "trend" | "other";

/** The filters in effect, each removable, above the results. */
export function ActiveFilters(props: { state: ListState; onChange: Patch; savedRepos?: string[] }) {
  const { state: s, onChange, savedRepos = [] } = props;
  const hasStars = Boolean(s.min_stars || s.max_stars);
  const hasForks = Boolean(s.min_forks || s.max_forks);
  const gainWindow = GAIN_WINDOWS.find(([d]) => d === s.gain_days)?.[2] ?? "1d (daily)";

  const chips: { key: string; kind: ChipKind; label: string; title?: string; dot?: string; clear: () => void }[] = [
    ...s.within.map((kw, idx) => ({
      key: `within-${idx}-${kw}`,
      kind: "other" as const,
      label: `"${kw}" ›`,
      title: `Narrowed by "${kw}" (name or README) — click to remove`,
      clear: () => onChange({ within: s.within.filter((_, i) => i !== idx) }),
    })),
    ...(s.readme && s.q.trim() !== ""
      ? [{ key: "search-readme", kind: "other" as const, label: "Searching READMEs", clear: () => onChange({ readme: false }) }]
      : []),
    ...(s.names.length > 0
      ? [{
          key: "names",
          kind: "other" as const,
          label: showingSaved(s, savedRepos) ? `Saved (${s.names.length})` : `${s.names.length} selected repos`,
          clear: () => onChange({ names: [] }),
        }]
      : []),
    ...s.topics.map((v) => ({
      key: `topic-${v}`,
      kind: "topic" as const,
      label: `#${v}`,
      clear: () => onChange({ topics: s.topics.filter((x) => x !== v) }),
    })),
    ...s.in_lists.map((l) => ({
      key: `list:${l}`,
      kind: "list" as const,
      label: `In ${l.split("/").pop()}`,
      clear: () => onChange({ in_lists: s.in_lists.filter((x) => x !== l) }),
    })),
    ...s.languages.map((v) => ({
      key: `lang-${v}`,
      kind: "lang" as const,
      label: v,
      dot: langColor(v),
      clear: () => onChange({ languages: s.languages.filter((x) => x !== v) }),
    })),
    ...(s.trended
      ? [{
          key: "trended",
          kind: "trend" as const,
          label: "Trended on GitHub",
          clear: () => onChange({ trended: false }),
        }]
      : []),
    ...s.license_kinds.map((v) => ({
      key: `kind-${v}`,
      kind: "other" as const,
      label: `License: ${v}`,
      clear: () => onChange({ license_kinds: s.license_kinds.filter((x) => x !== v) }),
    })),
    ...s.licenses.map((v) => ({
      key: `lic-${v}`,
      kind: "other" as const,
      label: v,
      clear: () => onChange({ licenses: s.licenses.filter((x) => x !== v) }),
    })),
    ...(hasStars
      ? [{ key: "stars", kind: "other" as const, label: `★ ${rangeText(s.min_stars, s.max_stars)}`, clear: () => onChange({ min_stars: "", max_stars: "" }) }]
      : []),
    ...(hasForks
      ? [{ key: "forks", kind: "other" as const, label: `Forks ${rangeText(s.min_forks, s.max_forks)}`, clear: () => onChange({ min_forks: "", max_forks: "" }) }]
      : []),
    ...(s.min_gain
      ? [{ key: "gain", kind: "other" as const, label: `+${Number(s.min_gain).toLocaleString()} ★ / ${gainWindow}`, clear: () => onChange({ min_gain: "" }) }]
      : []),
    ...s.money.map((m) => ({
      key: `money:${m}`,
      kind: "other" as const,
      label: `Business: ${m.replace("_", " ")}`,
      clear: () => onChange({ money: s.money.filter((x) => x !== m) }),
    })),
    ...(s.mentions_paper
      ? [{ key: "paper", kind: "other" as const, label: "Mentions a paper", clear: () => onChange({ mentions_paper: false }) }]
      : []),
    ...(s.with_readme
      ? [{ key: "readme", kind: "other" as const, label: "Has a README", clear: () => onChange({ with_readme: false }) }]
      : []),
    ...(s.licensed_only
      ? [{ key: "licensed", kind: "other" as const, label: "Licensed only", clear: () => onChange({ licensed_only: false }) }]
      : []),
    ...(s.pushed_after
      ? [{ key: "pushed_after", kind: "other" as const, label: `Updated ≥ ${s.pushed_after}`, clear: () => onChange({ pushed_after: "" }) }]
      : []),
    ...(s.pushed_before
      ? [{ key: "pushed_before", kind: "other" as const, label: `Updated < ${s.pushed_before}`, clear: () => onChange({ pushed_before: "" }) }]
      : []),
    ...(s.created_after
      ? [{ key: "created_after", kind: "other" as const, label: `Created ≥ ${s.created_after}`, clear: () => onChange({ created_after: "" }) }]
      : []),
  ];
  if (chips.length === 0) return null;

  return (
    <div className="active-chips-row" aria-label="Active filters">
      {chips.map((c) => (
        <button key={c.key} className={`chip on chip--${c.kind}`} title={c.title} onClick={c.clear}>
          {c.dot && <span className="lang-dot" style={{ backgroundColor: c.dot }} />}
          <span>{c.label}</span>
          <span className="chip-x">×</span>
        </button>
      ))}
      <button
        type="button"
        className="reset-btn"
        onClick={() =>
          onChange({
            ...DEFAULTS,
            q: s.q,
            sort: !s.q.trim() && s.sort === "relevance" ? "" : s.sort,
            repo: s.repo,
          })
        }
      >
        <IconReset size={12} />
        <span>Clear all</span>
      </button>
    </div>
  );
}
