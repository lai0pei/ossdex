export interface Repo {
  ghr_id: number;
  full_name: string;
  description: string | null;
  language: string | null;
  topics: string[];
  stars: number | null;
  forks: number | null;
  license: string | null;
  license_kind?: string | null;
  url: string | null;
  pushed_at: string | null;
  created_at: string | null;
  has_readme: boolean;
  gain_1d: number | null; // stars gained in the last 1 day (daily); null until enough history exists
  gain_7d: number | null; // stars gained in the last 7 days (weekly)
  gain_30d?: number | null;
  // search mode only
  score?: number;
  why?: string[];
  snippet?: string | null;
  // Enriched at-a-glance fields
  homepage?: string | null;
  open_issues?: number | null;
  sparkline?: number[];
  money_signals?: string[];
  lists_count?: number;
  papers_count?: number;
}

export interface RepoPage {
  items: Repo[];
  total: number;
  mode: "list" | "search";
}

export interface Facet {
  value: string;
  count: number;
}

export interface Facets {
  languages: Facet[];
  topics: Facet[];
  licenses: Facet[];
  lists?: Facet[];
  money?: Facet[];
  trended?: number;
}

export interface StarPoint {
  day: string;
  stars: number | null;
  forks: number | null;
}

export type RepoTypeId =
  | "learning"
  | "knowledge"
  | "library"
  | "app_service"
  | "end_user_app"
  | "ai_dev_tool"
  | "research"
  | "dataset"
  | "game"
  | "browser_extension"
  | "general";

export interface RepoTypeInfo {
  id: RepoTypeId;
  label: string;
  confidence: number;
  evidence: string[];
}

export interface RepoDetail extends Repo {
  homepage: string | null;
  open_issues: number | null;
  readme_excerpt: string | null; // first ~1,500 characters; the full README is on GitHub
  readme_truncated: boolean;
  readme_url: string;
  github_url: string;
  history: StarPoint[];
  lists?: { list: string; section: string | null; url: string | null }[];
  papers?: { arxiv_id: string; title: string | null; url: string }[];
  money?: { signals: string[]; funding: { platform: string | null; url: string | null }[] } | null;
  repo_type?: RepoTypeInfo;
}

export interface Status {
  db_path: string;
  repos: number;
  enriched: number; // repos with a README stored
  history_days: number; // days of star snapshots collected so far
  min_stars: string | null;
  require_license: boolean; // false: unlicensed repos are collected too
  as_of: string | null;
}

export interface PackageManager {
  id: string;
  name: string;
  install_template: string;
  path: string;
}

export interface CliTool {
  id: string;
  description: string;
  path: string;
}

export interface DetectedPaidProduct {
  catalog_id: string;
  name: string;
  category: string;
  reason: string;
  known_repos: string[];
}

export interface InferredHabit {
  habit: string;
  label: string;
  evidence: string;
}

export type TrendingSince = "daily" | "weekly" | "monthly";
export type TrendingKind = "repos" | "developers";

export interface TrendingRepo extends Repo {
  rank: number;
  stars_gained: number | null;
  built_by: string[];
  indexed: boolean;
  /** Missing means "github". */
  source?: "github" | "ossdex";
}

export interface TrendingDev {
  rank: number;
  login: string;
  name: string | null;
  url: string;
  avatar_url: string | null;
  popular_repo: string | null;
  popular_repo_desc: string | null;
  popular_repo_indexed: boolean;
}

export interface TrendingResponse<T> {
  day: string | null;
  since: TrendingSince;
  kind: TrendingKind;
  items: T[];
  gain_day?: string | null;
  backfill_pending?: boolean;
}

export interface DiscoverTheme {
  key: string;
  title: string;
  blurb: string;
  total: number;
  items: Repo[];
}

export interface DiscoverResponse {
  seed: number;
  themes: DiscoverTheme[];
}

export type DiscoverProfileId = "all" | "founder" | "ai" | "dev" | "learn";

export interface DiscoverNiche {
  topic: string;
  repos: number;
  gain_7d: number;
  median_gain: number;
  top_repo: string | null;
}

export interface ExploreTopRepo {
  full_name: string;
  stars: number | null;
  gain_7d?: number | null;
}

export interface ExploreTopicCard {
  topic: string;
  repos: number;
  total_stars: number;
  gain_7d: number;
  active_pct: number;
  top_language: string | null;
  top_repos: ExploreTopRepo[];
}

export interface ExploreTopicsResponse {
  total_topics: number;
  items: ExploreTopicCard[];
  related_topics?: { topic: string; count: number }[];
  language_breakdown?: { language: string; count: number }[];
}

export interface ExploreListCard {
  full_name: string;
  description: string | null;
  list_stars: number | null;
  pushed_at: string | null;
  curated_repos: number;
  sections_count: number;
  gain_7d: number;
  active_pct: number;
  top_sections: { name: string; count: number }[];
  sample_repos: { full_name: string; stars: number | null }[];
}

export interface ExploreListsResponse {
  items: ExploreListCard[];
}

export interface ExploreListDetail extends Partial<ExploreListCard> {
  full_name: string;
  sections: { name: string; count: number }[];
  repos: (Repo & { list_section?: string | null })[];
}

export interface ExploreLanguageCard {
  language: string;
  repos: number;
  total_stars: number;
  gain_7d: number;
  active_pct: number;
  permissive_pct: number;
  top_topics: string[];
  top_repos: ExploreTopRepo[];
}

export interface ExploreLanguagesResponse {
  total_languages: number;
  total_repos: number;
  total_gain_7d: number;
  items: ExploreLanguageCard[];
}
