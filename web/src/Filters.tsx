import { useEffect, useRef, useState } from "react";
import { useFacetValues } from "./api";
import type { Facet, Facets } from "./types";
import type { ListState } from "./state";
import { DEFAULTS } from "./state";
import { langColor } from "./ago";
import {
  IconLayoutList,
  IconBookmark,
  IconCheck,
  IconChevronDown,
  IconCode,
  IconCompass,
  IconHash,
  IconLayoutGrid,
  IconReset,
  IconShieldCheck,
  IconSparkles,
  IconTrendingUp,
  IconX,
} from "./icons";

type Patch = (p: Partial<ListState>, resetPage?: boolean) => void;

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

const STAR_PRESETS = [1000, 5000, 10000, 50000];
const FORK_PRESETS = [100, 500, 1000, 5000];
const GAIN_PRESETS = [10, 50, 100, 500];

const GAIN_WINDOWS: [string, string, string][] = [
  ["1", "Day", "1d (daily)"],
  ["7", "Week", "7d (weekly)"],
  ["30", "Month", "30d (monthly)"],
];

const UPDATED_PRESETS: { id: string; label: string; chip: string; kind: "after" | "before"; days: number }[] = [
  { id: "30d", label: "Within 30 days", chip: "Updated within 30 days", kind: "after", days: 30 },
  { id: "6m", label: "Within 6 months", chip: "Updated within 6 months", kind: "after", days: 182 },
  { id: "1y", label: "Within 1 year", chip: "Updated within 1 year", kind: "after", days: 365 },
  { id: "stale1y", label: "Inactive 1+ year", chip: "Inactive 1+ year", kind: "before", days: 365 },
];

const CREATED_PRESETS: { id: string; label: string; chip: string; days: number }[] = [
  { id: "30d", label: "Within 30 days", chip: "Created within 30 days", days: 30 },
  { id: "90d", label: "Within 90 days", chip: "Created within 90 days", days: 90 },
  { id: "1y", label: "Within 1 year", chip: "Created within 1 year", days: 365 },
  { id: "3y", label: "Within 3 years", chip: "Created within 3 years", days: 1095 },
];

const MONEY_SIGNALS: [string, string][] = [
  ["sponsors", "Sponsors"],
  ["hosted_cloud", "Hosted cloud"],
  ["enterprise", "Enterprise"],
  ["support_consulting", "Support & consulting"],
  ["pricing", "Pricing"],
];

const MONEY_LABELS: Record<string, string> = Object.fromEntries(MONEY_SIGNALS);

function moneyLabel(id: string): string {
  return MONEY_LABELS[id] ?? id.replace(/_/g, " ");
}

function formatMinCount(n: number): string {
  return n >= 1000 ? `${n / 1000}k+` : `${n}+`;
}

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
                aria-pressed={isSel}
                onClick={() => toggle(f.value)}
              >
                <span className="facet-name" title={f.value}>
                  {showColorDot && <span className="lang-dot" style={{ backgroundColor: langColor(f.value) }} />}
                  <span className="facet-text">{f.value}</span>
                </span>
                <span className="count">{isSel ? <IconCheck size={14} /> : f.count.toLocaleString()}</span>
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

