import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { serialize, type ListState } from "./state";
import type {
  DiscoverNiche,
  DiscoverResponse,
  Facet,
  ExploreLanguagesResponse,
  ExploreListCard,
  ExploreListDetail,
  ExploreTopicsResponse,
  Facets,
  Repo,
  RepoDetail,
  RepoPage,
  Status,
  TrendingDev,
  TrendingKind,
  TrendingRepo,
  TrendingResponse,
  TrendingSince,
} from "./types";

/** A non-2xx reply. `retryAfter` is the server's Retry-After in seconds, when it sent one. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    readonly retryAfter: number | null,
  ) {
    super(HttpError.describe(status, detail));
    this.name = "HttpError";
  }

  /** Overloaded (503) or rate limited (429): worth trying again after a pause. */
  get busy(): boolean {
    return this.status === 503 || this.status === 429;
  }

  private static describe(status: number, detail: string): string {
    if (status === 503) return "the server is busy right now. Please try again in a moment.";
    if (status === 429) return "too many requests. Please wait a moment and try again.";
    return detail ? `${detail} (${status})` : `HTTP ${status}`;
  }
}

/** Overloads and network failures heal on their own; other errors (4xx) will not. */
export function isTransient(err: unknown): boolean {
  if (err instanceof HttpError) return err.busy || err.status >= 500;
  return err instanceof TypeError; // fetch() rejects with a TypeError when the network fails
}

async function readDetail(r: Response): Promise<string> {
  const text = await r.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { detail?: unknown };
    if (typeof body.detail === "string") return body.detail;
  } catch {
    // not JSON: fall through to the raw text
  }
  return text.slice(0, 200);
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { signal });
  if (!r.ok) {
    const seconds = Number(r.headers.get("Retry-After"));
    const retryAfter = Number.isFinite(seconds) && seconds > 0 ? seconds : null;
    throw new HttpError(r.status, await readDetail(r), retryAfter);
  }
  return r.json() as Promise<T>;
}

export const fetchStatus = () => getJson<Status>("/api/status");
export const fetchRepos = (params: URLSearchParams, signal?: AbortSignal) =>
  getJson<RepoPage>(`/api/repos?${params}`, signal);
export const fetchFacets = (params: URLSearchParams, signal?: AbortSignal) =>
  getJson<Facets>(`/api/facets?${params}`, signal);
export const fetchRepo = (fullName: string) => getJson<RepoDetail>(`/api/repos/${fullName}`);
export const fetchSimilar = (fullName: string) =>
  getJson<{ repos: Repo[]; note?: string }>(`/api/repos/${fullName}/similar`);
export const fetchTrending = <K extends TrendingKind>(
  since: TrendingSince,
  kind: K,
  signal?: AbortSignal,
) =>
  getJson<TrendingResponse<K extends "repos" ? TrendingRepo : TrendingDev>>(
    `/api/trending?since=${since}&kind=${kind}&limit=50&backfill=1`,
    signal,
  );
export interface DiscoverOpts {
  theme?: string;
  themes?: string[];
  per?: number;
  languages?: string[];
  permissive_only?: boolean;
  active_only?: boolean;
}

function lensParams(params: URLSearchParams, opts: DiscoverOpts) {
  opts.languages?.forEach((l) => params.append("languages", l));
  if (opts.permissive_only) params.set("permissive_only", "true");
  if (opts.active_only) params.set("active_only", "true");
}

export const fetchDiscover = (seed: number, opts: DiscoverOpts = {}, signal?: AbortSignal) => {
  const params = new URLSearchParams({ seed: String(seed) });
  if (opts.theme) params.set("theme", opts.theme);
  opts.themes?.forEach((t) => params.append("themes", t));
  if (opts.per !== undefined) params.set("per", String(opts.per));
  lensParams(params, opts);
  return getJson<DiscoverResponse>(`/api/discover?${params}`, signal);
};

