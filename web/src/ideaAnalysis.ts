import type { RepoDetail, RepoTypeId } from "./types";

export interface LicensePosture {
  level: "safe" | "caution" | "restrictive";
  badge: string;
  summary: string;
  saasAllowed: boolean;
  needsSourceBoundary: boolean;
}

export interface ProductPlaybook {
  title: string;
  type: "saas" | "extension" | "vertical" | "services";
  description: string;
  rationale: string;
}

export interface SingleRepoAnalysis {
  licensePosture: LicensePosture;
  forkRatioPct: number | null;
  deploymentSignal: string;
  velocitySignal: string;
  businessPrecedents: string[];
  playbooks: ProductPlaybook[];
  risks: string[];
}

export function getLicensePosture(kind: string | null | undefined): LicensePosture {
  const k = (kind || "none").toLowerCase();
  switch (k) {
    case "permissive":
      return {
        level: "safe",
        badge: "Commercial / SaaS Safe",
        summary: "Can be used in closed-source proprietary products and SaaS with no source disclosure requirements.",
        saasAllowed: true,
        needsSourceBoundary: false,
      };
    case "weak_copyleft":
      return {
        level: "caution",
        badge: "Weak Copyleft (File-Level)",
        summary: "Can be used in a SaaS or proprietary product if kept as an unmodified dependency or library; modifications to this library itself must remain open.",
        saasAllowed: true,
        needsSourceBoundary: true,
      };
    case "copyleft":
      return {
        level: "caution",
        badge: "Copyleft (GPL / Distribution)",
        summary: "Safe for internal SaaS backend execution without distribution, but distributing binaries requires open-sourcing the entire derivative work.",
        saasAllowed: true,
        needsSourceBoundary: true,
      };
    case "network_copyleft":
      return {
        level: "restrictive",
        badge: "Network Copyleft (AGPL)",
        summary: "Running over a network / SaaS triggers reciprocal source code release. Keep strictly behind an independent API/microservice boundary or obtain commercial license.",
        saasAllowed: false,
        needsSourceBoundary: true,
      };
    case "other":
      return {
        level: "restrictive",
        badge: "Source-Available / Custom",
        summary: "Source-available (e.g. BSL, SSPL) or custom terms usually restrict hosting as a competing paid service. Verify LICENSE terms carefully.",
        saasAllowed: false,
        needsSourceBoundary: true,
      };
    default:
      return {
        level: "restrictive",
        badge: "No Open Source License",
        summary: "All rights reserved. Cannot legally be incorporated, hosted, or modified without explicit copyright owner permission.",
        saasAllowed: false,
        needsSourceBoundary: true,
      };
  }
}

function fallbackRepoType(r: RepoDetail): RepoTypeId {
  const fn = (r.full_name || "").toLowerCase();
  const desc = (r.description || "").toLowerCase();
  const topics = (r.topics || []).map((t) => t.toLowerCase());
  if (
    fn.includes("awesome") ||
    topics.includes("awesome") ||
    topics.includes("awesome-list") ||
    desc.includes("curated list") ||
    desc.includes("awesome list")
  ) {
    return "knowledge";
  }
  if (
    topics.includes("course") ||
    topics.includes("tutorial") ||
    topics.includes("book") ||
    desc.includes("course") ||
    desc.includes("tutorial")
  ) {
    return "learning";
  }
  if (topics.includes("template") || topics.includes("boilerplate") || topics.includes("starter")) {
    return "app_service";
  }
  return "general";
}