function ThresholdField(props: {
  label: string;
  min: string;
  max: string;
  presets: number[];
  onChange: (min: string, max: string) => void;
}) {
  const { label, min, max, presets } = props;
  const hasValue = Boolean(min || max);
  const matchedPreset = !max && presets.some((p) => min === String(p));
  const customText = hasValue && !matchedPreset ? rangeText(min, max) : "";
  // A reversed range would match nothing, so swap it.
  const commit = (lo: string, hi: string) =>
    props.onChange(...((lo && hi && Number(lo) > Number(hi) ? [hi, lo] : [lo, hi]) as [string, string]));
  return (
    <div className="adv-field">
      <div className="adv-field-head">
        <span className="adv-label">{label}</span>
        {hasValue && (
          <span className="adv-field-meta">
            {customText && <span className="adv-custom-val">{customText}</span>}
            <button type="button" className="adv-field-clear" onClick={() => props.onChange("", "")}>
              Clear
            </button>
          </span>
        )}
      </div>
      <div className="preset-grid">
        {presets.map((p) => {
          const on = min === String(p) && !max;
          return (
            <button
              key={p}
              type="button"
              className={`preset-btn ${on ? "active" : ""}`}
              aria-pressed={on}
              onClick={() => props.onChange(on ? "" : String(p), "")}
            >
              {formatMinCount(p)}
            </button>
          );
        })}
      </div>
      <div className="adv-range">
        <RangeInput label={`${label} from`} placeholder="From" value={min} onCommit={(v) => commit(v, max)} />
        <span aria-hidden="true">–</span>
        <RangeInput label={`${label} to`} placeholder="To" value={max} onCommit={(v) => commit(min, v)} />
      </div>
    </div>
  );
}

/** A digits-only box that applies on blur or Enter, so typing doesn't refetch on every keystroke. */
function RangeInput(props: { label: string; placeholder: string; value: string; onCommit: (v: string) => void }) {
  const [draft, setDraft] = useState(props.value);
  useEffect(() => setDraft(props.value), [props.value]);
  const apply = () => {
    const v = draft.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
    setDraft(v);
    if (v !== props.value) props.onCommit(v);
  };
  return (
    <input
      className="adv-range-input"
      type="text"
      inputMode="numeric"
      aria-label={props.label}
      placeholder={props.placeholder}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={apply}
      onKeyDown={(e) => {
        if (e.key === "Enter") apply();
      }}
    />
  );
}

