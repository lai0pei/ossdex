import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchStatus } from "./api";
import { IconShieldCheck, IconX } from "./icons";

interface LegalModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const LOCAL_KEYS: [string, string][] = [
  ["ossdex.theme", "your light/dark theme choice"],
  ["ossdex.savedRepos", "the repositories you saved"],
  ["ossdex.recentRepos", "your recently viewed repositories"],
  ["ossdex.discoverMotion", "whether Discover animations are on"],
  ["ossdex.discoverProfile", "your chosen Discover profile"],
  ["ossdex.discoverSeed", "the shuffle seed for Discover (session only)"],
  ["ossdex.repoTypeOverrides", "repository types you corrected by hand"],
];

/** Removes every browser-storage key this site created (all start with `ossdex.`). */
export function clearOssdexLocalData() {
  for (const store of [localStorage, sessionStorage]) {
    try {
      const keys: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && k.startsWith("ossdex.")) keys.push(k);
      }
      keys.forEach((k) => store.removeItem(k));
    } catch {
      /* storage unavailable */
    }
  }
}

export default function LegalModal({ isOpen, onClose }: LegalModalProps) {
  const status = useQuery({ queryKey: ["status"], queryFn: fetchStatus, staleTime: 30_000, enabled: isOpen });
  const contact = status.data?.contact_email ?? null;
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const opener = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    // capture phase so the Guide underneath never sees this Escape
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = prevOverflow;
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const clearData = () => {
    if (!window.confirm("Remove everything ossdex saved in this browser (saved repos, theme, preferences)? The page will reload.")) {
      return;
    }
    clearOssdexLocalData();
    window.location.reload();
  };

  return (
    <div className="modal-backdrop legal-backdrop" onClick={onClose}>
      <article
        ref={dialogRef}
        tabIndex={-1}
        className="repo-modal guide-modal-dialog legal-modal-dialog"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Privacy and Terms"
      >
        <header className="modal-header">
          <div className="modal-title-wrap">
            <span className="brand-logo">
              <IconShieldCheck size={16} />
            </span>
            <div className="modal-title-text">
              <h2>Privacy &amp; Terms</h2>
              <span className="muted small">What ossdex does with data, and what it does not promise</span>
            </div>
          </div>
          <button className="icon-btn" onClick={onClose} title="Close (Esc)" aria-label="Close privacy and terms">
            <IconX size={16} />
          </button>
        </header>

        <div className="modal-body guide-modal-body">
          <div className="guide-section-content legal-content">
            <h3>Terms of use</h3>
            <ul>
              <li>ossdex is provided as is, without warranties. Data can be late, incomplete or wrong.</li>
              <li>Requests are rate limited. Heavy or automated use may be slowed or blocked.</li>
              <li>
                License verdicts, repository types, trademark hints and other scores are informational heuristics.
                They are not legal advice and not trademark clearance. Check the actual license and ask a qualified
                lawyer before you depend on them.
              </li>
            </ul>

            <h3>Who we are not</h3>
            <p>
              Not affiliated with or endorsed by GitHub, arXiv, Anthropic, OpenAI or Google. Product names belong to
              their owners.
            </p>
            <p>Thank you to arXiv for use of its open access interoperability.</p>

            <h3>Privacy</h3>
            <ul>
              <li>
                Your IP address is processed to apply rate limits, and by Cloudflare and the hosting provider that
                deliver this site.
              </li>
              <li>
                Owner avatars are loaded directly from GitHub by your browser. GitHub can see that request (your IP
                address), but we send no referrer.
              </li>
              <li>MCP request bodies (what you ask your AI app) are not logged or stored by ossdex.</li>
              <li>
                There are no accounts. These keys stay in your browser only and are never sent to the server:
                <ul className="legal-keys">
                  {LOCAL_KEYS.map(([k, d]) => (
                    <li key={k}>
                      <code>{k}</code> <span className="muted">{d}</span>
                    </li>
                  ))}
                </ul>
              </li>
            </ul>
            <div className="legal-actions">
              <button type="button" className="legal-clear-btn" onClick={clearData}>
                Clear local data
              </button>
              <span className="muted small">Removes the keys above and reloads the page.</span>
            </div>

            <h3>Licenses and content</h3>
            <p>The ossdex code is released under the MIT license.</p>
            <p>
              Indexed READMEs, descriptions, names and logos belong to their authors and are shown only to help you
              find and evaluate projects.
            </p>

            <h3>Takedown and opt-out</h3>
            <p>
              Owners who want a repository removed or corrected can write to{" "}
              {contact ? (
                <a href={`mailto:${contact}`}>{contact}</a>
              ) : (
                <span className="muted">contact address not configured yet</span>
              )}
              .
            </p>
          </div>
        </div>
      </article>
    </div>
  );
}
