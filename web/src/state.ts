import { useCallback, useEffect, useRef, useState } from "react";
import type { DiscoverProfileId, TrendingSince } from "./types";

export const MAX_WITHIN = 8;
export const MAX_WITHIN_LEN = 100;

/** All list filters live in the URL so a view can be bookmarked. */
export interface ListState {
  view: "discover" | "topics" | "lists" | "languages" | "list" | "trending";
  focus: string; // "" = directory home; a topic, owner/list or language when drilled into a hub
  tsince: TrendingSince;
  theme: string;
  seed: string;
  q: string;
  within: string[]; // locked search keywords narrowed sequentially (name or README)
  readme: boolean; // also match keywords inside READMEs (opt-in)
  sort: string;
  page: number;
  languages: string[];
  topics: string[];
  licenses: string[];
  license_kinds: string[];
  names: string[];
  money: string[]; // business-model hints: hosted_cloud, enterprise, pricing, support_consulting, sponsors
  owner: string; // only this GitHub user's or organization's repos
  in_lists: string[]; // Awesome lists (owner/repo) the repo must be in
  min_stars: string;
  max_stars: string;
  min_forks: string;
  max_forks: string;
  created_after: string;
  pushed_after: string;
  pushed_before: string;
  with_readme: boolean;
  mentions_paper: boolean; // README links to an arXiv paper
  trended: boolean; // appeared on GitHub Trending in the last 30 days
  licensed_only: boolean; // only offered when unlicensed repos are collected
  min_gain: string;
  gain_days: string; // "1" (daily), "7" (weekly) or "30" (monthly): the window min_gain is measured over
  repo: string; // repo open in the drawer
  profile: DiscoverProfileId; // Discover profile (shelf lineup)
  dlanguages: string[]; // Discover language lens
  dpermissive: boolean; // Discover lens: permissive / commercial-safe licenses
  dactive: boolean; // Discover lens: pushed within 30 days
}

export const PROFILE_STORAGE_KEY = "ossdex.discoverProfile";
export const PROFILE_IDS: readonly DiscoverProfileId[] = ["all", "founder", "ai", "dev", "learn", "solutions"];

export function isProfileId(v: unknown): v is DiscoverProfileId {
  return typeof v === "string" && (PROFILE_IDS as readonly string[]).includes(v);
}

function savedProfile(): DiscoverProfileId {
  try {
    const v = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (isProfileId(v)) return v;
  } catch {
    // storage unavailable
  }
  return "all";
}

export const DEFAULTS: ListState = {
  view: "discover",
  focus: "",
  tsince: "daily",
  theme: "",
  seed: "",
  q: "",
  within: [],
  readme: false,
  sort: "",
  page: 1,
  languages: [],
  topics: [],
  licenses: [],
  license_kinds: [],
  names: [],
  in_lists: [],
  owner: "",
  money: [],
  min_stars: "",
  max_stars: "",
  min_forks: "",
  max_forks: "",
  created_after: "",
  pushed_after: "",
  pushed_before: "",
  with_readme: false,
  mentions_paper: false,
  trended: false,
  licensed_only: false,
  min_gain: "",
  gain_days: "1",
  repo: "",
  profile: "all",
  dlanguages: [],
  dpermissive: false,
  dactive: false,
};

const LISTS = ["within", "languages", "topics", "licenses", "license_kinds", "names", "in_lists", "money", "dlanguages"] as const;
const BOOLS = ["readme", "with_readme", "licensed_only", "mentions_paper", "trended", "dpermissive", "dactive"] as const;
const LIST_PARAMS = [
  "q", "within", "readme", "sort", "page",
  "languages", "topics", "licenses", "license_kinds", "names", "in_lists", "money", "owner",
  "min_stars", "max_stars", "min_forks", "max_forks",
  "created_after", "pushed_after", "pushed_before",
  "with_readme", "mentions_paper", "trended", "licensed_only", "min_gain", "gain_days",
] as const;
export const EXPLORE_VIEWS: readonly ListState["view"][] = ["topics", "lists", "languages"];
const DISCOVER_STAY_KEYS = new Set<keyof ListState>([
  "focus", "repo", "theme", "seed", "view", "page", "profile", "dlanguages", "dpermissive", "dactive",
]);