export function analyzeSingleRepo(r: RepoDetail, overrideType?: RepoTypeId): SingleRepoAnalysis {
  const licensePosture = getLicensePosture(r.license_kind);
  const stars = r.stars || 0;
  const forks = r.forks || 0;
  const forkRatioPct = stars > 0 ? parseFloat(((forks / stars) * 100).toFixed(1)) : null;

  const repoType: RepoTypeId = overrideType ?? r.repo_type?.id ?? fallbackRepoType(r);
  const topics = (r.topics || []).map((t) => t.toLowerCase());
  const desc = (r.description || "").toLowerCase();
  const isTemplate = topics.includes("template") || topics.includes("boilerplate") || topics.includes("starter") || desc.includes("starter kit");
  const isNonSaaSContent = repoType === "learning" || repoType === "knowledge";
  const isNonSaaSProduct =
    repoType === "game" ||
    repoType === "end_user_app" ||
    repoType === "browser_extension" ||
    repoType === "dataset";

  let deploymentSignal = "Standard open-source software component";
  if (repoType === "knowledge") {
    deploymentSignal = "Curated list / reference knowledge base (not a deployable runtime service) [F1]";
  } else if (repoType === "learning") {
    deploymentSignal = "Educational course, book, or guide (not a deployable runtime service) [F1]";
  } else if (repoType === "dataset") {
    deploymentSignal = "Dataset / benchmark collection (focus on licensing, evaluation & pipelines) [F1]";
  } else if (repoType === "game") {
    deploymentSignal = "Interactive game / game engine (focus on gameplay, assets & modding)";
  } else if (repoType === "browser_extension") {
    deploymentSignal = "Browser extension / userscript (runs locally inside the user's browser)";
  } else if (repoType === "end_user_app") {
    deploymentSignal = "Desktop or mobile application installed directly by end users";
  } else if (repoType === "ai_dev_tool") {
    deploymentSignal = "Developer CLI, editor plugin, or AI agent tool (runs in local/CI workflows)";
  } else if (repoType === "research") {
    deploymentSignal = "Research paper implementation / model weights (check compute & reproduction needs)";
  } else if (repoType === "app_service" && isTemplate) {
    deploymentSignal = "Starter template / boilerplate (developer scaffolding rather than turnkey service) [F1]";
  } else if (repoType === "app_service") {
    deploymentSignal = "Self-hosted web app or backend service (candidate for managed hosting)";
  } else if (forkRatioPct !== null) {
    if (forkRatioPct >= 18) {
      deploymentSignal = `Very high fork ratio (${forkRatioPct}%): signals active customization, deployment, or community forks.`;
    } else if (forkRatioPct >= 10) {
      deploymentSignal = `Healthy fork ratio (${forkRatioPct}%): users frequently clone and adapt this project.`;
    } else {
      deploymentSignal = `Library/dependency fork ratio (${forkRatioPct}%): predominantly imported or consumed via packages.`;
    }
  }

  let velocitySignal = "Stable baseline activity";
  if (r.gain_1d && r.gain_1d > 10) {
    velocitySignal = `High breakout velocity: gained +${r.gain_1d.toLocaleString()} stars in the last 24h (daily).`;
  } else if (r.gain_7d && r.gain_7d > 50) {
    velocitySignal = `Sustained momentum: gained +${r.gain_7d.toLocaleString()} stars in the last 7 days (weekly).`;
  }

  const businessPrecedents: string[] = [];
  if (r.money?.signals) {
    for (const sig of r.money.signals) {
      businessPrecedents.push(sig.replace("_", " "));
    }
  }
  if (r.homepage && !businessPrecedents.includes("cloud website")) {
    businessPrecedents.push("external web product");
  }

  // Derive actionable product playbooks tailored to repo type
  const slug = r.full_name.split("/")[1] || r.full_name;
  const playbooks: ProductPlaybook[] = [];

  if (isNonSaaSContent) {
    playbooks.push({
      title: "Interactive Directory, Search & Pro Community",
      type: "vertical",
      description: `Turn ${slug} into a curated directory, interactive learning companion, or verified resource hub.`,
      rationale: "Reference and learning repos cannot be hosted as compute SaaS; value comes from curation, UX, and interactivity.",
    });
  } else if (repoType === "dataset") {
    if (licensePosture.saasAllowed) {
      playbooks.push({
        title: "Clean Hosted Query API / Vertical Search",
        type: "saas",
        description: `Clean, index, and expose ${slug} via a fast query API, Explorer UI, or compliance-ready vertical dataset.`,
        rationale: "Raw datasets are hard to clean and host; buyers pay for normalized schemas, freshness, and fast APIs.",
      });
    }
  } else if (repoType === "research") {
    if (licensePosture.saasAllowed) {
      playbooks.push({
        title: "Turnkey Inference API & SDK",
        type: "saas",
        description: `Wrap ${slug} behind a clean REST/Python SDK that abstracts GPU setup, weights, and batching.`,
        rationale: "Research repos often require complex CUDA setups; developers pay for zero-setup APIs.",
      });
    }
  } else if (repoType === "browser_extension" || repoType === "end_user_app") {
    playbooks.push({
      title: "Pro Sync, Cloud Backup & Team Add-on",
      type: "extension",
      description: `Keep the client local-first and monetize cross-device sync, cloud backup, or team sharing around ${slug}.`,
      rationale: "End-user apps and browser extensions succeed with freemium cloud sync rather than pure server hosting.",
    });
  } else if (repoType === "ai_dev_tool") {
    playbooks.push({
      title: "Team Governance, Hosted Runner or Marketplace Tool",
      type: "extension",
      description: `Package ${slug} with team policy controls, CI/cloud execution, or prebuilt workspace connectors.`,
      rationale: "Local dev/agent tools expand into team revenue via shared policies, audit trails, and hosted runners.",
    });
  } else if (repoType === "game") {
    playbooks.push({
      title: "Managed Multiplayer Hosting, Asset Packs & Tooling",
      type: "services",
      description: `Offer one-click dedicated server hosting, modding portals, or custom server plugins for ${slug}.`,
      rationale: "Open-source games monetize around community servers, tooling, and ecosystem services while respecting the license.",
    });
  } else if (licensePosture.saasAllowed) {
    playbooks.push({
      title: "Managed Cloud & Multi-Tenant SaaS",
      type: "saas",
      description: `Package ${slug} as a turnkey cloud service with managed auth, automated backups, and team collaboration.`,
      rationale: `${licensePosture.badge} allows proprietary hosted services. Relieves teams from managing self-hosted infrastructure.`,
    });
  }

  if (
    licensePosture.saasAllowed &&
    forkRatioPct &&
    forkRatioPct >= 12 &&
    !isNonSaaSContent &&
    !isNonSaaSProduct
  ) {
    playbooks.push({
      title: "Verticalized Turnkey Edition",
      type: "vertical",
      description: `Tailor ${slug} for a specific high-value industry (e.g. Healthcare, Legal, FinTech, DevSecOps) with prebuilt templates and compliance.`,
      rationale: `High fork volume (${forkRatioPct}%) confirms teams spend engineering hours customizing this themselves.`,
    });
  }

  if (playbooks.length < 2) {
    playbooks.push({
      title: isNonSaaSProduct ? "Custom Adaptation & Ecosystem Services" : "Implementation & Support SLA",
      type: "services",
      description: `Offer onboarding, bespoke customization, or guaranteed SLA support around ${r.full_name}.`,
      rationale: "Low-overhead service model requiring no separate proprietary codebase to generate early revenue.",
    });
  }

  const risks: string[] = [];
  if (isNonSaaSContent) {
    risks.push("Category warning (F1): Repository is educational/reference content; cannot be deployed directly as standalone SaaS.");
  } else if (repoType === "game" || repoType === "end_user_app" || repoType === "browser_extension") {
    risks.push(`Distribution posture: ${repoType.replace("_", " ")} software runs on user devices rather than as a pure multi-tenant SaaS backend.`);
  } else if (repoType === "dataset") {
    risks.push("Data rights & attribution: Verify dataset licensing separately from code license before commercial use.");
  }
  const readmeLower = (r.readme_excerpt || "").toLowerCase();
  if (
    readmeLower.includes("openai_api_key") ||
    readmeLower.includes("anthropic_api_key") ||
    readmeLower.includes("pinecone_api_key")
  ) {
    risks.push("Runtime lock-in (F2): README references third-party cloud API keys. Evaluate upstream vendor cost & dependency risk.");
  }
  if (!licensePosture.saasAllowed) {
    risks.push(`License gate: ${licensePosture.badge} limits commercial closed hosting.`);
  }
  if (r.pushed_at) {
    const daysSincePush = Math.floor((Date.now() - new Date(r.pushed_at).getTime()) / (86400 * 1000));
    if (daysSincePush > 90) {
      risks.push(`Maintenance lag: last commit was ${daysSincePush} days ago.`);
    }
  }
  if (r.open_issues && r.open_issues > 500) {
    risks.push(`High issue backlog (${r.open_issues.toLocaleString()} open issues) may signal triaging friction.`);
  }

  return {
    licensePosture,
    forkRatioPct,
    deploymentSignal,
    velocitySignal,
    businessPrecedents,
    playbooks,
    risks,
  };
}