/** Tolerates a bare array or an envelope such as {niches: [...]} / {items: [...]}. */
export async function fetchDiscoverNiches(
  opts: DiscoverOpts & { limit?: number } = {},
  signal?: AbortSignal,
): Promise<DiscoverNiche[]> {
  const params = new URLSearchParams();
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  lensParams(params, opts);
  const body = await getJson<unknown>(`/api/discover/niches?${params}`, signal);
  if (Array.isArray(body)) return body as DiscoverNiche[];
  if (body && typeof body === "object") {
    for (const v of Object.values(body as Record<string, unknown>)) {
      if (Array.isArray(v)) return v as DiscoverNiche[];
    }
  }
  return [];
}

export function fetchFacetValues(
  kind: "topics" | "lists",
  q: string,
  state: ListState,
  signal?: AbortSignal,
) {
  const params = serialize(state, false);
  params.delete("q");
  params.delete("within");
  params.delete("readme");
  params.delete("sort");
  params.set("kind", kind);
  params.set("q", q);
  return getJson<Facet[]>(`/api/facets/values?${params}`, signal);
}

export function useFacetValues(
  kind: "topics" | "lists" | undefined,
  q: string,
  state: ListState | undefined,
) {
  const trimmed = q.trim();
  const [debounced, setDebounced] = useState(trimmed);

  useEffect(() => {
    if (!trimmed) {
      setDebounced("");
      return;
    }
    const t = setTimeout(() => setDebounced(trimmed), 200);
    return () => clearTimeout(t);
  }, [trimmed]);

  const filterKey = state
    ? (() => {
        const p = serialize(state, false);
        p.delete("q");
        p.delete("within");
        p.delete("readme");
        p.delete("sort");
        return p.toString();
      })()
    : "";

  return useQuery({
    queryKey: ["facet-values", kind, debounced, filterKey],
    queryFn: ({ signal }) => fetchFacetValues(kind!, debounced, state!, signal),
    enabled: Boolean(kind && state && debounced.length > 0),
    placeholderData: keepPreviousData,
  });
}

export interface ExploreOpts {
  q?: string;
  sort?: string;
  limit?: number;
  focus?: string;
}

function exploreParams(opts: ExploreOpts): string {
  const p = new URLSearchParams();
  if (opts.q?.trim()) p.set("q", opts.q.trim());
  if (opts.sort) p.set("sort", opts.sort);
  if (opts.limit !== undefined) p.set("limit", String(opts.limit));
  if (opts.focus) p.set("focus", opts.focus);
  const s = p.toString();
  return s ? `?${s}` : "";
}

export const fetchExploreTopics = async (opts: ExploreOpts = {}, signal?: AbortSignal) => {
  const body = await getJson<ExploreTopicsResponse | ExploreTopicsResponse["items"]>(
    `/api/explore/topics${exploreParams(opts)}`,
    signal,
  );
  if (Array.isArray(body)) return { total_topics: body.length, items: body } as ExploreTopicsResponse;
  return { ...body, items: body.items ?? [] };
};

export const fetchExploreLists = async (opts: ExploreOpts = {}, signal?: AbortSignal) => {
  const body = await getJson<{ items?: ExploreListCard[] } | ExploreListCard[]>(
    `/api/explore/lists${exploreParams({ ...opts, focus: undefined })}`,
    signal,
  );
  return Array.isArray(body) ? body : (body.items ?? []);
};

export const fetchExploreListDetail = async (fullName: string, signal?: AbortSignal) => {
  const body = await getJson<ExploreListDetail>(`/api/explore/lists/${fullName}`, signal);
  return { ...body, sections: body.sections ?? [], repos: body.repos ?? [] };
};

export const fetchExploreLanguages = async (opts: ExploreOpts = {}, signal?: AbortSignal) => {
  const body = await getJson<ExploreLanguagesResponse>(
    `/api/explore/languages${exploreParams({ ...opts, limit: undefined })}`,
    signal,
  );
  return { ...body, items: body.items ?? [] };
};