export function parse(search: string): ListState {
  const p = new URLSearchParams(search);
  const s: ListState = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS) as (keyof ListState)[]) {
    if (k === "within") {
      s.within = p.getAll("within").map((x) => x.trim()).filter(Boolean).slice(0, MAX_WITHIN);
    } else if ((LISTS as readonly string[]).includes(k)) {
      (s as unknown as Record<string, string[]>)[k] = p.getAll(k);
    } else if ((BOOLS as readonly string[]).includes(k)) {
      if (p.has(k)) (s as unknown as Record<string, boolean>)[k] = p.get(k) === "1";
    } else if (k === "page") {
      s.page = Math.max(1, Number(p.get("page")) || 1);
    } else if (k === "view") {
      if (p.has("view")) {
        const v = p.get("view");
        s.view = v === "trending" || v === "list" || v === "topics" || v === "lists" || v === "languages"
          ? v
          : "discover";
      } else {
        s.view = LIST_PARAMS.some((param) => p.has(param)) ? "list" : "discover";
      }
    } else if (k === "repo") {
      const v = p.get("repo") ?? "";
      s.repo = /^[^/]+\/[^/]+$/.test(v) ? v : ""; // exactly owner/name, never another API path
    } else if (k === "profile") {
      const v = p.get("profile");
      s.profile = isProfileId(v) ? v : savedProfile();
    } else if (k === "tsince") {
      const v = p.get("tsince");
      s.tsince = v === "weekly" || v === "monthly" ? v : "daily";
    } else if (p.has(k)) {
      (s as unknown as Record<string, string>)[k] = p.get(k) ?? "";
    }
  }
  return s;
}

/** Query string for the page URL (`withUi`) or for the API (without UI-only keys). */
export function serialize(s: ListState, withUi: boolean): URLSearchParams {
  const p = new URLSearchParams();
  for (const k of Object.keys(DEFAULTS) as (keyof ListState)[]) {
    if (
      !withUi &&
      (k === "repo" || k === "focus" || k === "page" || k === "view" || k === "tsince" || k === "theme" || k === "seed" ||
        k === "profile" || k === "dlanguages" || k === "dpermissive" || k === "dactive")
    ) {
      continue;
    }
    const v = s[k];
    if (k === "focus" && !EXPLORE_VIEWS.includes(s.view)) continue;
    if (k === "profile") {
      if (v !== "all") p.set(k, v as string);
      continue;
    }
    if (Array.isArray(v)) v.forEach((x) => p.append(k, x));
    else if (typeof v === "boolean") {
      if (v !== DEFAULTS[k]) p.set(k, v ? "1" : "0");
    } else if (typeof v === "number") {
      if (v !== DEFAULTS[k]) p.set(k, String(v));
    } else if (v !== "" && v !== DEFAULTS[k]) p.set(k, v);
  }
  // the API wants real booleans
  if (!withUi) {
    for (const b of BOOLS) if (p.has(b)) p.set(b, p.get(b) === "1" ? "true" : "false");
    if (!s.q.trim()) p.delete("readme");
    // the API's own gain_days default (7) differs from ours (1), so always say which window min_gain means
    if (s.min_gain) p.set("gain_days", s.gain_days);
  }
  return p;
}

/** API filters for facets: the list filters minus the search-only keys facets ignore. */
export function facetFilters(s: ListState): URLSearchParams {
  const p = serialize(s, false);
  for (const k of ["q", "within", "readme", "sort"]) p.delete(k);
  return p;
}

export function useListState(): [ListState, (patch: Partial<ListState>, resetPage?: boolean) => void] {
  const [state, setState] = useState<ListState>(() => parse(window.location.search));
  const prevNavRef = useRef({ view: state.view, theme: state.theme, focus: state.focus, owner: state.owner });
  const dirtyRef = useRef(false);

  useEffect(() => {
    const onPop = () => {
      dirtyRef.current = false;
      const next = parse(window.location.search);
      prevNavRef.current = { view: next.view, theme: next.theme, focus: next.focus, owner: next.owner };
      setState(next);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    const prevNav = prevNavRef.current;
    prevNavRef.current = { view: state.view, theme: state.theme, focus: state.focus, owner: state.owner };
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    const qs = serialize(state, true).toString();
    const url = qs ? `?${qs}` : window.location.pathname;
    if (state.view !== prevNav.view || state.theme !== prevNav.theme || state.focus !== prevNav.focus || state.owner !== prevNav.owner) {
      window.history.pushState(null, "", url);
    } else {
      window.history.replaceState(null, "", url);
    }
  }, [state]);

  const update = useCallback((patch: Partial<ListState>, resetPage = true) => {
    dirtyRef.current = true;
    setState((prev) => {
      let next: ListState = { ...prev, ...patch };
      if (next.view === "discover" && prev.view !== "discover") {
        // Entering Discover clears prior list/search filters so reloadable Discover URLs stay clean.
        next = {
          ...DEFAULTS,
          tsince: prev.tsince,
          seed: prev.seed,
          repo: prev.repo,
          profile: prev.profile,
          dlanguages: prev.dlanguages,
          dpermissive: prev.dpermissive,
          dactive: prev.dactive,
          ...patch,
          view: "discover",
        };
      } else if (
        prev.view === "discover" &&
        !("view" in patch) &&
        (Object.keys(patch) as (keyof ListState)[]).some((k) => !DISCOVER_STAY_KEYS.has(k))
      ) {
        next.view = "list";
      }
      if (resetPage && !("page" in patch)) next.page = 1;
      return next;
    });
  }, []);

  return [state, update];
}
