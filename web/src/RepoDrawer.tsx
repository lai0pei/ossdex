import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import { fetchRepo, fetchSimilar, isTransient } from "./api";
import { fmtStars, OwnerAvatar } from "./RepoList";
import { useElapsed } from "./loading";
import type { RepoTypeId, StarPoint } from "./types";
import { agoWithDate, langColor } from "./ago";
import { analyzeSingleRepo } from "./ideaAnalysis";
import {
  promptsForRepoType,
  REPO_TYPE_LABEL,
  REPO_TYPE_OPTIONS,
  SINGLE_REPO_PROMPTS,
} from "./promptLibrary";
import {
  IconActivity,
  IconAward,
  IconBookmark,
  IconBookOpen,
  IconCheck,
  IconChevronDown,
  IconClock,
  IconCode,
  IconCopy,
  IconExternal,
  IconFileText,
  IconFork,
  IconGitHub,
  IconGlobe,
  IconLoader,
  IconShieldCheck,
  IconSparkles,
  IconStar,
  IconTrendingUp,
  IconX,
} from "./icons";

const KIND_NOTES: Record<string, string> = {
  permissive: "Permissive (MIT, Apache 2.0, BSD): Safe to use in closed, proprietary, and commercial SaaS products without open-sourcing your code. Keep the copyright notice.",
  weak_copyleft: "Weak Copyleft (LGPL, MPL): You can use it in commercial products. Any direct modifications to this library's source files must be shared, but your surrounding application can stay closed.",
  copyleft: "Copyleft (GPL): If you distribute applications built on this project, your entire source code must be licensed under the GPL.",
  network_copyleft: "Network Copyleft (AGPL): Users interacting with your service over a network/SaaS are legally entitled to receive the complete source code under AGPL.",
  other: "Custom / Source-Available: May include non-compete clauses, revenue limits (e.g. BSL, SSPL), or custom restrictions. Review the LICENSE file carefully before commercial adoption.",
  none: "All Rights Reserved: Not open source. You do not have permission to copy, modify, distribute, or run this code commercially without written permission.",
};

const OVERRIDES_KEY = "ossdex.repoTypeOverrides";
const MAX_OVERRIDES = 200;
const COLLAPSED_BRIEF_TYPES = new Set<RepoTypeId>([
  "learning",
  "knowledge",
  "game",
  "end_user_app",
  "browser_extension",
  "dataset",
  "research",
]);