function UpdatedField(props: {
  pushedAfter: string;
  pushedBefore: string;
  onChange: (patch: { pushed_after: string; pushed_before: string }) => void;
}) {
  const { pushedAfter, pushedBefore, onChange } = props;
  const hasValue = Boolean(pushedAfter || pushedBefore);
  const activePreset = UPDATED_PRESETS.find((p) =>
    p.kind === "after"
      ? pushedAfter === daysAgo(p.days) && !pushedBefore
      : pushedBefore === daysAgo(p.days) && !pushedAfter,
  );
  const customParts = [
    pushedAfter ? `≥ ${pushedAfter}` : "",
    pushedBefore ? `< ${pushedBefore}` : "",
  ].filter(Boolean);
  const customText = hasValue && !activePreset ? customParts.join(" ") : "";

  return (
    <div className="adv-field">
      <div className="adv-field-head">
        <span className="adv-label">Last updated</span>
        {hasValue && (
          <span className="adv-field-meta">
            {customText && <span className="adv-custom-val">{customText}</span>}
            <button
              type="button"
              className="adv-field-clear"
              onClick={() => onChange({ pushed_after: "", pushed_before: "" })}
            >
              Clear
            </button>
          </span>
        )}
      </div>
      <div className="preset-grid preset-grid--2">
        {UPDATED_PRESETS.map((p) => {
          const on = activePreset?.id === p.id;
          return (
            <button
              key={p.id}
              type="button"
              className={`preset-btn ${on ? "active" : ""}`}
              aria-pressed={on}
              onClick={() =>
                onChange(
                  on
                    ? { pushed_after: "", pushed_before: "" }
                    : p.kind === "after"
                      ? { pushed_after: daysAgo(p.days), pushed_before: "" }
                      : { pushed_after: "", pushed_before: daysAgo(p.days) },
                )
              }
            >
              {p.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function CreatedField(props: { createdAfter: string; onChange: (created_after: string) => void }) {
  const { createdAfter, onChange } = props;
  const activePreset = CREATED_PRESETS.find((p) => createdAfter === daysAgo(p.days));
  const customText = createdAfter && !activePreset ? `≥ ${createdAfter}` : "";

  return (
    <div className="adv-field">
      <div className="adv-field-head">
        <span className="adv-label">Created</span>
        {createdAfter && (
          <span className="adv-field-meta">
            {customText && <span className="adv-custom-val">{customText}</span>}
            <button type="button" className="adv-field-clear" onClick={() => onChange("")}>
              Clear
            </button>
          </span>
        )}
      </div>
      <div className="preset-grid preset-grid--2">
        {CREATED_PRESETS.map((p) => {
          const on = activePreset?.id === p.id;
          return (
            <button
              key={p.id}
              type="button"
              className={`preset-btn ${on ? "active" : ""}`}
              aria-pressed={on}
              onClick={() => onChange(on ? "" : daysAgo(p.days))}
            >
              {p.label}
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
  /** Render in the page flow (the Browse all workbench) instead of as a floating overlay. */
  inline?: boolean;
}) {
  const { state: s, facets, onChange } = props;
  const [facetOpen, setFacetOpen] = useState<string | null>(null);
  const [showSpecificLicenses, setShowSpecificLicenses] = useState(s.licenses.length > 0);
  const toggleLicenseKind = (kind: string) =>
    onChange({
      license_kinds: s.license_kinds.includes(kind)
        ? s.license_kinds.filter((k) => k !== kind)
        : [...s.license_kinds, kind],
    });
  const toggleMoney = (signal: string) =>
    onChange({
      money: s.money.includes(signal)
        ? s.money.filter((m) => m !== signal)
        : [...s.money, signal],
    });
  const trendedHint = facets?.trended != null
    ? `Appeared in trending in the last 30 days (${facets.trended.toLocaleString()} repos)`
    : "On GitHub Trending in the last 30 days";
  const matchedGainPreset = GAIN_PRESETS.some((p) => s.min_gain === String(p));
  const customGainText = s.min_gain && !matchedGainPreset ? `+${Number(s.min_gain).toLocaleString()}` : "";

  const moneyFacets = facets?.money ?? [];
  const moneyCounts = new Map(moneyFacets.map((f) => [f.value, f.count]));
  const presentMoney = new Set([...moneyCounts.keys(), ...s.money]);
  const orderedMoneyIds = [
    ...MONEY_SIGNALS.map(([id]) => id).filter((id) => presentMoney.has(id)),
    ...[...presentMoney].filter((id) => !(id in MONEY_LABELS)),
  ];
  const moneyItems: Facet[] = orderedMoneyIds.map((id) => ({
    value: id,
    count: moneyCounts.get(id) ?? 0,
  }));

  return (
    <>
      {!props.inline && <div className="adv-backdrop" onClick={props.onClose} />}
      <div
        className={props.inline ? "adv-panel adv-inline-deck" : "adv-panel"}
        role="region"
        aria-label="Advanced filters"
      >
        {!props.inline && (
          <div className="popover-mobile-head">
            <span className="popover-mobile-title">Advanced filters</span>
            <button type="button" className="popover-mobile-close" onClick={props.onClose} aria-label="Close advanced filters">
              <IconX size={15} />
            </button>
          </div>
        )}

        <div className="adv-body">
          <div className="adv-grid">
            <div className="adv-col">
              <section className="adv-section" aria-label="Topics, lists and language">
                <h3 className="adv-legend">Topics, lists &amp; language</h3>
                {([
                  ["Topics", facets?.topics ?? [], s.topics, "topics", (topics: string[]) => onChange({ topics })],
                  ["Lists", facets?.lists ?? [], s.in_lists, "lists", (in_lists: string[]) => onChange({ in_lists })],
                  ["Language", facets?.languages ?? [], s.languages, undefined, (languages: string[]) => onChange({ languages })],
                ] as const).map(([label, items, selected, kind, set]) => (
                  <div className="adv-disclosure-wrap" key={label}>
                    <button
                      type="button"
                      className={`adv-disclosure ${facetOpen === label ? "open" : ""}`}
                      aria-expanded={facetOpen === label}
                      onClick={() => setFacetOpen((v) => (v === label ? null : label))}
                    >
                      <span>
                        {label}
                        {selected.length > 0 && <span className="adv-disclosure-count"> ({selected.length})</span>}
                      </span>
                      <IconChevronDown size={12} className="chev" />
                    </button>
                    {facetOpen === label && (
                      <FacetMenu
                        title={label}
                        items={items}
                        selected={selected}
                        kind={kind}
                        state={s}
                        showColorDot={label === "Language"}
                        onChange={set}
                      />
                    )}
                  </div>
                ))}
              </section>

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
                          {checked && <IconCheck className="kind-check" size={14} />}
                        </div>
                        <span className="kind-hint">{k.hint}</span>
                      </button>
                    );
                  })}
                </div>
                {((facets?.licenses && facets.licenses.length > 0) || s.licenses.length > 0) && (
                  <div className="adv-disclosure-wrap">
                    <button
                      type="button"
                      className={`adv-disclosure ${showSpecificLicenses ? "open" : ""}`}
                      aria-expanded={showSpecificLicenses}
                      onClick={() => setShowSpecificLicenses((v) => !v)}
                    >
                      <span>
                        Specific licenses
                        {s.licenses.length > 0 && <span className="adv-disclosure-count"> ({s.licenses.length})</span>}
                      </span>
                      <IconChevronDown size={12} className="chev" />
                    </button>
                    {showSpecificLicenses && (
                      <FacetMenu
                        title="Specific licenses"
                        items={facets?.licenses ?? []}
                        selected={s.licenses}
                        onChange={(licenses) => onChange({ licenses })}
                      />
                    )}
                  </div>
                )}
              </section>
            </div>

            <div className="adv-col">
              <section className="adv-section" aria-label="Popularity">
                <h3 className="adv-legend">Popularity</h3>
                <ThresholdField
                  label="Stars"
                  min={s.min_stars}
                  max={s.max_stars}
                  presets={STAR_PRESETS}
                  onChange={(min_stars, max_stars) => onChange({ min_stars, max_stars })}
                />
                <ThresholdField
                  label="Forks"
                  min={s.min_forks}
                  max={s.max_forks}
                  presets={FORK_PRESETS}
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
                  <div className="adv-field-head adv-field-head--gain">
                    <span className="adv-label-group">
                      <span className="adv-label">Star gain</span>
                      {s.min_gain && (
                        <span className="adv-field-meta">
                          {customGainText && <span className="adv-custom-val">{customGainText}</span>}
                          <button type="button" className="adv-field-clear" onClick={() => onChange({ min_gain: "" })}>
                            Clear
                          </button>
                        </span>
                      )}
                    </span>
                    <div
                      className={`segmented segmented--compact ${s.min_gain ? "" : "segmented--muted"}`}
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
                          aria-pressed={on}
                          onClick={() => onChange({ min_gain: on ? "" : String(p) })}
                        >
                          {`+${p}`}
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
                <UpdatedField
                  pushedAfter={s.pushed_after}
                  pushedBefore={s.pushed_before}
                  onChange={(patch) => onChange(patch)}
                />
                <CreatedField
                  createdAfter={s.created_after}
                  onChange={(created_after) => onChange({ created_after })}
                />
              </section>

              {moneyItems.length > 0 && (
                <section className="adv-section" aria-label="Business signals">
                  <div className="adv-field-head">
                    <h3 className="adv-legend"><IconSparkles size={12} /> Business signals</h3>
                    {s.money.length > 0 && (
                      <button type="button" className="adv-field-clear" onClick={() => onChange({ money: [] })}>
                        Clear
                      </button>
                    )}
                  </div>
                  <div className="adv-signal-list">
                    {moneyItems.map((m) => {
                      const checked = s.money.includes(m.value);
                      return (
                        <button
                          key={m.value}
                          type="button"
                          className={`adv-signal-btn ${checked ? "active" : ""}`}
                          aria-pressed={checked}
                          onClick={() => toggleMoney(m.value)}
                        >
                          <span className="adv-signal-name">{moneyLabel(m.value)}</span>
                          <span className="count">{checked ? <IconCheck size={14} /> : m.count.toLocaleString()}</span>
                        </button>
                      );
                    })}
                  </div>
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

/** How many filters the Advanced panel holds (excludes the top-bar page pills and Saved). */
export function advancedCount(s: ListState): number {
  return [
    s.min_stars || s.max_stars, s.min_forks || s.max_forks, s.min_gain, s.trended,
    s.pushed_after || s.pushed_before, s.created_after,
    s.with_readme, s.mentions_paper, s.licensed_only,
  ].filter(Boolean).length
    + s.licenses.length + s.license_kinds.length + s.money.length
    + s.topics.length + s.in_lists.length + s.languages.length;
}

function showingSaved(s: ListState, savedRepos: string[]): boolean {
  return savedRepos.length > 0 && s.names.length === savedRepos.length && savedRepos.every((r) => s.names.includes(r));
}

/** The Advanced filters as an inline, collapsible deck (used inside the Browse all workbench). */
export function AdvancedDeck(props: {
  state: ListState;
  facets: Facets | undefined;
  onChange: Patch;
  unlicensedKept?: boolean;
  resultCount?: number;
  onClose: () => void;
}) {
  return <AdvancedPanel {...props} activeCount={advancedCount(props.state)} inline />;
}

/** The global top bar navigation: Discover, Topics, Lists, Languages, Trending, Browse all, Saved. */
export default function Filters(props: {
  state: ListState;
  onChange: Patch;
  savedRepos?: string[];
}) {
  const { state: s, onChange, savedRepos = [] } = props;
  const inTrending = s.view === "trending";
  const inDiscover = s.view === "discover";
  const inExplore = s.view === "topics" || s.view === "lists" || s.view === "languages";
  const isShowingSaved = showingSaved(s, savedRepos);
  const savedActive = !inTrending && !inDiscover && !inExplore && isShowingSaved;
  const browseActive = s.view === "list" && !savedActive;
  const browseCount = advancedCount(s) + (s.q.trim() ? 1 : 0) + s.within.length;
  const navigation = useRef<HTMLDivElement>(null);

  // Search shortcuts and history navigation can select an offscreen tab.
  useEffect(() => {
    const strip = navigation.current;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;
    strip.querySelector(".active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [s.view, savedActive]);

  return (
    <div ref={navigation} className="topbar-filters" role="group" aria-label="Navigation">
      <button
        type="button"
        className={`filter-pill ${inDiscover ? "active" : ""}`}
        title="Discover themed repositories"
        aria-pressed={inDiscover}
        onClick={() => onChange({ view: "discover", theme: "", focus: "" })}
      >
        <IconCompass size={16} />
        <span className="topbar-filter-label">Discover</span>
      </button>

      <button
        type="button"
        className={`filter-pill filter-pill--topic ${s.view === "topics" ? "active" : ""}`}
        title="Browse topics"
        aria-pressed={s.view === "topics"}
        onClick={() => onChange({ view: "topics", focus: "" }, false)}
      >
        <IconHash size={16} />
        <span className="topbar-filter-label">Topics</span>
      </button>

      <button
        type="button"
        className={`filter-pill filter-pill--list ${s.view === "lists" ? "active" : ""}`}
        title="Browse curated Awesome lists"
        aria-pressed={s.view === "lists"}
        onClick={() => onChange({ view: "lists", focus: "" }, false)}
      >
        <IconLayoutList size={16} />
        <span className="topbar-filter-label">Lists</span>
      </button>

      <button
        type="button"
        className={`filter-pill ${s.view === "languages" ? "active" : ""}`}
        title="Browse programming languages"
        aria-pressed={s.view === "languages"}
        onClick={() => onChange({ view: "languages", focus: "" }, false)}
      >
        <IconCode size={16} />
        <span className="topbar-filter-label">Languages</span>
      </button>

      <button
        type="button"
        className={`filter-pill filter-pill--trend ${inTrending ? "active" : ""}`}
        title="GitHub Trending repositories and developers"
        aria-pressed={inTrending}
        onClick={() => onChange({ view: "trending", focus: "" })}
      >
        <IconTrendingUp size={16} />
        <span className="topbar-filter-label">Trending</span>
      </button>

      <button
        type="button"
        className={`filter-pill ${browseActive ? "active" : ""}`}
        title="Search, filter and sort every repository"
        aria-pressed={browseActive}
        onClick={() => onChange({ view: "list", focus: "", ...(savedActive ? { names: [] } : {}) })}
      >
        <IconLayoutGrid size={16} />
        <span className="topbar-filter-label">Browse all</span>
        {browseActive && browseCount > 0 && <span className="pill-badge">{browseCount}</span>}
      </button>

      {savedRepos.length > 0 && (
        <button
          type="button"
          className={`filter-pill ${savedActive ? "active" : ""}`}
          title="Show your bookmarked repositories"
          aria-pressed={savedActive}
          onClick={() => onChange({ view: "list", focus: "", names: savedActive ? [] : savedRepos })}
        >
          <IconBookmark size={16} filled={savedActive} />
          <span className="topbar-filter-label">Saved</span>
          <span className="pill-badge">{savedRepos.length}</span>
        </button>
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
    ...(s.owner
      ? [{ key: "owner", kind: "other" as const, label: `${s.owner}/*`, clear: () => onChange({ owner: "" }) }]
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
      label: `License: ${LICENSE_KINDS.find((k) => k.id === v)?.label ?? v}`,
      clear: () => onChange({ license_kinds: s.license_kinds.filter((x) => x !== v) }),
    })),
    ...s.licenses.map((v) => ({
      key: `lic-${v}`,
      kind: "other" as const,
      label: v,
      clear: () => onChange({ licenses: s.licenses.filter((x) => x !== v) }),
    })),
    ...(hasStars
      ? [{ key: "stars", kind: "other" as const, label: `${rangeText(s.min_stars, s.max_stars)} stars`, clear: () => onChange({ min_stars: "", max_stars: "" }) }]
      : []),
    ...(hasForks
      ? [{ key: "forks", kind: "other" as const, label: `Forks ${rangeText(s.min_forks, s.max_forks)}`, clear: () => onChange({ min_forks: "", max_forks: "" }) }]
      : []),
    ...(s.min_gain
      ? [{ key: "gain", kind: "other" as const, label: `+${Number(s.min_gain).toLocaleString()} stars / ${gainWindow}`, clear: () => onChange({ min_gain: "" }) }]
      : []),
    ...s.money.map((m) => ({
      key: `money:${m}`,
      kind: "other" as const,
      label: `Business: ${moneyLabel(m)}`,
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
      ? [{
          key: "pushed_after",
          kind: "other" as const,
          label:
            UPDATED_PRESETS.find((p) => p.kind === "after" && daysAgo(p.days) === s.pushed_after)?.chip ??
            `Updated ≥ ${s.pushed_after}`,
          clear: () => onChange({ pushed_after: "" }),
        }]
      : []),
    ...(s.pushed_before
      ? [{
          key: "pushed_before",
          kind: "other" as const,
          label:
            UPDATED_PRESETS.find((p) => p.kind === "before" && daysAgo(p.days) === s.pushed_before)?.chip ??
            `Updated < ${s.pushed_before}`,
          clear: () => onChange({ pushed_before: "" }),
        }]
      : []),
    ...(s.created_after
      ? [{
          key: "created_after",
          kind: "other" as const,
          label:
            CREATED_PRESETS.find((p) => daysAgo(p.days) === s.created_after)?.chip ??
            `Created ≥ ${s.created_after}`,
          clear: () => onChange({ created_after: "" }),
        }]
      : []),
  ];
  if (chips.length === 0) return null;

  return (
    <div className="active-chips-row" aria-label="Active filters">
      {chips.map((c) => (
        <button key={c.key} className={`chip on chip--${c.kind}`} title={c.title} onClick={c.clear}>
          {c.dot && <span className="lang-dot" style={{ backgroundColor: c.dot }} />}
          <span>{c.label}</span>
          <IconX className="chip-x" size={12} />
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
