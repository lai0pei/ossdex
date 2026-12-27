import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import { fetchRepo, fetchSimilar, isTransient } from "./api";
import { fmtStars, OwnerAvatar } from "./RepoList";
import { useElapsed } from "./loading";
import type { RepoTypeId } from "./types";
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
  IconHash,
  IconLoader,
  IconShieldCheck,
  IconSparkles,
  IconStar,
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
    setShowPromptPreview(false);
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
              const otherCount = promptGroups.otherByType.reduce((sum, g) => sum + g.prompts.length, 0);
              const detectedMeta = r.repo_type;
              const typeTooltip = overrideType
                ? `Overridden to ${REPO_TYPE_LABEL[overrideType]} (detected: ${detectedMeta?.label ?? "General"}). Click to change.`
                : detectedMeta
                  ? `Detected as ${detectedMeta.label} (${Math.round(detectedMeta.confidence * 100)}% confidence${detectedMeta.evidence.length ? ` · ${detectedMeta.evidence.join("; ")}` : ""}). Click to override.`
                  : "Click to choose repo type";

              const lists = r.lists ?? [];
              const signals = r.money?.signals ?? [];
              const papers = r.papers ?? [];
              const metaSummary = [
                r.topics.length ? `${r.topics.length} ${r.topics.length === 1 ? "topic" : "topics"}` : "",
                lists.length ? `${lists.length} ${lists.length === 1 ? "list" : "lists"}` : "",
                signals.length ? `${signals.length} ${signals.length === 1 ? "signal" : "signals"}` : "",
                papers.length ? `${papers.length} ${papers.length === 1 ? "paper" : "papers"}` : "",
              ]
                .filter(Boolean)
                .join(" · ");

              const renderMetaRow = <T,>(
                label: string,
                items: T[],
                renderItem: (item: T) => ReactNode,
                title?: string,
              ) => {
                if (items.length === 0) return null;
                return (
                  <div className="drawer-meta-row" title={title}>
                    <span className="drawer-meta-label">{label}</span>
                    <div className="drawer-meta-links">{items.map(renderItem)}</div>
                  </div>
                );
              };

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

                  {metaSummary && (
                    <details key={`meta-${name}`} className="drawer-fold">
                      <summary className="drawer-fold-summary">
                        <span className="drawer-fold-title">
                          <IconHash size={13} />
                          <span>Tags & Lists</span>
                        </span>
                        <span className="drawer-fold-right">
                          <span className="drawer-fold-pill">{metaSummary}</span>
                          <IconChevronDown size={13} className="drawer-fold-chev" />
                        </span>
                      </summary>

                      <div className="drawer-fold-body">
                        <div className="drawer-meta-rows">
                          {renderMetaRow("Topics", r.topics, (t) => (
                            <button
                              key={t}
                              type="button"
                              className="meta-link"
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
                          {renderMetaRow("Lists", lists, (l) => (
                            <button
                              key={l.list}
                              type="button"
                              className="meta-link meta-link--phrase"
                              onClick={() => {
                                if (onFilterList) {
                                  onFilterList(l.list);
                                  onClose();
                                }
                              }}
                              title={`Listed in ${l.list}${l.section ? ` › ${l.section}` : ""}. Click to filter by this list`}
                            >
                              {l.list.split("/").pop()}
                              {l.section ? ` · ${l.section}` : ""}
                            </button>
                          ))}
                          {renderMetaRow(
                            "Signals",
                            signals,
                            (m) => (
                              <button
                                key={m}
                                type="button"
                                className="meta-link meta-link--phrase"
                                onClick={() => {
                                  if (onFilterMoney) {
                                    onFilterMoney(m);
                                    onClose();
                                  }
                                }}
                              >
                                {m.replace("_", " ")}
                              </button>
                            ),
                            "Business-model hints read from the README and funding links: companies already pay for services around this project",
                          )}
                          {renderMetaRow("Papers", papers, (p) => (
                            <a
                              key={p.arxiv_id}
                              className="meta-link meta-link--phrase"
                              href={p.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="The README links to this paper"
                            >
                              <span>{p.title ?? `arXiv:${p.arxiv_id}`}</span>
                              <IconExternal size={10} />
                            </a>
                          ))}
                        </div>
                      </div>
                    </details>
                  )}

                  {/* Tailored AI Prompt Library (folded by default) */}
                  <details key={`prompts-${name}`} className="drawer-fold">
                    <summary className="drawer-fold-summary">
                      <span className="drawer-fold-title">
                        <IconSparkles size={13} />
                        <span>Prompts for your AI</span>
                      </span>
                      <span className="drawer-fold-right">
                        <span className="drawer-fold-pill">{REPO_TYPE_LABEL[effectiveType]}</span>
                        <IconChevronDown size={13} className="drawer-fold-chev" />
                      </span>
                    </summary>

                    <div className="drawer-fold-body">
                      <section className="prompt-library-box" aria-label="Prompts for your AI">
                        <div className="prompt-library-head">
                          <div className="prompt-library-head-text">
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
                    </div>
                  </details>

                  {/* Product Idea Brief & License Guidance (folded by default) */}
                  <details key={`brief-${name}`} className="drawer-fold">
                    <summary className="drawer-fold-summary">
                      <span className="drawer-fold-title">
                        <IconSparkles size={13} />
                        <span>Product Idea Brief</span>
                      </span>
                      <span className="drawer-fold-right">
                        <span className={`product-verdict-pill level-${idea.licensePosture.level}`}>
                          {idea.licensePosture.badge}
                        </span>
                        <IconChevronDown size={13} className="drawer-fold-chev" />
                      </span>
                    </summary>

                    <div className="drawer-fold-body">
                      <section className="product-brief-box">
                        <div className="license-advice-box">
                          <div className="lic-advice-header">
                            <IconShieldCheck size={14} />
                            <span>License & Commercial Guidance</span>
                          </div>
                          <p className="lic-advice-text">{kindAdvice}</p>
                        </div>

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
                    </div>
                  </details>
                </>
              );
            })()}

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