function readTypeOverrides(): Record<string, RepoTypeId> {
  try {
    const raw = localStorage.getItem(OVERRIDES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeTypeOverride(repoName: string, typeId: RepoTypeId | null): Record<string, RepoTypeId> {
  const cur = readTypeOverrides();
  delete cur[repoName];
  if (typeId !== null) cur[repoName] = typeId;
  const entries = Object.entries(cur);
  const bounded = Object.fromEntries(entries.slice(-MAX_OVERRIDES));
  try {
    localStorage.setItem(OVERRIDES_KEY, JSON.stringify(bounded));
  } catch {
    /* ignore storage quota errors */
  }
  return bounded;
}

function TrendChart({ points, metric }: { points: StarPoint[]; metric: "stars" | "forks" }) {
  const pts = points.filter((p) => (metric === "stars" ? p.stars != null : p.forks != null));
  if (pts.length < 2) return null;
  const w = 560;
  const h = 76;
  const vals = pts.map((p) => (metric === "stars" ? (p.stars as number) : (p.forks as number)));
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const x = (i: number) => (i / (pts.length - 1)) * (w - 16) + 8;
  const y = (v: number) => (hi === lo ? h / 2 : h - 14 - ((v - lo) / (hi - lo || 1)) * (h - 26));
  const linePath = pts.map((_, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(vals[i]).toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L${x(pts.length - 1).toFixed(1)},${h} L${x(0).toFixed(1)},${h} Z`;

  return (
    <div className="star-chart-wrap">
      <div className="chart-y-axis">
        <span>{fmtStars(hi)}</span>
        <span>{fmtStars(lo)}</span>
      </div>
      <svg className="star-chart" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${metric} history from ${lo} to ${hi}`}>
        <defs>
          <linearGradient id="trendGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.0" />
          </linearGradient>
        </defs>
        <path className="chart-area" d={areaPath} fill="url(#trendGrad)" />
        <path
          className="chart-line"
          pathLength={1}
          d={linePath}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {pts.map((p, i) => (
          <circle key={p.day} className="chart-dot" cx={x(i)} cy={y(vals[i])} r="3" fill="var(--accent)">
            <title>{`${p.day}: ${vals[i].toLocaleString()} ${metric}`}</title>
          </circle>
        ))}
      </svg>
      <div className="chart-x-axis">
        <span>{pts[0].day}</span>
        <span>{pts[pts.length - 1].day}</span>
      </div>
    </div>
  );
}

export default function RepoDrawer({
  name,
  onClose,
  onOpenRepo,
  onFilterTopic,
  onFilterList,
  onFilterMoney,
  onFilterLanguage,
  isSaved,
  onToggleSaved,
}: {
  name: string;
  onClose: () => void;
  onOpenRepo?: (repoName: string) => void;
  onFilterTopic?: (topic: string) => void;
  onFilterList?: (list: string) => void;
  onFilterMoney?: (hint: string) => void;
  onFilterLanguage?: (lang: string) => void;
  isSaved?: boolean;
  onToggleSaved?: (repoName: string) => void;
}) {
  const {
    data: r,
    error,
    isLoading,
    isFetching,
    failureCount,
    failureReason,
  } = useQuery({ queryKey: ["repo", name], queryFn: () => fetchRepo(name) });
  const retrying = isFetching && failureCount > 0 && isTransient(failureReason);
  const elapsed = useElapsed(isLoading, name);
  const waitLabel =
    !retrying && isLoading && elapsed >= 1.5
      ? elapsed >= 6
        ? "Still working — taking longer than usual…"
        : "Loading…"
      : null;
  const similar = useQuery({ queryKey: ["repo", name, "similar"], queryFn: () => fetchSimilar(name) });
  const [chartMetric, setChartMetric] = useState<"stars" | "forks">("stars");
  const [copiedSlug, setCopiedSlug] = useState(false);
  const [copiedTemplateId, setCopiedTemplateId] = useState<string | null>(null);
  const [selectedPromptId, setSelectedPromptId] = useState<string>("explain-plain-words");
  const [showPromptPreview, setShowPromptPreview] = useState<boolean>(false);
  const [typeOverrides, setTypeOverrides] = useState<Record<string, RepoTypeId>>(() => readTypeOverrides());
  const [showTypeMenu, setShowTypeMenu] = useState<boolean>(false);

  const repoKey = r?.full_name || name;
  const detectedType: RepoTypeId = r?.repo_type?.id ?? "general";
  const overrideType = typeOverrides[repoKey];
  const effectiveType: RepoTypeId = overrideType ?? detectedType;
  const promptGroups = promptsForRepoType(effectiveType);

  useEffect(() => {
    setShowTypeMenu(false);
  }, [name]);

  useEffect(() => {
    const defaultId =
      promptGroups.recommended[0]?.id ??
      promptGroups.general[0]?.id ??
      SINGLE_REPO_PROMPTS[0].id;
    setSelectedPromptId(defaultId);
  }, [name, effectiveType]);

  const selectedTemplate =
    SINGLE_REPO_PROMPTS.find((p) => p.id === selectedPromptId) ||
    promptGroups.recommended[0] ||
    promptGroups.general[0] ||
    SINGLE_REPO_PROMPTS[0];

  const copyPromptById = (templateId: string) => {
    if (!r) return;
    const tpl = SINGLE_REPO_PROMPTS.find((p) => p.id === templateId) || selectedTemplate;
    const promptText = tpl.generate({ repo: r, overrideType: effectiveType });
    navigator.clipboard.writeText(promptText).then(() => {
      setCopiedTemplateId(templateId);
      setTimeout(() => setCopiedTemplateId(null), 2000);
    });
  };

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);

    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);

  const hasStarHistory = r && (r.history.filter((p) => p.stars != null).length >= 2 || r.gain_1d != null || r.gain_7d != null);
  const [owner, repoSlug] = name.includes("/") ? name.split("/", 2) : ["", name];

  // Rewrite relative markdown image / link URLs so they point to GitHub
  // Images load from raw.githubusercontent; links open the rendered page on github.com.
  const transformUri = (uri: string, key: string) => {
    if (!uri || !r) return uri;
    if (uri.startsWith("http://") || uri.startsWith("https://") || uri.startsWith("mailto:") || uri.startsWith("#")) {
      return uri;
    }
    const cleanPath = uri.replace(/^\.?\//, "");
    return key === "src"
      ? `https://raw.githubusercontent.com/${r.full_name}/HEAD/${cleanPath}`
      : `https://github.com/${r.full_name}/blob/HEAD/${cleanPath}`;
  };

  const content = (
    <>
      <header className="modal-header">
        <div className="modal-header-main">
          <div className="modal-title-wrap">
            <OwnerAvatar owner={owner} size={32} />
            <div className="modal-title-text">
              <h2>
                {owner && <span className="repo-owner">{owner}/</span>}
                <span>{repoSlug}</span>
              </h2>
              <button
                type="button"
                className="copy-slug-btn"
                title={copiedSlug ? "Copied!" : `Copy ${name}`}
                aria-label={`Copy ${name}`}
                onClick={() => {
                  navigator.clipboard.writeText(name).then(() => {
                    setCopiedSlug(true);
                    setTimeout(() => setCopiedSlug(false), 1800);
                  });
                }}
              >
                {copiedSlug ? <IconCheck size={12} /> : <IconCopy size={12} />}
              </button>
            </div>
          </div>

          <div className="modal-actions">
            <button className="icon-btn" onClick={onClose} title="Close popup (Esc)" aria-label="Close popup">
              <IconX size={16} />
            </button>
          </div>
        </div>

        {r && (
          <div className="modal-links">
            {onToggleSaved && (
              <button
                className={`btn-link ${isSaved ? "btn-ask-ai" : ""}`}
                onClick={() => onToggleSaved(r.full_name)}
                title={isSaved ? "Remove from saved" : "Save repository"}
              >
                <IconBookmark size={13} filled={isSaved} />
                <span>{isSaved ? "Saved" : "Save"}</span>
              </button>
            )}
            <a className="btn-link" href={r.github_url} target="_blank" rel="noopener noreferrer">
              <IconGitHub size={13} />
              <span>GitHub</span>
              <IconExternal size={11} />
            </a>
            {r.homepage && (
              <a className="btn-link" href={r.homepage} target="_blank" rel="noopener noreferrer">
                <IconGlobe size={13} />
                <span>Website</span>
                <IconExternal size={11} />
              </a>
            )}
          </div>
        )}
      </header>

      {retrying && (
        <div className="drawer-wait-status" role="status">
          <IconLoader size={12} />
          <span>Server is busy, retrying…</span>
        </div>
      )}

      {waitLabel && (
        <div className="drawer-wait-status" role="status">
          <IconLoader size={12} />
          <span>{waitLabel}</span>
        </div>
      )}

      {isLoading && (
        <div className="modal-body" aria-hidden="true">
          <div className="skeleton-line w-70" />
          <div className="drawer-stats">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="stat-box">
                <div className="skeleton-line w-40" />
                <div className="skeleton-line w-70" />
              </div>
            ))}
          </div>
          <div className="skeleton-block" />
        </div>
      )}

      {error && <div className="drawer-state error">{(error as Error).message}</div>}

      {r && (
        <div className="modal-body">
          <div className="modal-overview">
            {r.parent ? (
              <div className="fork-parent-line">
                {r.parent.indexed && onOpenRepo ? (
                  <button
                    type="button"
                    className="fork-parent-link"
                    onClick={() => onOpenRepo(r.parent!.full_name)}
                    title={`Open ${r.parent.full_name}`}
                  >
                    <IconFork size={13} />
                    <span>
                      Forked from <strong>{r.parent.full_name}</strong>
                    </span>
                    {r.parent.stars != null && (
                      <span className="fork-parent-meta">★ {fmtStars(r.parent.stars)}</span>
                    )}
                  </button>
                ) : (
                  <a
                    className="fork-parent-link"
                    href={r.parent.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Not indexed in local database — open on GitHub"
                  >
                    <IconFork size={13} />
                    <span>
                      Forked from <strong>{r.parent.full_name}</strong>
                    </span>
                    <IconExternal size={11} />
                  </a>
                )}
              </div>
            ) : r.is_fork ? (
              <div className="fork-parent-line">
                <span className="fork-badge-muted">
                  <IconFork size={13} />
                  <span>Fork</span>
                </span>
              </div>
            ) : null}

            {r.description && <p className="drawer-desc">{r.description}</p>}

            {(() => {
              const forkRatio = r.stars && r.forks ? ((r.forks / r.stars) * 100).toFixed(1) : null;
              const ageYears = r.created_at
                ? ((Date.now() - new Date(r.created_at).getTime()) / (365.25 * 86400 * 1000)).toFixed(1)
                : null;
              const starsPerYear =
                ageYears && r.stars ? Math.round(r.stars / Math.max(parseFloat(ageYears), 0.5)) : null;
              const kindAdvice = r.license_kind ? KIND_NOTES[r.license_kind] : KIND_NOTES.none;
              const idea = analyzeSingleRepo(r, effectiveType);
              const collapseBrief = COLLAPSED_BRIEF_TYPES.has(effectiveType);
              const otherCount = promptGroups.otherByType.reduce((sum, g) => sum + g.prompts.length, 0);
              const detectedMeta = r.repo_type;
              const typeTooltip = overrideType
                ? `Overridden to ${REPO_TYPE_LABEL[overrideType]} (detected: ${detectedMeta?.label ?? "General"}). Click to change.`
                : detectedMeta
                  ? `Detected as ${detectedMeta.label} (${Math.round(detectedMeta.confidence * 100)}% confidence${detectedMeta.evidence.length ? ` · ${detectedMeta.evidence.join("; ")}` : ""}). Click to override.`
                  : "Click to choose repo type";

              const briefContent = (
                <section className="product-brief-box">
                  <div className="product-brief-header">
                    <div className="product-brief-title-wrap">
                      <span className="product-brief-badge">
                        <IconSparkles size={13} />
                        <span>Product Idea Brief</span>
                      </span>
                      <span className={`product-verdict-pill level-${idea.licensePosture.level}`}>
                        {idea.licensePosture.badge}
                      </span>
                    </div>
                  </div>

                  <p className="product-brief-summary">{idea.licensePosture.summary}</p>

                  <details className="brief-fold">
                    <summary>Signals ({2 + (idea.businessPrecedents.length > 0 ? 1 : 0)})</summary>
                    <div className="product-signals-grid">
                      <div className="product-signal-item">
                        <span className="signal-item-label">Deployment Signal</span>
                        <span className="signal-item-val">{idea.deploymentSignal}</span>
                      </div>
                      <div className="product-signal-item">
                        <span className="signal-item-label">Velocity</span>
                        <span className="signal-item-val">{idea.velocitySignal}</span>
                      </div>
                      {idea.businessPrecedents.length > 0 && (
                        <div className="product-signal-item">
                          <span className="signal-item-label">Precedents</span>
                          <span className="signal-item-val">{idea.businessPrecedents.join(", ")}</span>
                        </div>
                      )}
                    </div>
                  </details>

                  <details className="brief-fold">
                    <summary>Product angles ({idea.playbooks.length})</summary>
                    <div className="playbooks-grid">
                      {idea.playbooks.map((p) => (
                        <div key={p.title} className="playbook-card">
                          <div className="playbook-head">
                            <span className="playbook-name">{p.title}</span>
                            <span className={`playbook-type type-${p.type}`}>{p.type}</span>
                          </div>
                          <p className="playbook-desc">{p.description}</p>
                          <p className="playbook-rationale">
                            <strong>Why:</strong> {p.rationale}
                          </p>
                        </div>
                      ))}
                    </div>
                  </details>

                  {idea.risks.length > 0 && (
                    <details className="brief-fold risk">
                      <summary>Risks ({idea.risks.length})</summary>
                      <ul className="risks-list">
                        {idea.risks.map((risk, i) => (
                          <li key={i}>{risk}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </section>
              );

              return (
                <>
                  <div className="drawer-stats">
                    <div className="stat-box">
                      <span className="stat-label">
                        <IconStar size={12} filled className="star-icon" />
                        <span>Stars</span>
                      </span>
                      <span className="stat-value">{fmtStars(r.stars)}</span>
                      {starsPerYear && <span className="stat-sub muted small">{fmtStars(starsPerYear)}/yr</span>}
                    </div>

                    {r.forks != null && (
                      <div className="stat-box">
                        <span className="stat-label">
                          <IconFork size={12} />
                          <span>Forks</span>
                        </span>
                        <span className="stat-value">{fmtStars(r.forks)}</span>
                        {forkRatio && <span className="stat-sub muted small">{forkRatio}% of stars</span>}
                      </div>
                    )}

                    {r.language && (
                      <div
                        className={`stat-box ${onFilterLanguage ? "clickable" : ""}`}
                        onClick={() => {
                          if (onFilterLanguage && r.language) {
                            onFilterLanguage(r.language.toLowerCase());
                            onClose();
                          }
                        }}
                        title={onFilterLanguage ? `Filter by ${r.language}` : undefined}
                      >
                        <span className="stat-label">
                          <IconCode size={12} />
                          <span>Language</span>
                        </span>
                        <span className="stat-value stat-lang">
                          <span className="lang-dot" style={{ backgroundColor: langColor(r.language) }} />
                          {r.language}
                        </span>
                      </div>
                    )}

                    <div className="stat-box">
                      <span className="stat-label">
                        <IconBookOpen size={12} />
                        <span>License</span>
                      </span>
                      <span className="stat-value" title={r.license ? undefined : "All rights reserved, not open source"}>
                        {r.license ?? "None"}
                      </span>
                      <span className="stat-sub muted small">{r.license_kind?.replace("_", " ") ?? "unclassified"}</span>
                    </div>

                    {r.pushed_at && (
                      <div className="stat-box">
                        <span className="stat-label">
                          <IconClock size={12} />
                          <span>Updated</span>
                        </span>
                        <span className="stat-value" title={r.pushed_at.slice(0, 10)}>{agoWithDate(r.pushed_at)}</span>
                        {ageYears && <span className="stat-sub muted small">{ageYears} yrs old</span>}
                      </div>
                    )}

                    {r.open_issues != null && (
                      <div className="stat-box">
                        <span className="stat-label">
                          <IconActivity size={12} />
                          <span>Open Issues</span>
                        </span>
                        <span className="stat-value">{r.open_issues.toLocaleString()}</span>
                      </div>
                    )}
                  </div>

                  {/* License Guidance Callout */}
                  <div className="license-advice-box">
                    <div className="lic-advice-header">
                      <IconShieldCheck size={14} />
                      <span>{collapseBrief ? "License & Usage" : "Commercial & SaaS Use Guidance"}</span>
                    </div>
                    <p className="lic-advice-text">{kindAdvice}</p>
                  </div>

                  {/* Tailored AI Prompt Library (decoupled from business brief) */}
                  <section className="prompt-library-box" aria-label="Prompts for your AI">
                    <div className="prompt-library-head">
                      <div className="prompt-library-head-text">
                        <h4 className="prompt-library-title">
                          <IconSparkles size={14} />
                          <span>Prompts for your AI</span>
                        </h4>
                        <span className="muted small">
                          Copy a tailored prompt for {r.full_name} into Claude, ChatGPT or Gemini.
                        </span>
                      </div>

                      <div className="repo-type-wrap">
                        <button
                          type="button"
                          className={`repo-type-chip ${overrideType ? "overridden" : ""}`}
                          title={typeTooltip}
                          aria-expanded={showTypeMenu}
                          onClick={() => setShowTypeMenu((v) => !v)}
                        >
                          <span>
                            {overrideType ? "Type" : "Detected"}:{" "}
                            <strong>{REPO_TYPE_LABEL[effectiveType]}</strong>
                          </span>
                          <IconChevronDown size={11} />
                        </button>

                        {showTypeMenu && (
                          <>
                            <div className="repo-type-backdrop" onClick={() => setShowTypeMenu(false)} />
                            <div className="repo-type-menu" role="menu" aria-label="Override repository type">
                              <div className="repo-type-menu-head">
                                <span>Tailor prompts for repo type</span>
                                {detectedMeta && detectedMeta.evidence.length > 0 && (
                                  <span className="repo-type-evidence">
                                    Signals: {detectedMeta.evidence.slice(0, 3).join(" · ")}
                                  </span>
                                )}
                              </div>
                              <div className="repo-type-menu-list">
                                {REPO_TYPE_OPTIONS.map((opt) => {
                                  const active = effectiveType === opt.id;
                                  return (
                                    <button
                                      key={opt.id}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={active}
                                      className={`repo-type-option ${active ? "active" : ""}`}
                                      onClick={() => {
                                        const nextVal = opt.id === detectedType ? null : opt.id;
                                        setTypeOverrides(writeTypeOverride(repoKey, nextVal));
                                        setShowTypeMenu(false);
                                      }}
                                    >
                                      <span>{opt.label}</span>
                                      {active && <IconCheck size={12} />}
                                    </button>
                                  );
                                })}
                              </div>
                              {overrideType && (
                                <button
                                  type="button"
                                  className="repo-type-reset"
                                  onClick={() => {
                                    setTypeOverrides(writeTypeOverride(repoKey, null));
                                    setShowTypeMenu(false);
                                  }}
                                >
                                  Reset to detected ({REPO_TYPE_LABEL[detectedType]})
                                </button>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="prompt-chip-row" role="group" aria-label="Recommended prompt templates">
                      {promptGroups.recommended.map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          className="prompt-chip"
                          aria-pressed={selectedTemplate.id === tpl.id}
                          title={tpl.title}
                          onClick={() => setSelectedPromptId(tpl.id)}
                        >
                          {tpl.badge}
                        </button>
                      ))}
                      {promptGroups.recommended.length > 0 && promptGroups.general.length > 0 && (
                        <span className="prompt-chip-sep" aria-hidden="true" />
                      )}
                      {promptGroups.general.map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          className="prompt-chip prompt-chip--general"
                          aria-pressed={selectedTemplate.id === tpl.id}
                          title={tpl.title}
                          onClick={() => setSelectedPromptId(tpl.id)}
                        >
                          {tpl.badge}
                        </button>
                      ))}
                    </div>

                    <div className="prompt-card selected">
                      <div className="prompt-card-head">
                        <span className="prompt-card-title">{selectedTemplate.title}</span>
                        <span className="prompt-card-badge">{selectedTemplate.category}</span>
                      </div>
                      <p className="prompt-card-summary">{selectedTemplate.summary}</p>
                      <div className="prompt-tool-tags">
                        {selectedTemplate.toolsUsed.map((t) => (
                          <span key={t} className="prompt-tool-tag font-mono">
                            {t}
                          </span>
                        ))}
                      </div>
                      <div className="prompt-card-actions">
                        <button
                          type="button"
                          className="btn-subtle small-btn prompt-copy-primary"
                          onClick={() => copyPromptById(selectedTemplate.id)}
                        >
                          {copiedTemplateId === selectedTemplate.id ? <IconCheck size={12} /> : <IconCopy size={12} />}
                          <span>{copiedTemplateId === selectedTemplate.id ? "Copied" : "Copy prompt"}</span>
                        </button>
                        <button
                          type="button"
                          className={`btn-subtle small-btn ${showPromptPreview ? "active" : ""}`}
                          onClick={() => setShowPromptPreview((v) => !v)}
                        >
                          <IconFileText size={12} />
                          <span>{showPromptPreview ? "Hide preview" : "Preview"}</span>
                        </button>
                      </div>
                    </div>

                    {showPromptPreview && (
                      <div className="prompt-preview-drawer">
                        <div className="preview-drawer-head">
                          <span className="preview-title">
                            <IconCode size={13} />
                            <span>
                              Live Prompt Preview: <strong>{selectedTemplate.title}</strong>
                            </span>
                          </span>
                          <button
                            type="button"
                            className="icon-btn small-btn"
                            onClick={() => setShowPromptPreview(false)}
                            title="Close preview"
                          >
                            <IconX size={12} />
                          </button>
                        </div>
                        <pre className="prompt-preview-code">
                          {selectedTemplate.generate({ repo: r, analysis: idea, overrideType: effectiveType })}
                        </pre>
                      </div>
                    )}

                    {otherCount > 0 && (
                      <details className="more-prompts-fold">
                        <summary>More prompts ({otherCount})</summary>
                        <div className="more-prompts-groups">
                          {promptGroups.otherByType.map((grp) => (
                            <div key={grp.typeId} className="more-prompts-group">
                              <span className="more-prompts-group-label">{grp.label}</span>
                              <div className="more-prompts-chip-wrap">
                                {grp.prompts.map((tpl) => (
                                  <button
                                    key={tpl.id}
                                    type="button"
                                    className="prompt-chip"
                                    aria-pressed={selectedTemplate.id === tpl.id}
                                    title={tpl.title}
                                    onClick={() => setSelectedPromptId(tpl.id)}
                                  >
                                    {tpl.badge}
                                  </button>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </section>

                  {/* Product Idea Brief & Strategy: collapsed for non-SaaS repo types */}
                  {collapseBrief ? (
                    <details className="brief-collapse-wrap">
                      <summary className="brief-collapse-summary">
                        <IconSparkles size={13} />
                        <span>Thinking of building a business on this?</span>
                      </summary>
                      {briefContent}
                    </details>
                  ) : (
                    briefContent
                  )}
                </>
              );
            })()}

            {(r.lists?.length ?? 0) > 0 && (
              <div className="chips">
                {r.lists!.map((l) => (
                  <button
                    key={l.list}
                    type="button"
                    className="chip clickable"
                    onClick={() => {
                      if (onFilterList) {
                        onFilterList(l.list);
                        onClose();
                      }
                    }}
                    title={`Listed in ${l.list}${l.section ? ` › ${l.section}` : ""}. Click to filter by this list`}
                  >
                    <IconAward size={12} />
                    <span>
                      {l.list.split("/").pop()}
                      {l.section ? ` · ${l.section}` : ""}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {r.money && (r.money.signals.length > 0 || r.money.funding.length > 0) && (
              <div className="chips" title="Business-model hints read from the README and funding links: companies already pay for services around this project">
                {r.money.signals.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className="chip clickable"
                    onClick={() => {
                      if (onFilterMoney) {
                        onFilterMoney(m);
                        onClose();
                      }
                    }}
                  >
                    <IconSparkles size={11} />
                    <span>{m.replace("_", " ")}</span>
                  </button>
                ))}
              </div>
            )}

            {(r.papers?.length ?? 0) > 0 && (
              <div className="chips">
                {r.papers!.map((p) => (
                  <a
                    key={p.arxiv_id}
                    className="chip clickable"
                    href={p.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="The README links to this paper"
                  >
                    <IconFileText size={12} />
                    <span>{p.title ?? `arXiv:${p.arxiv_id}`}</span>
                  </a>
                ))}
              </div>
            )}

            {r.topics.length > 0 && (
              <div className="chips">
                {r.topics.map((t) => (
                  <button
                    key={t}
                    type="button"
                    className="chip topic clickable"
                    onClick={() => {
                      if (onFilterTopic) {
                        onFilterTopic(t);
                        onClose();
                      }
                    }}
                    title={`Filter by topic #${t}`}
                  >
                    #{t}
                  </button>
                ))}
              </div>
            )}

            {hasStarHistory && (
              <section className="trend-box">
                <div className="section-head">
                  <div className="trend-title-group">
                    <h3 className="section-title">
                      <IconTrendingUp size={14} />
                      <span>History & Velocity</span>
                    </h3>
                    <div className="trend-metric-toggle">
                      <button
                        type="button"
                        className={`trend-toggle-btn ${chartMetric === "stars" ? "active" : ""}`}
                        onClick={() => setChartMetric("stars")}
                      >
                        Stars
                      </button>
                      <button
                        type="button"
                        className={`trend-toggle-btn ${chartMetric === "forks" ? "active" : ""}`}
                        onClick={() => setChartMetric("forks")}
                      >
                        Forks
                      </button>
                    </div>
                  </div>
                  <div className="gain-pills">
                    {r.gain_1d != null && r.gain_1d !== 0 && (
                      <span className="gain-badge">
                        <IconTrendingUp size={11} />
                        <span>{r.gain_1d > 0 ? "+" : ""}{r.gain_1d.toLocaleString()} (1d)</span>
                      </span>
                    )}
                    {r.gain_7d != null && r.gain_7d !== 0 && (
                      <span className="gain-badge">
                        <IconTrendingUp size={11} />
                        <span>{r.gain_7d > 0 ? "+" : ""}{r.gain_7d.toLocaleString()} (7d)</span>
                      </span>
                    )}
                  </div>
                </div>
                <TrendChart points={r.history} metric={chartMetric} />
              </section>
            )}

            {(r.tracked_forks?.length ?? 0) > 0 && (
              <section className="similar-strip-box">
                <div className="fork-section-head">
                  <h3 className="section-title">
                    <IconFork size={13} />
                    <span>
                      Tracked Forks ({r.tracked_forks_total ?? r.tracked_forks!.length})
                    </span>
                  </h3>
                  <span className="fork-section-note">
                    {(r.tracked_forks_total ?? r.tracked_forks!.length) > r.tracked_forks!.length
                      ? `Top ${r.tracked_forks!.length} of ${r.tracked_forks_total} · by stars`
                      : "Direct forks in DB · by stars"}
                  </span>
                </div>
                <div className="similar-strip">
                  {r.tracked_forks!.map((f) => (
                    <div key={f.ghr_id} className="similar-card-item">
                      <button
                        type="button"
                        className="similar-card"
                        title={f.description ?? f.full_name}
                        onClick={() => (onOpenRepo ? onOpenRepo(f.full_name) : undefined)}
                      >
                        <div className="similar-name">{f.full_name}</div>
                        {f.description && <div className="fork-card-desc">{f.description}</div>}
                        <div className="similar-meta">
                          {f.language && <span>{f.language}</span>}
                          <span>★ {fmtStars(f.stars)}</span>
                        </div>
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {similar.data?.repos && similar.data.repos.length > 0 && (
              <section className="similar-strip-box">
                <h3 className="section-title">
                  <IconSparkles size={13} />
                  <span>Similar Repositories</span>
                </h3>
                <div className="similar-strip">
                  {similar.data.repos.map((s) => (
                    <div key={s.ghr_id} className="similar-card-item">
                      <button
                        type="button"
                        className="similar-card"
                        onClick={() => onOpenRepo ? onOpenRepo(s.full_name) : undefined}
                      >
                        <div className="similar-name">{s.full_name}</div>
                        <div className="similar-meta">
                          {s.language && <span>{s.language}</span>}
                          <span>★ {fmtStars(s.stars)}</span>
                        </div>
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          {r.readme_excerpt && (
            <section className="readme-window">
              <div className="readme-window-bar">
                <IconBookOpen size={14} />
                <span>README.md</span>
              </div>
              <div className="readme-content readme">
                <ReactMarkdown
                  urlTransform={transformUri}
                  rehypePlugins={[rehypeSanitize]}
                >
                  {r.readme_excerpt}
                </ReactMarkdown>
              </div>
              {r.readme_truncated && (
                <a className="readme-more" href={r.readme_url} target="_blank" rel="noopener noreferrer">
                  Read the full README on GitHub →
                </a>
              )}
            </section>
          )}
        </div>
      )}
    </>
  );

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <article
        className="repo-modal maximized"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={name}
      >
        {content}
      </article>
    </div>
  );
}
