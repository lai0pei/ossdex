import { Fragment, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { fetchTrending, isTransient } from "./api";
import { IconExternal, IconLoader, IconRepo, IconTrendingUp } from "./icons";
import { useDelayedFlag, useElapsed } from "./loading";
import { RepoRow } from "./RepoList";
import type { ListState } from "./state";
import type { TrendingDev, TrendingKind, TrendingRepo, TrendingSince } from "./types";

const SINCE_OPTIONS: [TrendingSince, string, string][] = [
  ["daily", "Today", "★ today"],
  ["weekly", "This week", "★ week"],
  ["monthly", "This month", "★ month"],
];

const KIND_OPTIONS: [TrendingKind, string][] = [
  ["repos", "Repositories"],
  ["developers", "Developers"],
];

function DevAvatar({ url, login }: { url: string | null; login: string }) {
  const [failed, setFailed] = useState(false);
  const src = url || `https://github.com/${encodeURIComponent(login)}.png?size=72`;
  if (failed) {
    return (
      <span className="avatar-fallback" style={{ width: 36, height: 36 }}>
        <IconRepo size={19} />
      </span>
    );
  }
  return (
    <img
      className="owner-avatar"
      src={src}
      alt=""
      width={36}
      height={36}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

export default function TrendingView(props: {
  state: ListState;
  onChange: (p: Partial<ListState>, resetPage?: boolean) => void;
  savedRepos: string[];
  onToggleSaved: (fullName: string) => void;
}) {
  const { state: s, onChange, savedRepos, onToggleSaved } = props;
  const q = useQuery({
    queryKey: ["trending", s.tsince, s.tkind],
    queryFn: ({ signal }) => fetchTrending(s.tsince, s.tkind, signal),
    placeholderData: keepPreviousData,
    // ossdex rows are skipped while the server's gain cache is cold; poll until warm
    refetchInterval: (query) => (query.state.data?.backfill_pending ? 5000 : false),
  });

  const data = q.data;
  const retrying = q.isFetching && q.failureCount > 0 && isTransient(q.failureReason);
  const delayedLoading = useDelayedFlag(q.isFetching, 300);
  const elapsed = useElapsed(q.isFetching, `${s.tsince}-${s.tkind}`);
  const waitLabel =
    !retrying && q.isFetching && elapsed >= 1.5
      ? elapsed >= 6
        ? "Still working — taking longer than usual…"
        : "Loading…"
      : null;
  const showHead = !(data && data.items.length === 0);
  // labels follow the window of the rows on screen (keepPreviousData may still show the old period)
  const win = data?.since ?? s.tsince;
  const gainLabel = SINCE_OPTIONS.find(([v]) => v === win)?.[2] ?? "★ today";
  const gainWindowText = win === "daily" ? "today" : win === "weekly" ? "this week" : "this month";
  const isRepos = s.tkind === "repos";
  const repoItems = data?.kind === "repos" ? (data.items as TrendingRepo[]) : [];
  const firstOssdex = repoItems.findIndex((i) => i.source === "ossdex");
  const hasOssdex = isRepos && firstOssdex >= 0;
  // no GitHub rows at all (collector hasn't scraped yet): the list is purely ossdex's own gainers
  const ossdexOnly = hasOssdex && firstOssdex === 0;
  const measuredWindow = win === "daily" ? "the last day" : win === "weekly" ? "the last 7 days" : "the last 30 days";

  return (
    <section className="list">
      <div className="trending-bar">
        <div className="trending-controls">
          <div className="segmented" role="tablist" aria-label="Trending category">
            {KIND_OPTIONS.map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={s.tkind === val}
                className={`seg-btn ${s.tkind === val ? "active" : ""}`}
                onClick={() => onChange({ tkind: val }, false)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="segmented" role="radiogroup" aria-label="Trending period">
            {SINCE_OPTIONS.map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="radio"
                aria-checked={s.tsince === val}
                className={`seg-btn ${s.tsince === val ? "active" : ""}`}
                onClick={() => onChange({ tsince: val }, false)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="trending-meta muted small font-mono">
          <span>{ossdexOnly ? "ossdex rising" : hasOssdex ? "GitHub Trending + ossdex rising" : "GitHub Trending"}</span>
          {ossdexOnly ? (
            data?.gain_day && <span> · as of {data.gain_day}</span>
          ) : (
            <>
              {data?.day && <span> · as of {data.day}</span>}
              {hasOssdex && data?.gain_day && data.gain_day !== data.day && (
                <span> · ossdex as of {data.gain_day}</span>
              )}
            </>
          )}
        </div>
      </div>

      {retrying ? (
        <div className="error-banner" role="status">Server is busy, retrying…</div>
      ) : (
        q.error && <div className="error-banner" role="alert">Could not load GitHub Trending: {q.error.message}</div>
      )}

      {isRepos ? (
        <div className="repo-table" role="table" aria-label="Trending repositories" aria-busy={q.isFetching}>
          {showHead ? (
            <div className="rt-head" role="row">
              <div className="rt-cell rt-num rt-rank" role="columnheader" aria-label="Rank">#</div>
              <div className="rt-cell rt-repo" role="columnheader">Repository</div>
              <div className="rt-cell rt-lang" role="columnheader">Language</div>
              <div className="rt-cell rt-license" role="columnheader">License</div>
              <div className="rt-cell rt-num rt-stars" role="columnheader">Stars</div>
              <div className="rt-cell rt-num rt-gain" role="columnheader">{gainLabel}</div>
              <div className="rt-cell rt-updated" role="columnheader">Updated</div>
              <div className="rt-cell rt-created" role="columnheader">Created</div>
              <div className="rt-cell rt-actions" role="columnheader" aria-label="Actions" />
              {delayedLoading && <div className="rt-progress" aria-hidden="true" />}
              {waitLabel && (
                <div className="rt-wait-status" role="status">
                  <IconLoader size={12} />
                  <span>{waitLabel}</span>
                </div>
              )}
            </div>
          ) : (
            <>
              {delayedLoading && <div className="rt-progress rt-progress-top" aria-hidden="true" />}
              {waitLabel && (
                <div className="rt-wait-status rt-wait-status-top" role="status">
                  <IconLoader size={12} />
                  <span>{waitLabel}</span>
                </div>
              )}
            </>
          )}

          <ul className="repos rt-body" role="rowgroup">
            {q.isFetching && !data && Array.from({ length: 30 }).map((_, idx) => (
              <li key={idx} className="rt-row rt-skeleton" aria-hidden="true">
                <div className="rt-cell rt-num rt-rank" />
                <div className="rt-cell rt-repo">
                  <div className="skeleton-line rt-skel-avatar" />
                  <div className="rt-identity">
                    <div className="skeleton-line w-40" />
                    <div className="skeleton-line w-70" />
                  </div>
                </div>
                <div className="rt-cell rt-lang"><div className="skeleton-line w-70" /></div>
                <div className="rt-cell rt-license"><div className="skeleton-line w-70" /></div>
                <div className="rt-cell rt-num rt-stars"><div className="skeleton-line w-70" /></div>
                <div className="rt-cell rt-num rt-gain"><div className="skeleton-line w-70" /></div>
                <div className="rt-cell rt-updated"><div className="skeleton-line w-70" /></div>
                <div className="rt-cell rt-created"><div className="skeleton-line w-70" /></div>
                <div className="rt-cell rt-actions" />
              </li>
            ))}

            {repoItems.map((item, idx) => (
              <Fragment key={`${item.rank}-${item.full_name}`}>
                {idx === firstOssdex && (
                  <li className="rt-divider" role="row">
                    <span role="cell" aria-colspan={9}>
                      {ossdexOnly
                        ? "No GitHub Trending snapshot yet — showing ossdex's top star gainers"
                        : "More rising on ossdex · measured star gain"}
                    </span>
                  </li>
                )}
                <RepoRow
                  r={item}
                  rank={item.rank}
                  s={s}
                  win="1"
                  selected={item.indexed && s.repo.toLowerCase() === item.full_name.toLowerCase()}
                  loading={q.isFetching}
                  stale={delayedLoading}
                  saved={savedRepos.includes(item.full_name)}
                  indexed={item.indexed}
                  gainOverride={item.stars_gained}
                  gainTitle={
                    item.stars_gained != null
                      ? item.source === "ossdex"
                        ? `${item.stars_gained.toLocaleString()} stars in ${measuredWindow} (measured from ossdex snapshots)`
                        : `${item.stars_gained.toLocaleString()} stars ${gainWindowText}`
                      : undefined
                  }
                  highlightQuery=""
                  onChange={onChange}
                  onToggleSaved={onToggleSaved}
                />
              </Fragment>
            ))}

            {data && data.items.length === 0 && (
              <li className="empty">
                <div className="empty-icon">
                  <IconTrendingUp size={24} />
                </div>
                <div>No GitHub Trending snapshot collected yet.</div>
              </li>
            )}
          </ul>
        </div>
      ) : (
        <div className="repo-table dev-table" role="table" aria-label="Trending developers" aria-busy={q.isFetching}>
          {showHead ? (
            <div className="rt-head" role="row">
              <div className="rt-cell rt-num rt-rank" role="columnheader" aria-label="Rank">#</div>
              <div className="rt-cell dev-user-head" role="columnheader">Developer</div>
              <div className="rt-cell dev-pop-head" role="columnheader">Popular repository</div>
              <div className="rt-cell rt-actions" role="columnheader" aria-label="Actions" />
              {delayedLoading && <div className="rt-progress" aria-hidden="true" />}
              {waitLabel && (
                <div className="rt-wait-status" role="status">
                  <IconLoader size={12} />
                  <span>{waitLabel}</span>
                </div>
              )}
            </div>
          ) : (
            <>
              {delayedLoading && <div className="rt-progress rt-progress-top" aria-hidden="true" />}
              {waitLabel && (
                <div className="rt-wait-status rt-wait-status-top" role="status">
                  <IconLoader size={12} />
                  <span>{waitLabel}</span>
                </div>
              )}
            </>
          )}

          <ul className="repos rt-body" role="rowgroup">
            {q.isFetching && !data && Array.from({ length: 10 }).map((_, idx) => (
              <li key={idx} className="rt-row rt-skeleton" aria-hidden="true">
                <div className="rt-cell rt-num rt-rank" />
                <div className="rt-cell dev-user">
                  <div className="skeleton-line rt-skel-avatar" />
                  <div className="rt-identity">
                    <div className="skeleton-line w-40" />
                    <div className="skeleton-line w-70" />
                  </div>
                </div>
                <div className="rt-cell dev-pop">
                  <div className="skeleton-line w-40" />
                  <div className="skeleton-line w-70" />
                </div>
                <div className="rt-cell rt-actions" />
              </li>
            ))}

            {data?.kind === "developers" && (data.items as TrendingDev[]).map((dev) => {
              const display = dev.name && dev.name !== dev.login ? dev.name : dev.login;
              return (
                <li
                  key={`${dev.rank}-${dev.login}`}
                  className={["rt-row dev-row", q.isFetching && "loading", delayedLoading && "stale"].filter(Boolean).join(" ")}
                  role="row"
                >
                  <div className="rt-cell rt-num rt-rank" role="cell">{dev.rank}</div>

                  <div className="rt-cell dev-user" role="cell">
                    <DevAvatar url={dev.avatar_url} login={dev.login} />
                    <div className="rt-identity">
                      <a
                        className="rt-name"
                        href={dev.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <span className="rt-slug">{display}</span>
                      </a>
                      <span className="dev-login muted">@{dev.login}</span>
                    </div>
                  </div>

                  <div className="rt-cell dev-pop" role="cell">
                    {dev.popular_repo ? (
                      <div className="rt-identity">
                        {dev.popular_repo_indexed ? (
                          <button
                            type="button"
                            className="rt-name dev-repo-btn"
                            title={`Inspect ${dev.popular_repo}`}
                            onClick={() => onChange({ repo: dev.popular_repo! }, false)}
                          >
                            <IconRepo size={13} />
                            <span className="rt-slug">{dev.popular_repo}</span>
                          </button>
                        ) : (
                          <a
                            className="rt-name dev-repo-btn"
                            href={`https://github.com/${dev.popular_repo}`}
                            target="_blank"
                            rel="noreferrer"
                            title={dev.popular_repo}
                          >
                            <IconRepo size={13} />
                            <span className="rt-slug">{dev.popular_repo}</span>
                          </a>
                        )}
                        {dev.popular_repo_desc && (
                          <p className="rt-desc" title={dev.popular_repo_desc}>{dev.popular_repo_desc}</p>
                        )}
                      </div>
                    ) : (
                      <span className="rt-muted">–</span>
                    )}
                  </div>

                  <div className="rt-cell rt-actions" role="cell">
                    <a
                      className="gh-ext-link"
                      href={dev.url}
                      target="_blank"
                      rel="noreferrer"
                      title={`Open @${dev.login} on GitHub`}
                      aria-label={`Open @${dev.login} on GitHub`}
                    >
                      <IconExternal size={15} />
                    </a>
                  </div>
                </li>
              );
            })}

            {data && data.items.length === 0 && (
              <li className="empty">
                <div className="empty-icon">
                  <IconTrendingUp size={24} />
                </div>
                <div>No GitHub Trending developer snapshot collected yet.</div>
              </li>
            )}
          </ul>
        </div>
      )}
    </section>
  );
}