export function buildMcpSingleBrief(
  repo: RepoDetail,
  draft?: { title?: string; targetUser?: string; notes?: string }
): string {
  const analysis = analyzeSingleRepo(repo);
  const promptLines = [
    `# Product Idea Brief: ${draft?.title || repo.full_name}`,
    `**Base Repository**: https://github.com/${repo.full_name} (${repo.stars?.toLocaleString() ?? 0}★, ${repo.forks?.toLocaleString() ?? 0} forks)`,
    `**License**: ${repo.license || "None"} (${analysis.licensePosture.badge})`,
    `**Target User / Market**: ${draft?.targetUser || "Developers and teams needing a robust solution"}`,
    "",
    "## Validation & Market Signals",
    `- **Deployment Ratio**: ${analysis.deploymentSignal}`,
    `- **Velocity**: ${analysis.velocitySignal}`,
    `- **Commercial Signals**: ${analysis.businessPrecedents.length > 0 ? analysis.businessPrecedents.join(", ") : "None detected in README"}`,
    "",
    "## Candidate Product Angles",
    ...analysis.playbooks.map((p) => `- **${p.title}** (${p.type}): ${p.description}\n  *Rationale*: ${p.rationale}`),
    "",
    draft?.notes ? `## User Concept Notes\n${draft.notes}\n` : "",
    "## MCP Exploration Instructions",
    "Use the ossdex MCP tools to validate and deepen this product concept:",
    `1. \`get_repo(full_name="${repo.full_name}")\` for star history and full README preview.`,
    `2. \`find_similar(full_name="${repo.full_name}", license_kinds=["permissive"])\` to discover alternative components or competitors.`,
    `3. \`saas_base(idea="${draft?.title || repo.full_name}")\` to evaluate commercial packaging tradeoffs.`,
  ];

  return promptLines.filter(Boolean).join("\n");
}
