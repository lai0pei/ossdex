import type { RepoDetail, RepoTypeId } from "./types";
import {
  analyzeSingleRepo,
  type SingleRepoAnalysis,
} from "./ideaAnalysis";

/** Visible warning for generated prompts when the repo has no usable open-source license. */
function licenseWarning(repo: { license?: string | null; license_kind?: string | null }): string {
  if (!repo.license || repo.license_kind === "none") {
    return "> **Warning: this repository has no license.** All rights are reserved by default. Do not copy, fork for distribution or build on it without the owner's written permission.";
  }
  if (repo.license_kind === "other") {
    return `> **Warning: custom or unrecognised license (${repo.license}).** Read the LICENSE file yourself and confirm the terms with counsel before commercial use.`;
  }
  return "";
}

export interface PromptTemplate<TContext> {
  id: string;
  title: string;
  category: string;
  badge: string;
  fits: RepoTypeId[] | "all";
  summary: string;
  toolsUsed: string[];
  generate: (ctx: TContext) => string;
}

export interface SingleRepoPromptContext {
  repo: RepoDetail;
  analysis?: SingleRepoAnalysis;
  overrideType?: RepoTypeId;
  draft?: {
    title?: string;
    targetUser?: string;
    notes?: string;
  };
}

export const REPO_TYPE_OPTIONS: { id: RepoTypeId; label: string }[] = [
  { id: "library", label: "Library / framework" },
  { id: "app_service", label: "Self-hosted app / service" },
  { id: "end_user_app", label: "End-user app" },
  { id: "ai_dev_tool", label: "AI agents & dev tools" },
  { id: "learning", label: "Learning" },
  { id: "knowledge", label: "Knowledge & lists" },
  { id: "research", label: "Research code" },
  { id: "dataset", label: "Dataset" },
  { id: "game", label: "Game" },
  { id: "browser_extension", label: "Browser extension" },
  { id: "general", label: "General" },
];

export const REPO_TYPE_LABEL: Record<RepoTypeId, string> = Object.fromEntries(
  REPO_TYPE_OPTIONS.map((o) => [o.id, o.label]),
) as Record<RepoTypeId, string>;

function repoContextLines(repo: RepoDetail, analysis?: SingleRepoAnalysis, overrideType?: RepoTypeId): string[] {
  const a = analysis || analyzeSingleRepo(repo, overrideType);
  const typeLabel = overrideType
    ? `${REPO_TYPE_LABEL[overrideType]} (user override)`
    : (repo.repo_type?.label ?? REPO_TYPE_LABEL.general);
  return [
    `- **Repository**: https://github.com/${repo.full_name} (${(repo.stars || 0).toLocaleString()}★, ${(repo.forks || 0).toLocaleString()} forks)`,
    `- **Detected Type**: ${typeLabel}`,
    repo.description ? `- **Description**: ${repo.description}` : "",
    `- **Primary Language**: ${repo.language || "Unknown"}`,
    `- **Topics**: ${(repo.topics || []).slice(0, 8).join(", ") || "None listed"}`,
    `- **License**: ${repo.license || "None"} (${a.licensePosture.badge})`,
  ].filter(Boolean);
}

// -------------------------------------------------------------
// Single Repository Prompts (Tailored by Repo Type + General)
// -------------------------------------------------------------

export const SINGLE_REPO_CATEGORIES = [
  "All",
  "Ideation & Brainstorming",
  "Learning & 80/20 Mastery",
  "SaaS & Monetization",
  "Architecture & Forking",
  "Market Analysis",
  "Services & Research",
] as const;

export const SINGLE_REPO_PROMPTS: PromptTemplate<SingleRepoPromptContext>[] = [
  // =============================================================
  // General Prompts (always relevant to every repository)
  // =============================================================
  {
    id: "explain-plain-words",
    title: "Explain This Repo in Plain Words",
    category: "Learning & 80/20 Mastery",
    badge: "Explain",
    fits: "all",
    summary:
      "Get a jargon-free explanation of what this repository actually does, who it is for, and a concrete real-world example.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Plain-English Explainer: ${repo.full_name}`,
        "Act as a clear technical educator explaining a project to a smart builder who wants zero buzzwords.",
        "",
        "## Repository Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `If ossdex MCP tools are connected, call \`get_repo(full_name="${repo.full_name}")\` and \`get_readme_section(full_name="${repo.full_name}", query="overview introduction features what is")\`.`,
        "",
        "## Output Deliverables",
        "1. **One-Sentence TL;DR**: What it does and why people star it, in plain everyday language.",
        "2. **Who Uses It & When**: 2–3 concrete situations where someone reaches for this instead of building from scratch or using a generic tool.",
        "3. **How It Fits Together**: A simple mental picture of the moving parts (no dense jargon without defining it first).",
        "4. **Walk-Through Example**: Trace one real input -> output example from start to finish.",
        "5. **Gotchas & Limitations**: What it does *not* handle well or expects you to bring yourself.",
      ].join("\n"),
  },

  {
    id: "pareto-80-20-mastery",
    title: "80/20 Repo Mastery & Prerequisite Guide",
    category: "Learning & 80/20 Mastery",
    badge: "80/20 Learn",
    fits: "all",
    summary:
      "Learn what knowledge you need before starting, the 20% high-value core that delivers 80% of capabilities, what noise to skip, and a 60-minute fast-track lab.",
    toolsUsed: [
      "classify_artifact",
      "get_repo",
      "get_readme_section",
      "get_runtime_dependencies",
    ],
    generate: ({ repo, draft }) => {
      const userBg = draft?.targetUser || draft?.notes ? `\n- **Learner Context / Background**: ${draft?.targetUser || draft?.notes}` : "";

      return [
        `# Pareto 80/20 Repo Mastery & Prerequisite Guide: ${repo.full_name}`,
        `Act as an Elite Principal Engineer and Technical Mentor.`,
        `Your mission: Help a developer master and practically use **${repo.full_name}** using the **Pareto 80/20 Rule**.`,
        `Focus relentlessly on the **20% core knowledge and abstractions that deliver 80% of real-world results**, while explicitly filtering out the 80% edge-case noise that slows beginners down.`,
        "",
        "## Repository Baseline",
        `- **Repository**: https://github.com/${repo.full_name} (${(repo.stars || 0).toLocaleString()}★, ${(repo.forks || 0).toLocaleString()} forks)`,
        `- **Language**: ${repo.language || "Unknown"}`,
        `- **Topics**: ${(repo.topics || []).slice(0, 8).join(", ") || "None listed"}`,
        `- **License**: ${repo.license || "None"}${userBg}`,
        "",
        "## Tool-Assisted Investigation Instructions",
        "Execute the following ossdex MCP tools to inspect this codebase:",
        `1. Run \`classify_artifact(full_name='${repo.full_name}')\` to determine the artifact kind (library, CLI, web app, framework, or template) and deployment profile.`,
        `2. Run \`get_repo(full_name='${repo.full_name}')\` and \`get_readme_section(full_name='${repo.full_name}', query='quickstart installation usage getting-started example api')\` to extract primary entry points and recommended DX.`,
        `3. Run \`get_runtime_dependencies(full_name='${repo.full_name}')\` to check required API keys, cloud backends, database engines, or system tools.`,
        "",
        "## Required Output Deliverables",
        "",
        "### 1. Prerequisite Knowledge Checklist (What Do I Need to Know?)",
        "Split into two strict lists:",
        "- **Must-Know Before Starting (The 20%)**: 2–4 foundational concepts, language syntax idioms, or runtime primitives without which the user will get immediately stuck.",
        "- **Learn On Demand Later (The 80%)**: Secondary topics, deep internals, advanced design patterns, or niche protocols that can safely be looked up later.",
        "",
        "### 2. The 20% High-Value Core (Learn This First)",
        "Identify the **3 to 5 core abstractions, APIs, classes, or CLI commands** that unlock 80% of what this repository actually does in production. For each core piece, explain:",
        "- What it is and why it's the high-leverage entry point.",
        "- A minimal, clean 5–10 line code snippet or CLI invocation showing its canonical usage.",
        "",
        "### 3. The 80% Noise (Safely Skip Initially)",
        "Explicitly list the 3–5 features, configuration flags, secondary adapters, legacy options, or advanced internal modules that beginners waste hours trying to learn but rarely need on Day 1.",
        "",
        "### 4. 60-Minute Hands-On Fast-Track Lab",
        "A minute-by-minute practical roadmap to get running and producing real output:",
        "- **Mins 0–15 (Environment & Dependencies)**: Exact runtime setup, dependency install commands, and environment variables verification.",
        "- **Mins 15–35 (First Working Execution)**: Running the simplest 'Hello World' or primary workflow, and inspecting the generated output.",
        "- **Mins 35–60 (First Custom Modification)**: Modifying a core parameter, writing a small wrapper function, or testing a custom input to prove practical understanding.",
        "",
        "### 5. Top 3 Beginner Pitfalls & Environment Traps",
        "Based on the README and runtime dependencies, highlight the 3 most common stumbling blocks (e.g. missing API keys, Python/Node version conflicts, OS-specific binaries, docker permissions) and provide the exact prevention/fix for each.",
      ].filter(Boolean).join("\n");
    },
  },

  {
    id: "compare-with-alternatives",
    title: "Compare with Top Alternatives",
    category: "Market Analysis",
    badge: "Compare",
    fits: "all",
    summary:
      "Compare this project side-by-side against its closest open-source and commercial alternatives across tradeoffs, activity, and lock-in.",
    toolsUsed: ["find_similar", "compare_repos", "get_repo"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Side-by-Side Alternatives Comparison: ${repo.full_name}`,
        "Act as a pragmatic Staff Engineer evaluating build-or-adopt options.",
        "",
        "## Repository Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `1. Run \`find_similar(full_name="${repo.full_name}", limit=5)\` to locate the closest open-source peers.`,
        `2. Run \`compare_repos(full_names=["${repo.full_name}", ...peers])\` to compare stars, growth velocity, license posture, and maintenance.`,
        "",
        "## Output Deliverables",
        "1. **Comparison Table**: Contrast this repo with 3–5 serious alternatives (open-source and commercial) across focus, stack, setup effort, maintenance health, and license.",
        "2. **Where This Repo Wins**: Specific strengths that make it stand out.",
        "3. **Where Competitors Beat It**: Missing features, ecosystem maturity gaps, or scaling limits.",
        "4. **Decision Rule**: Exact criteria for choosing this project vs. each alternative.",
      ].join("\n"),
  },

  {
    id: "is-this-right-for-me",
    title: "Is This Right for Me?",
    category: "Learning & 80/20 Mastery",
    badge: "Fit Check",
    fits: "all",
    summary:
      "Get a fast, honest go / no-go fit assessment based on your goals, maintenance risks, license terms, and adoption friction.",
    toolsUsed: ["classify_artifact", "get_maintainer_health", "license_audit"],
    generate: ({ repo, analysis, overrideType, draft }) =>
      [
        `# Fit & Risk Check: Should I Use ${repo.full_name}?`,
        "Act as a candid Technical Advisor. Give a balanced recommendation rather than hype.",
        "",
        "## Repository Context",
        ...repoContextLines(repo, analysis, overrideType),
        draft?.notes ? `- **My Goal / Context**: ${draft.notes}` : "- **My Goal / Context**: (I will paste my requirements or ask follow-up questions here.)",
        "",
        "## Optional MCP Investigation",
        `If ossdex MCP tools are connected, inspect \`classify_artifact(full_name="${repo.full_name}")\`, \`get_maintainer_health(full_name="${repo.full_name}")\`, and \`license_audit(full_name="${repo.full_name}")\`.`,
        "",
        "## Output Deliverables",
        "1. **Fit Verdict (`Good fit` / `Use with caveats` / `Skip`)**: Why it matches or misses common needs.",
        "2. **Setup & Learning Cost**: Realistic time to first value and hidden prerequisites.",
        "3. **Maintenance & Bus-Factor Signals**: Activity, open-issue load, breaking-change risk.",
        "4. **If Not This, What Instead?**: 2 concrete fallback recommendations.",
      ].join("\n"),
  },

  // =============================================================
  // Learning Prompts (courses, tutorials, books, notes, roadmaps)
  // =============================================================
  {
    id: "learning-study-plan",
    title: "Personal Study Plan & Milestone Schedule",
    category: "Learning & 80/20 Mastery",
    badge: "Study Plan",
    fits: ["learning"],
    summary:
      "Turn this course, book, or guide into a structured week-by-week syllabus matched to your time budget and current skill level.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType, draft }) =>
      [
        `# Personal Study Plan: ${repo.full_name}`,
        "Act as a Senior Curriculum Designer and Technical Coach.",
        "",
        "## Learning Material Context",
        ...repoContextLines(repo, analysis, overrideType),
        draft?.targetUser ? `- **My Background**: ${draft.targetUser}` : "",
        draft?.notes ? `- **Target Timeline / Hours per Week**: ${draft.notes}` : "- **Default Pace**: Assume 4–6 hours/week over 4 weeks unless told otherwise.",
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="syllabus curriculum chapters lessons table of contents")\` to read the topic breakdown.`,
        "",
        "## Output Deliverables",
        "1. **Readiness Check**: Core prerequisites to brush up on in Day 1 (and what *not* to pre-study).",
        "2. **Week-by-Week Syllabus**: Concrete modules/chapters per week, ordered by highest practical leverage.",
        "3. **Checkpoints**: How to test myself at the end of each week before moving on.",
        "4. **Optional Deep Dives**: Sections safe to skim or treat strictly as later reference.",
      ].filter(Boolean).join("\n"),
  },

  {
    id: "learning-quiz-flashcards",
    title: "Active-Recall Quiz & Flashcards",
    category: "Learning & 80/20 Mastery",
    badge: "Quiz / Cards",
    fits: ["learning"],
    summary:
      "Generate conceptual questions, debugging traps, and concise spaced-repetition flashcards from the concepts taught in this repo.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Active-Recall Quiz & Flashcards: ${repo.full_name}`,
        "Act as a Socratic Tutor focused on retention and deep intuition rather than rote memorization.",
        "",
        "## Material Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="concepts examples exercises overview")\` to ground questions in the actual syllabus.`,
        "",
        "## Output Deliverables",
        "1. **10 Concept Questions (Easy -> Hard)**: Cover core intuition, trade-offs, and \"why does this break?\" edge cases (put an Answer Key in a collapsed/separate section at the bottom).",
        "2. **12 Front/Back Flashcards**: Concise Q&A pairs suitable for Anki/Obsidian.",
        "3. **3 Common Misconceptions**: Subtle traps learners fall into and crisp counterexamples.",
      ].join("\n"),
  },

  {
    id: "learning-practice-projects",
    title: "3 Progressive Practice Projects",
    category: "Learning & 80/20 Mastery",
    badge: "Practice Projects",
    fits: ["learning"],
    summary:
      "Turn passive reading into hands-on mastery with 3 self-contained build challenges ranging from a 1-hour warm-up to a portfolio project.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Progressive Practice Projects: ${repo.full_name}`,
        "Act as a Project-Based Engineering Mentor.",
        "",
        "## Material Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="projects labs exercises chapters")\` to align exercises with the repo's concepts.`,
        "",
        "## Output Deliverables",
        "Design 3 builds tied directly to the concepts in this repo:",
        "1. **Warm-Up (60 mins)**: Focused drill proving core mechanics work end-to-end.",
        "2. **Intermediate Build (Weekend)**: Realistic mini-project combining 2–3 core ideas with tests.",
        "3. **Capstone / Extension (1–2 weeks)**: Portfolio-worthy variation with measurable acceptance criteria and stretch goals.",
        "For each project list: goal, deliverables checklist, hints when stuck, and how to verify correctness.",
      ].join("\n"),
  },

  // =============================================================
  // Knowledge & Lists Prompts (awesome lists, cheatsheets, directories)
  // =============================================================
  {
    id: "knowledge-pick-best-5",
    title: "Pick the Best 5 for My Need",
    category: "Market Analysis",
    badge: "Pick Top 5",
    fits: ["knowledge"],
    summary:
      "Cut through dozens or hundreds of curated links in this list and shortlist the 5 best-maintained options for your specific goal.",
    toolsUsed: ["get_repo", "get_readme_section", "search_repos"],
    generate: ({ repo, analysis, overrideType, draft }) =>
      [
        `# Curated Shortlist from ${repo.full_name}`,
        "Act as a Principal Technical Scout helping me avoid link overload.",
        "",
        "## List Context",
        ...repoContextLines(repo, analysis, overrideType),
        draft?.notes ? `- **My Specific Need / Stack**: ${draft.notes}` : "- **My Specific Need**: (Describe your stack, scale, or constraints, or ask me 3 clarifying questions first.)",
        "",
        "## Optional MCP Investigation",
        `1. Call \`get_readme_section(full_name="${repo.full_name}", query="contents categories tools")\` to scan sections.`,
        `2. Cross-check top candidates with \`search_repos\` or \`get_repo\` to verify active maintenance and license compatibility.`,
        "",
        "## Output Deliverables",
        "1. **Top 5 Picks**: Why each made the cut, best use case, license, and potential downsides.",
        "2. **Notable Traps**: Popular-looking entries in the list that are outdated or abandoned.",
        "3. **Recommended Starter Combo**: Which 1–2 items to trial first today.",
      ].join("\n"),
  },

  {
    id: "knowledge-map-landscape",
    title: "Map the Category Landscape",
    category: "Market Analysis",
    badge: "Map Landscape",
    fits: ["knowledge"],
    summary:
      "Synthesize the sub-categories, dominant patterns, and emerging winners covered across this curated list or cheatsheet.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Ecosystem Landscape Map: ${repo.full_name}`,
        "Act as a Technology Analyst.",
        "",
        "## Source Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="contents introduction sections")\` to map the full taxonomy.`,
        "",
        "## Output Deliverables",
        "1. **Taxonomy Overview**: Clean grouping of the space into 4–7 clear pillars (include a Mermaid diagram if helpful).",
        "2. **Key Trade-Off Axes**: The 3 decisions that separate approaches in this domain.",
        "3. **Defaults vs. Rising Challengers**: Mature standards vs. newer approaches gaining traction.",
      ].join("\n"),
  },

  {
    id: "knowledge-find-gaps",
    title: "Find Gaps & Underserved Product Ideas",
    category: "Ideation & Brainstorming",
    badge: "Spot Gaps",
    fits: ["knowledge"],
    summary:
      "Spot missing categories, developer friction, and commercialization opportunities hidden inside this ecosystem directory.",
    toolsUsed: ["get_repo", "get_readme_section", "find_niches"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# White-Space & Gap Analysis: ${repo.full_name}`,
        "Act as a Product Strategist mining an ecosystem directory for unmet needs.",
        "",
        "## Source Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `1. Run \`get_readme_section(full_name="${repo.full_name}", query="contents tools platforms")\` to see what is crowded vs. sparse.`,
        `2. Optionally run \`find_niches\` on related topics to cross-check star velocity and commercial gaps.`,
        "",
        "## Output Deliverables",
        "1. **Overcrowded Slots**: Areas where dozens of redundant tools already compete.",
        "2. **3 Clear White-Space Gaps**: Workflows users still stitch together manually with scripts or spreadsheets.",
        "3. **3 Concrete Build Ideas**: Unification tools, interactive directory/SaaS products, or missing adapters worth validating.",
      ].join("\n"),
  },

  // =============================================================
  // Library / Framework Prompts
  // =============================================================
  {
    id: "library-integrate-stack",
    title: "Integrate Into My Existing Stack",
    category: "Architecture & Forking",
    badge: "Integrate",
    fits: ["library"],
    summary:
      "Design a minimal wrapper/adapter, dependency footprint check, and production rollout plan to adopt this library cleanly.",
    toolsUsed: ["get_repo", "get_readme_section", "get_package_adoption", "license_audit"],
    generate: ({ repo, analysis, overrideType, draft }) =>
      [
        `# Stack Integration Plan: ${repo.full_name}`,
        "Act as a Principal Application Engineer.",
        "",
        "## Library Context",
        ...repoContextLines(repo, analysis, overrideType),
        draft?.notes ? `- **Target Application Stack**: ${draft.notes}` : "",
        "",
        "## Optional MCP Investigation",
        `If ossdex MCP tools are connected, call \`get_readme_section(full_name="${repo.full_name}", query="install usage quickstart api")\`, \`get_package_adoption(full_name="${repo.full_name}")\`, and \`license_audit(full_name="${repo.full_name}")\`.`,
        "",
        "## Output Deliverables",
        "1. **Install & Runtime Footprint**: Package install command, native/system dependencies, and bundle or memory overhead.",
        "2. **Thin Adapter Pattern**: A 15–30 line wrapper interface so the rest of my codebase does not couple tightly to upstream types.",
        "3. **Error Handling, Testing & Mocking**: How to test code using this dependency reliably in CI.",
        "4. **Migration & Exit Path**: Upgrade sensitivity and how easy it would be to swap out later.",
      ].filter(Boolean).join("\n"),
  },

  {
    id: "codebase-mental-model",
    title: "Codebase Mental Model & Extension Walkthrough",
    category: "Learning & 80/20 Mastery",
    badge: "Mental Model",
    fits: ["library", "app_service"],
    summary:
      "Build an architectural mental model of the codebase, pinpoint the top 20% files/directories to read first, and map clean extension points.",
    toolsUsed: [
      "classify_artifact",
      "get_repo",
      "get_readme_section",
      "analyze_forks",
    ],
    generate: ({ repo, draft }) => {
      const userBg = draft?.notes ? `\n- **Customization Goal**: ${draft.notes}` : "";

      return [
        `# Codebase Mental Model & Extension Walkthrough: ${repo.full_name}`,
        `Act as the Lead Architect of **${repo.full_name}**.`,
        `Your mission: Give a developer a clear mental model of how this codebase works, where data flows, which files to read first, and how to safely extend it without breaking upstream compatibility.`,
        "",
        "## Repository Context",
        `- **Repository**: https://github.com/${repo.full_name} (${(repo.stars || 0).toLocaleString()}★, ${(repo.forks || 0).toLocaleString()} forks)`,
        `- **Primary Language**: ${repo.language || "code"}${userBg}`,
        "",
        "## Tool-Assisted Investigation Instructions",
        `1. Run \`classify_artifact(full_name='${repo.full_name}')\` to review architecture and host ecosystem.`,
        `2. Run \`get_repo(full_name='${repo.full_name}')\` and \`get_readme_section(full_name='${repo.full_name}', query='architecture design components overview data-flow')\` to inspect architectural documentation.`,
        `3. Run \`analyze_forks(full_name='${repo.full_name}')\` to see whether forks modify deployment configs, UI, or core algorithms.`,
        "",
        "## Required Output Deliverables",
        "",
        "### 1. System Mental Model & Data Flow",
        "- Provide a concise mental model of how the system processes input: Input &rarr; Validation &rarr; Core Engine &rarr; State / Storage &rarr; Output.",
        "- Include a clean Mermaid flowchart or sequence diagram summarizing the component interactions.",
        "",
        "### 2. Top 20% Codebase Tour (5 Essential Files / Modules)",
        "Rank the top 5 most important directories, files, or classes to inspect first in order of reading (1 &rarr; 5):",
        "- For each file: file path / name, its single responsibility in the system, and what key pattern or function to observe.",
        "",
        "### 3. Clean Extension Seams",
        "How to add new capabilities, plugins, or custom logic cleanly:",
        "- Identify the official plugin interface, middleware pipeline, or subclassing points.",
        "- How to extend it *without* modifying core files so you can easily pull upstream git updates.",
        "",
        "### 4. 30-Minute Customization Challenge",
        "- A concrete, self-contained mini-challenge (e.g. 'Add a custom logging middleware', 'Plug in a new parser', or 'Expose a custom CLI flag') to prove you have mastered the codebase.",
      ].filter(Boolean).join("\n");
    },
  },

  // =============================================================
  // Self-Hosted App / Service Prompts
  // =============================================================
  {
    id: "idea-articulator",
    title: "What Can I Build? Product Idea Articulator",
    category: "Ideation & Brainstorming",
    badge: "Idea Articulation",
    fits: ["app_service"],
    summary:
      "Explore this repo with ossdex tools to discover, brainstorm, and articulate 5 concrete, commercially viable product/startup ideas.",
    toolsUsed: [
      "classify_artifact",
      "get_repo",
      "get_commercial_landscape",
      "license_audit",
    ],
    generate: ({ repo, analysis, overrideType, draft }) => {
      const a = analysis || analyzeSingleRepo(repo, overrideType);
      const targetUser = draft?.targetUser || "";
      const notes = draft?.notes || "";

      return [
        `# Product Idea Articulation & Brainstorming: ${repo.full_name}`,
        `Act as an Elite Product Strategist and Open-Source Venture Scout.`,
        `Your mission: Explore repository **${repo.full_name}** and articulate **5 concrete, commercially viable product/startup ideas** that can be built on top of or around this project.`,
        "",
        "## Repository Context",
        `- **Anchor Repository**: https://github.com/${repo.full_name} (${(repo.stars || 0).toLocaleString()}★, ${(repo.forks || 0).toLocaleString()} forks)`,
        `- **Language & Topics**: ${repo.language || "Unknown"} · ${(repo.topics || []).slice(0, 6).join(", ") || "None"}`,
        `- **License Claim**: ${repo.license || "None"} (${a.licensePosture.badge})`,
        targetUser ? `- **Target Persona Hint**: ${targetUser}` : "",
        notes ? `- **User Inspiration / Focus**: ${notes}` : "",
        "",
        "## Tool-Assisted Discovery Workflow",
        "Execute the following ossdex MCP diagnostic tools to uncover real capabilities and market gaps:",
        `1. Run \`classify_artifact(full_name='${repo.full_name}')\` to determine the artifact kind (app vs library vs framework vs cli vs template) and viable SaaS shapes.`,
        `2. Run \`get_repo(full_name='${repo.full_name}')\` and \`get_readme_section(full_name='${repo.full_name}', query='architecture api installation configuration')\` to inspect capabilities and technical friction.`,
        `3. Run \`get_commercial_landscape(full_name='${repo.full_name}')\` and \`find_similar(full_name='${repo.full_name}')\` to see what paid products or competitors exist in this niche.`,
        `4. Run \`license_audit(full_name='${repo.full_name}')\` to ensure that closed/hosted commercialization is permitted.`,
        "",
        "## Required Output Deliverables",
        "Formulate **5 distinct, high-conviction product concepts** (e.g., Turnkey Multi-Tenant SaaS, Managed Cloud API, Vertical Industry Edition, Developer DX/GUI Plugin, Productized Workflow Automation).",
        "",
        "For EACH of the 5 product concepts, provide:",
        "1. **Product Name & One-Sentence Articulation**: 'An [X] for [Persona Y] that solves [Pain Z] without [Friction W]'.",
        "2. **Feasible Commercial Shape**: Must match the artifact's true nature (e.g. hosted service, API wrapper, IDE plugin, or VPC appliance).",
        "3. **The 80/20 Value Split**: Exactly what this open-source repo provides out-of-the-box (80%) vs. what proprietary value you build on top (20%).",
        "4. **Grounded Evidence**: Which specific README capability, gap, or commercial precedent shows people will pay for this.",
        "5. **Monetization & Pricing Wedge**: Free tier vs. Entry tier (\$29-\$99/mo) vs. Enterprise tier (\$500+/mo).",
        "6. **14-Day MVP Scope & Kill Test**: The single leanest slice to build and 1 falsifiable test to validate demand in 48 hours.",
      ].filter(Boolean).join("\n");
    },
  },

  {
    id: "persona-use-case-matrix",
    title: "Buyer Persona & Industry Use-Case Brainstormer",
    category: "Ideation & Brainstorming",
    badge: "Use Cases",
    fits: ["app_service"],
    summary:
      "Map this repository into 4 high-value vertical industries and formulate tailored product concepts, buyer titles, and workflows for each.",
    toolsUsed: [
      "classify_artifact",
      "get_repo",
      "get_readme_section",
    ],
    generate: ({ repo, analysis, overrideType, draft }) => {
      const a = analysis || analyzeSingleRepo(repo, overrideType);
      return [
        `# Buyer Persona & Vertical Use-Case Brainstorming: ${repo.full_name}`,
        `Act as an Enterprise Market Strategist.`,
        `Your goal: Take the horizontal technical capabilities of **${repo.full_name}** and brainstorm **4 high-ACV vertical industry applications** where enterprise buyers have urgent budget.`,
        "",
        "## Base Project Data",
        `- **Repository**: https://github.com/${repo.full_name} (${(repo.stars || 0).toLocaleString()}★, ${(repo.forks || 0).toLocaleString()} forks)`,
        `- **Primary Language**: ${repo.language || "code"}`,
        `- **License**: ${repo.license || "None"} (${a.licensePosture.badge})`,
        `- **Deployment Signals**: ${a.deploymentSignal}`,
        draft?.notes ? `- **Domain Notes**: ${draft.notes}` : "",
        "",
        "## Tool-Assisted Investigation",
        `1. Run \`get_repo(full_name='${repo.full_name}')\` and \`get_readme_section(full_name='${repo.full_name}', query='features use-cases examples')\` to review core capabilities.`,
        "",
        "## Output Deliverables",
        "Formulate 4 non-obvious vertical market applications (e.g. FinTech / Wealth Management, Healthcare / BioTech, DevSecOps / Cloud Security, E-Commerce / Retail, LegalTech).",
        "",
        "For each vertical, articulate:",
        "1. **Target Buyer Persona**: Specific job title (e.g. VP of Security, Head of Claims Processing, Lead ML Engineer).",
        "2. **Painful Workflow Today**: How they currently solve this problem and what makes it slow, risky, or expensive.",
        "3. **Tailored Product Pitch**: How this repo is packaged into a solution tailored to their exact vocabulary and workflow.",
        "4. **Required Vertical Connectors & Compliance**: Mandatory domain standards (e.g., HIPAA, SOC2, PCI-DSS, FHIR, ERP/CRM hooks).",
        "5. **Estimated ACV (Annual Contract Value)**: Realistic price point (\$10k-\$50k/year) and ROI justification.",
      ].filter(Boolean).join("\n");
    },
  },

  // Flagship Audit: Product Idea Brief Evaluator (F1-F10)
  {
    id: "evaluate-brief",
    title: "Product Idea Brief Evaluator (F1–F10)",
    category: "SaaS & Monetization",
    badge: "F1–F10 Audit",
    fits: ["app_service"],
    summary:
      "Run evidence-based evaluation of a Product Idea Brief against the 10 commercialization failure modes (F1-F10) to verify claims and produce a pursue/narrow/reject verdict.",
    toolsUsed: [
      "classify_artifact",
      "get_runtime_dependencies",
      "classify_growth",
      "analyze_forks",
      "get_package_adoption",
      "get_commercial_landscape",
      "check_name_collision",
      "license_audit",
      "platform_compat",
      "evaluate_brief",
    ],
    generate: ({ repo, analysis, draft }) => {
      const a = analysis || analyzeSingleRepo(repo);
      const targetUser = draft?.targetUser || "Technical teams & enterprises";
      const notes = draft?.notes || "Turnkey managed edition with team workspace & SSO";

      return [
        `Evaluate the following Product Idea Brief for repository: ${repo.full_name}.`,
        "",
        "### Proposed Product Brief",
        `- **Anchor Repository**: ${repo.full_name} (${(repo.stars || 0).toLocaleString()}★, ${(repo.forks || 0).toLocaleString()} forks)`,
        `- **License Claim**: ${repo.license || "None"} (${a.licensePosture.badge})`,
        `- **Proposed Target User**: ${targetUser}`,
        `- **Proposed Commercial Angle**: ${notes}`,
        "",
        "### Verification Workflow (Preventing F1–F10 Failure Modes)",
        "Please invoke the ossdex MCP diagnostic tools in sequence:",
        `1. **F1 & F10 (Category Error & Provenance)**: Call \`classify_artifact(full_name='${repo.full_name}')\`. Confirm whether it is a deployable app, library, template, or awesome-list, and which SaaS shapes are feasible.`,
        `2. **F2 (Hidden Lock-In)**: Call \`get_runtime_dependencies(full_name='${repo.full_name}')\`. Audit required upstream APIs, backends, or vendor credentials and evaluate lock-in risk.`,
        `3. **F3 (Velocity Misread)**: Call \`classify_growth(full_name='${repo.full_name}', days=60)\`. Distinguish launch spikes from sustained momentum; inspect half-life and 30-day projection.`,
        `4. **F4 (Fork Misread)**: Call \`analyze_forks(full_name='${repo.full_name}')\` and \`get_package_adoption(full_name='${repo.full_name}')\` to verify genuine production customization vs template copies.`,
        `5. **F5 (Commercial Precedent)**: Call \`get_commercial_landscape(full_name='${repo.full_name}')\` and \`get_company_events(full_name='${repo.full_name}')\` to audit existing paid vendors and funding history.`,
        `6. **F6 (Name Collision)**: Call \`check_name_collision(name='${repo.full_name.split("/")[1]}')\` to spot conflicting repos or trademarks.`,
        `7. **F7 (License Audit)**: Call \`license_audit(full_name='${repo.full_name}')\` to verify system binaries (e.g. ffmpeg), model weights, and reciprocal copyleft gates.`,
        `8. **F8 (Platform Compatibility)**: Call \`platform_compat(full_name='${repo.full_name}')\` to test serverless, GPU, and persistent disk constraints.`,
        `9. **Composite Synthesis**: Call \`evaluate_brief(full_name='${repo.full_name}', angles=['saas', 'services', 'vertical', 'plugin'])\`.`,
        "",
        "### Required Output Deliverables",
        "1. **Signal Verdict**: Clear verdict (`pursue`, `narrow`, or `reject`) with corrected assumptions.",
        "2. **Angle Assessment**: Scored viable commercial shapes (SaaS, managed API, vertical edition, or services) and specific blockers.",
        "3. **Recommended Wedge**: The single sharpest entry-point product offer.",
        "4. **Concrete Kill Tests**: 2 falsifiable tests to run within 48 hours before committing capital.",
      ].join("\n");
    },
  },
  // Category: SaaS & Monetization
  {
    id: "managed-cloud",
    title: "Managed Cloud SaaS Wrapper",
    category: "SaaS & Monetization",
    badge: "SaaS",
    fits: ["app_service"],
    summary:
      "Turn this open-source tool into a turnkey multi-tenant SaaS with authentication, managed infrastructure, and team billing.",
    toolsUsed: ["get_repo", "find_similar", "saas_base"],
    generate: ({ repo, analysis, draft }) => {
      const a = analysis || analyzeSingleRepo(repo);
      return [
        `# Product Idea: Managed Cloud SaaS Wrapper for ${repo.full_name}`,
        `**Base Repository**: https://github.com/${repo.full_name} (${repo.stars?.toLocaleString() ?? 0}★, ${repo.forks?.toLocaleString() ?? 0} forks)`,
        `**License**: ${repo.license || "None"} (${a.licensePosture.badge})`,
        `**Proposed Product**: ${draft?.title || `Cloud edition of ${repo.full_name.split("/")[1]}`}`,
        `**Target Customer**: ${draft?.targetUser || "Teams and businesses that want this capability without self-hosting operations"}`,
        "",
        "## Validation & Architecture Signals",
        `- **License Gate**: ${a.licensePosture.summary}`,
        `- **Deployment Signal**: ${a.deploymentSignal}`,
        `- **Growth Velocity**: ${a.velocitySignal}`,
        `- **Commercial Precedents**: ${a.businessPrecedents.length > 0 ? a.businessPrecedents.join(", ") : "None detected in README"}`,
        draft?.notes ? `\n## User Product Notes\n${draft.notes}\n` : "",
        "## MCP Client Instructions",
        "Act as a Principal Product Architect. Run the following ossdex MCP tools to validate and design the hosted SaaS product:",
        `1. Execute \`get_repo(full_name="${repo.full_name}")\` to inspect recent star velocity, releases, and README dependencies.`,
        `2. Execute \`find_similar(full_name="${repo.full_name}", license_kinds=["permissive"])\` to map alternative engines or competitor products.`,
        `3. Execute \`saas_base(idea="${draft?.title || repo.full_name}", language="${repo.language || ""}")\` to evaluate commercial hosting considerations.`,
        "",
        "## Output Deliverables",
        "- **Value Proposition**: Why users will pay $29-$199/month rather than self-host (e.g. 1-click deploys, automated upgrades, SOC2/SSO, managed storage).",
        "- **Technical SaaS Architecture**: How to wrap the open-source backend with a multi-tenant API gateway, tenant database isolation, and billing (Stripe).",
        "- **Pricing & Packaging Matrix**: Free self-hosted tier vs. Managed Cloud Starter vs. Business Team tier.",
        "- **Go-To-Market Wedge**: Where early users hang out and how to convert existing self-hosters into paid cloud subscribers.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },

  {
    id: "vertical-saas",
    title: "Vertical Industry Edition",
    category: "SaaS & Monetization",
    badge: "Vertical",
    fits: ["app_service"],
    summary:
      "Specialize this project for an underserved vertical (FinTech, Healthcare, Legal, Cyber) with compliance and prebuilt workflows.",
    toolsUsed: ["get_repo", "saas_base"],
    generate: ({ repo, analysis, draft }) => {
      const a = analysis || analyzeSingleRepo(repo);
      return [
        `# Product Idea: Vertical Industry Edition for ${repo.full_name}`,
        `**Base Repository**: https://github.com/${repo.full_name} (${repo.stars?.toLocaleString() ?? 0}★, ${repo.language || "code"})`,
        `**License**: ${repo.license || "None"} (${a.licensePosture.badge})`,
        `**Vertical Concept**: ${draft?.title || `Verticalized ${repo.full_name.split("/")[1]}`}`,
        `**Target Industry & Buyer**: ${draft?.targetUser || "Regulated enterprises (Healthcare, Legal, Financial Services, or Defense)"}`,
        "",
        "## Market Signals",
        `- **Fork Volume**: ${a.forkRatioPct != null ? `${a.forkRatioPct}% forks to stars ratio` : "N/A"} (${a.deploymentSignal})`,
        draft?.notes ? `\n## Context & Domain Specifics\n${draft.notes}\n` : "",
        "## MCP Client Instructions",
        "Use the ossdex MCP server to uncover industry pain points and design a high-ACV vertical SaaS:",
        `1. Run \`get_repo(full_name="${repo.full_name}")\` to check whether enterprise money signals or integrations already exist.`,
        "",
        "## Output Deliverables",
        "- **Target Vertical Fit**: Specific industry workflows and regulations (HIPAA, GDPR, SOC2, FINRA) addressed.",
        "- **Differentiating Moat**: Prebuilt templates, schemas, and compliance connectors that general-purpose tools do not provide.",
        "- **Enterprise Packaging**: On-prem / VPC private deployment options alongside cloud SaaS.",
        "- **Sales Strategy**: Inbound content and partner-channel strategy to close \$10k-\$50k annual contracts.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },

  {
    id: "open-core-gate",
    title: "Open-Core & Enterprise Gate Split",
    category: "SaaS & Monetization",
    badge: "Open-Core",
    fits: ["app_service"],
    summary:
      "Define what remains open-source in the community edition vs. what gets gated into a paid enterprise license.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, draft }) => {
      const a = analysis || analyzeSingleRepo(repo);
      return [
        `# Product Strategy: Open-Core Feature Gate Split for ${repo.full_name}`,
        `**Base Repository**: https://github.com/${repo.full_name} (${repo.stars?.toLocaleString() ?? 0}★)`,
        `**License**: ${repo.license || "None"} (${a.licensePosture.badge})`,
        `**Product Goal**: ${draft?.title || "Commercial Open-Core Offering"}`,
        "",
        "## Base Technical Posture",
        `- **License Terms**: ${a.licensePosture.summary}`,
        `- **Commercial Hints**: ${a.businessPrecedents.join(", ") || "Community baseline"}`,
        draft?.notes ? `\n## Notes & Existing Modules\n${draft.notes}\n` : "",
        "## MCP Client Instructions",
        `1. Run \`get_readme_section(full_name="${repo.full_name}", query="features architecture plugins extensions")\` to map the codebase's modular boundaries.`,
        `2. Run \`get_repo(full_name="${repo.full_name}")\` to verify the exact license terms and contributors.`,
        "",
        "## Output Deliverables",
        "- **Community Edition (Open Source)**: Core engine, single-user/developer experience, standard CLI/API, self-hosting documentation.",
        "- **Enterprise Edition (Proprietary / Paid License)**: SSO/SAML 2.0, SCIM provisioning, RBAC & granular permissions, immutable audit logs, team workspaces, multi-region sync.",
        "- **Licensing Model**: Dual-licensing (AGPL + Commercial) vs. Open-Core (Apache 2.0 core + proprietary enterprise extension modules).",
        "- **Pricing Structure**: Developer Free vs. Pro (\$20/seat) vs. Enterprise (\$50+/seat + dedicated support).",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },

  // Category: Architecture & Forking
  {
    id: "fork-rebrand",
    title: "Fork, Rebrand & White-Label Audit",
    category: "Architecture & Forking",
    badge: "Rebrand",
    fits: ["app_service"],
    summary:
      "Plan a branded derivative of a project: fork it, rename it where the license allows, keep every required copyright and license notice, and set up merge sync.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, draft }) => {
      const a = analysis || analyzeSingleRepo(repo);
      return [
        `# Technical Plan: Fork, Rebrand & White-Label Audit for ${repo.full_name}`,
        `**Upstream Repository**: https://github.com/${repo.full_name} (${repo.license || "No license"} - ${a.licensePosture.badge})`,
        `**New Product Identity**: ${draft?.title || "White-labeled Derivative Product"}`,
        `**Target Buyer**: ${draft?.targetUser || "B2B customers requiring customized branded portals"}`,
        licenseWarning(repo),
        "",
        "## Legal & Maintenance Posture",
        `- **License Verdict**: ${a.licensePosture.summary}`,
        `- **Upstream Maintenance**: Last pushed ${repo.pushed_at || "unknown"}. Risks: ${a.risks.join("; ") || "None highlighted"}.`,
        draft?.notes ? `\n## User Notes\n${draft.notes}\n` : "",
        "## MCP Client Instructions",
        `1. Run \`get_repo(full_name="${repo.full_name}")\` to review the full license text and repository metadata.`,
        `2. Run \`get_readme_section(full_name="${repo.full_name}", query="contributing license trademark building")\` to check for trademark guidelines and build instructions.`,
        "",
        "## Output Deliverables",
        "- **Trademark & Copyright Compliance**: How to keep every required copyright and license notice intact (never remove them) while renaming the product. Renaming does not clear trademarks: check the upstream trademark policy and get the owner's written permission where the repo has no license. This is an informational plan, not legal advice.",
        "- **Codebase Rebranding Checklist**: Front-end assets, UI color schemes, API endpoints, package names, and telemetry/analytics settings (review them; do not alter license or attribution files).",
        "- **Upstream Merge Maintenance Strategy**: Git branching strategy (upstream tracking branch) to pull security patches without breaking customizations.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },

  {
    id: "license-boundary",
    title: "License Compliance & Clean-Room Boundary",
    category: "Architecture & Forking",
    badge: "Compliance",
    fits: ["library", "app_service"],
    summary:
      "Plan how to use copyleft/AGPL or restrictive components in a product while meeting their license obligations; confirm the boundary design with counsel.",
    toolsUsed: ["get_repo", "find_similar"],
    generate: ({ repo, analysis, draft }) => {
      const a = analysis || analyzeSingleRepo(repo);
      return [
        `# Architecture Spec: Clean-Room Boundary & License Isolation for ${repo.full_name}`,
        `**Component Repository**: https://github.com/${repo.full_name} (${repo.license || "None"})`,
        `**License Posture**: ${a.licensePosture.level.toUpperCase()} - ${a.licensePosture.badge}`,
        `**Rule**: ${a.licensePosture.summary}`,
        licenseWarning(repo),
        draft?.notes ? `\n## Integration Context\n${draft.notes}\n` : "",
        "## MCP Client Instructions",
        `1. Run \`get_repo(full_name="${repo.full_name}")\` to review license kind and dependency structure.`,
        `2. Run \`find_similar(full_name="${repo.full_name}", license_kinds=["permissive"])\` to discover permissive drop-in alternatives if boundary isolation is too costly.`,
        "",
        "## Output Deliverables",
        "- **Architectural Isolation Boundary**: Network protocol (gRPC / REST / message queue / CLI sub-process) isolating this component from proprietary code.",
        "- **Distribution vs. Network SaaS Risk Analysis**: The triggers for copyleft obligations and how the proposed boundary relates to them. Keep all required copyright and license notices, and confirm every copyleft question with qualified counsel before relying on it; this is not legal advice.",
        "- **Permissive Alternative Comparison**: Tradeoffs of keeping this component behind a boundary vs. switching to a permissive alternative.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },

  // Category: Market Analysis
  {
    id: "competitive-moat",
    title: "Competitive Matrix & Positioning Wedge",
    category: "Market Analysis",
    badge: "Moat",
    fits: ["library", "app_service"],
    summary:
      "Benchmark against closest open-source competitors and commercial incumbents to find an underserved positioning gap.",
    toolsUsed: ["find_similar", "compare_repos"],
    generate: ({ repo, analysis, draft }) => {
      const a = analysis || analyzeSingleRepo(repo);
      return [
        `# Market Analysis: Competitive Moat & Positioning Wedge for ${repo.full_name}`,
        `**Target Project**: https://github.com/${repo.full_name} (${repo.stars?.toLocaleString() ?? 0}★, ${repo.language || "code"})`,
        `**Market Context**: ${draft?.title || "Competitive Positioning"}`,
        `**Target Buyer**: ${draft?.targetUser || "Teams choosing between open-source and proprietary platforms"}`,
        "",
        "## Known Signals",
        `- **Velocity**: ${a.velocitySignal}`,
        `- **Commercial Hints**: ${a.businessPrecedents.join(", ") || "None"}`,
        draft?.notes ? `\n## Strategy Notes\n${draft.notes}\n` : "",
        "## MCP Client Instructions",
        `1. Run \`find_similar(full_name="${repo.full_name}", limit=6)\` to find the 5 closest alternative open-source projects.`,
        `2. Run \`compare_repos(full_names=["${repo.full_name}", ...top_alternatives])\` to compare star velocity, fork ratios, and open issues side-by-side.`,
        "",
        "## Output Deliverables",
        "- **Feature Comparison Matrix**: Strengths, weaknesses, and architectural differences across all compared projects.",
        "- **Positioning Wedge**: The specific niche (e.g. 10x faster setup, edge deployment, compliance-first, local-first) where you can win.",
        "- **Defensibility & Moat**: What prevents upstream or other competitors from quickly copying this angle.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },

  // Category: Services & Research
  {
    id: "agency-retainer",
    title: "Productized Agency & Managed Support SLA",
    category: "Services & Research",
    badge: "Services",
    fits: ["app_service"],
    summary:
      "Package high-ticket implementation, migration, and 24/7 SLA support retainers for enterprises deploying this project.",
    toolsUsed: ["get_repo"],
    generate: ({ repo, analysis, draft }) => {
      const a = analysis || analyzeSingleRepo(repo);
      return [
        `# Business Offer: Productized Agency & Support SLA for ${repo.full_name}`,
        `**Ecosystem Platform**: https://github.com/${repo.full_name} (${repo.stars?.toLocaleString() ?? 0}★, ${repo.forks?.toLocaleString() ?? 0} forks)`,
        `**Fork Ratio**: ${a.forkRatioPct != null ? `${a.forkRatioPct}%` : "N/A"} (${a.deploymentSignal})`,
        `**Offer Goal**: High-margin productized services and enterprise SLA retainers`,
        draft?.notes ? `\n## Notes\n${draft.notes}\n` : "",
        "## MCP Client Instructions",
        `1. Run \`get_repo(full_name="${repo.full_name}")\` to inspect commercial signals, funding, and enterprise adoption.`,
        "",
        "## Output Deliverables",
        "- **Tier 1: Turnkey Deployment Package (\$3,000 - \$7,500 one-off)**: Hardened deployment, SSO configuration, custom branding, and automated backups.",
        "- **Tier 2: Monthly Support SLA Retainer (\$1,000 - \$4,000/month)**: Guaranteed 4-hour response time, security patching, and capacity planning.",
        "- **Tier 3: Bespoke Custom Integrations (\$150 - \$250/hour)**: Custom plugin, CRM/ERP connectors, and data pipeline authoring.",
        "- **Client Acquisition Script**: Cold outreach template to companies hiring or actively building on this tech stack.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },

  // =============================================================
  // End-User App Prompts (desktop / mobile apps)
  // =============================================================
  {
    id: "end-user-setup-tips",
    title: "Setup & Power-User Workflow Guide",
    category: "Learning & 80/20 Mastery",
    badge: "Power Tips",
    fits: ["end_user_app"],
    summary:
      "Install cleanly, configure the highest-leverage shortcuts/settings, and learn pro workflows without digging through issues.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Setup & Power-User Guide: ${repo.full_name}`,
        "Act as an experienced power user helping someone get the most out of this app on day one.",
        "",
        "## App Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="install download features keyboard shortcuts settings")\` for platform specifics.`,
        "",
        "## Output Deliverables",
        "1. **Cleanest Install & Backup Path**: Recommended installer/package manager per OS and where app data/config lives.",
        "2. **First-10-Minutes Configuration**: Settings worth changing immediately from defaults.",
        "3. **5 Power-User Workflows**: Keyboard shortcuts, hidden features, or automation hooks most newcomers miss.",
        "4. **Known Quirks & Fixes**: Platform-specific caveats or battery/sync/migration gotchas.",
      ].join("\n"),
  },

  {
    id: "end-user-privacy-permissions",
    title: "Privacy, Telemetry & Permissions Audit",
    category: "Architecture & Forking",
    badge: "Privacy Check",
    fits: ["end_user_app"],
    summary:
      "Inspect what network calls, local storage, telemetry, OS permissions, and third-party services this app uses.",
    toolsUsed: ["get_repo", "get_readme_section", "get_runtime_dependencies"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Privacy & Permissions Audit: ${repo.full_name}`,
        "Act as a Security & Privacy Reviewer assessing a desktop or mobile application.",
        "",
        "## App Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_runtime_dependencies(full_name="${repo.full_name}")\` and \`get_readme_section(full_name="${repo.full_name}", query="privacy telemetry permissions network account")\` to inspect external connections.`,
        "",
        "## Output Deliverables",
        "1. **Local vs. Cloud Footprint**: Does it work 100% offline, or what hits external servers?",
        "2. **OS Permissions & Keychain/FS Access**: Filesystem paths, background daemons, accessibility/camera/network permissions needed and why.",
        "3. **Telemetry & Crash Reporting**: Whether opt-in/opt-out analytics exist and how to disable them.",
        "4. **Supply-Chain & Verification**: Reproducible builds, checksums, signed releases, and trust verdict.",
      ].join("\n"),
  },

  {
    id: "end-user-plugin-fork",
    title: "Build a Companion Plugin or Niche Fork",
    category: "Ideation & Brainstorming",
    badge: "Plugin / Fork",
    fits: ["end_user_app"],
    summary:
      "Map how to build an extension, sync backend, or tailored niche build on top of this app's license and architecture.",
    toolsUsed: ["get_repo", "get_readme_section", "license_audit"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Companion Plugin / Niche Fork Plan: ${repo.full_name}`,
        "Act as a Product Engineer building around an established open-source application.",
        "",
        "## App Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`license_audit(full_name="${repo.full_name}")\` and \`get_readme_section(full_name="${repo.full_name}", query="plugin theme build compile contributing")\` to check redistribution terms and build tooling.`,
        "",
        "## Output Deliverables",
        "1. **Plugin vs. Fork Decision**: Whether an official plugin/IPC API exists vs. needing a soft fork.",
        "2. **3 High-Value Companion Ideas**: Paid cloud sync, team sharing, workflow automation, or vertical flavor.",
        "3. **License & Store Rules**: App Store / Play Store / GPL / trademark constraints to respect before shipping.",
      ].join("\n"),
  },

  // =============================================================
  // AI Agents & Dev Tools Prompts (MCP servers, coding agents, CLIs, plugins)
  // =============================================================
  {
    id: "ai-dev-setup-ide",
    title: "Connect & Configure with Claude Code / Cursor",
    category: "Learning & 80/20 Mastery",
    badge: "IDE / MCP Setup",
    fits: ["ai_dev_tool"],
    summary:
      "Get exact install steps, MCP/editor config snippets, and high-leverage prompts/commands to integrate this tool into your daily workflow.",
    toolsUsed: ["get_repo", "get_readme_section", "get_runtime_dependencies"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Setup & Workflow Guide (Claude Code / Cursor / CLI): ${repo.full_name}`,
        "Act as a Developer Experience Engineer.",
        "",
        "## Tool Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="install mcp claude cursor config usage")\` and \`get_runtime_dependencies(full_name="${repo.full_name}")\`.`,
        "",
        "## Output Deliverables",
        "1. **Fastest Install & Config**: Exact CLI command and sample JSON/TOML config (e.g. `mcpServers` or plugin config).",
        "2. **Required Credentials / Env Vars**: API keys, local runtimes, and least-privilege token scopes.",
        "3. **5 Practical Workflows**: Real commands or prompts showing where this tool saves 10+ minutes.",
        "4. **Troubleshooting Checklist**: Common PATH, stdio, permissions, or model-context issues.",
      ].join("\n"),
  },

  {
    id: "ai-dev-security-access",
    title: "What Can It Access? Security & Blast-Radius Audit",
    category: "Architecture & Forking",
    badge: "Access Audit",
    fits: ["ai_dev_tool"],
    summary:
      "Review shell execution, file access, API scopes, prompt-injection surface, and safe sandboxing rules before granting permissions.",
    toolsUsed: ["get_repo", "get_readme_section", "get_runtime_dependencies"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Security & Blast-Radius Audit: ${repo.full_name}`,
        "Act as an Application Security Engineer reviewing an AI agent, MCP server, or CLI tool before running it locally.",
        "",
        "## Tool Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_runtime_dependencies(full_name="${repo.full_name}")\` and \`get_readme_section(full_name="${repo.full_name}", query="security permissions tools shell network env")\`.`,
        "",
        "## Output Deliverables",
        "1. **Capability & Access Surface**: Filesystem read/write, shell/subprocess execution, network calls, and credentials touched.",
        "2. **Prompt-Injection & Untrusted Input Risks**: Where external repos, web pages, or outputs could steer tool calls.",
        "3. **Least-Privilege Guardrails**: Container/read-only flags, read-only DB/API tokens, approval gates, and directory scoping.",
        "4. **Files to Inspect First**: Specific entry points and tool handlers to read before trusting with sensitive data.",
      ].join("\n"),
  },

  {
    id: "ai-dev-build-similar",
    title: "Design & Build My Own Tool Like This",
    category: "Architecture & Forking",
    badge: "Build My Own",
    fits: ["ai_dev_tool"],
    summary:
      "Distill the core architecture, protocol contracts, and an MVP blueprint to build a stripped-down custom version for your exact workflow.",
    toolsUsed: ["classify_artifact", "get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType, draft }) =>
      [
        `# Build-Your-Own Blueprint Inspired by ${repo.full_name}`,
        "Act as a Principal Developer-Tools Architect.",
        "",
        "## Reference Tool Context",
        ...repoContextLines(repo, analysis, overrideType),
        draft?.notes ? `- **My Custom Focus**: ${draft.notes}` : "",
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="architecture design tools protocol")\` and \`classify_artifact(full_name="${repo.full_name}")\`.`,
        "",
        "## Output Deliverables",
        "1. **Core Loop & Protocol**: How the tool receives context, invokes capabilities/hooks, and formats structured results.",
        "2. **Weekend MVP Scope**: The minimal 20% slice worth building yourself vs. complex edges to omit.",
        "3. **Improvements Over Upstream**: What you can make faster, safer, or tailored specifically to your codebase.",
      ].filter(Boolean).join("\n"),
  },

  // =============================================================
  // Research Code Prompts
  // =============================================================
  {
    id: "research-explain-paper",
    title: "Explain the Paper & Method Simply",
    category: "Services & Research",
    badge: "Paper Explained",
    fits: ["research"],
    summary:
      "Break down the paper's core insight, why prior methods struggled, how the architecture works intuitively, and where it fails.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) => {
      const papers = repo.papers || [];
      const paperText =
        papers.length > 0
          ? papers.map((p) => `- [${p.title || p.arxiv_id}](${p.url}) (arXiv:${p.arxiv_id})`).join("\n")
          : "See README for paper link / citation.";
      return [
        `# Plain-English Research Breakdown: ${repo.full_name}`,
        "Act as a Research Scientist skilled at translating papers into clear engineering intuition.",
        "",
        "## Repository & Paper Context",
        ...repoContextLines(repo, analysis, overrideType),
        `- **Referenced Papers**:\n${paperText}`,
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="abstract method overview architecture results")\` to align with the official repo notes.`,
        "",
        "## Output Deliverables",
        "1. **Core Problem & Prior Bottleneck**: What older methods got wrong or couldn't scale.",
        "2. **Key Insight (Intuition First)**: Explain the main trick with an analogy before introducing notation.",
        "3. **Pipeline Walk-Through**: Step-by-step data & model flow (include a simple diagram).",
        "4. **Where It Breaks**: Assumptions, dataset biases, compute cost, and failure modes.",
      ].join("\n");
    },
  },

  {
    id: "research-reproduce",
    title: "Reproduce Results (Hardware, Data & Exact Steps)",
    category: "Services & Research",
    badge: "Reproduce",
    fits: ["research"],
    summary:
      "Map GPU/VRAM requirements, environment pinning, checkpoint & dataset downloads, and a minimal smoke-test command before training.",
    toolsUsed: ["get_repo", "get_readme_section", "platform_compat", "get_runtime_dependencies"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Reproducibility Checklist: ${repo.full_name}`,
        "Act as an ML Research Engineer focused on clean, frustration-free reproduction.",
        "",
        "## Repository Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="install requirements download weights dataset training eval")\` and \`platform_compat(full_name="${repo.full_name}")\`.`,
        "",
        "## Output Deliverables",
        "1. **Hardware & Compute Budget**: Estimated VRAM, disk space for datasets/checkpoints, and CPU/MPS vs. CUDA feasibility.",
        "2. **Environment Setup & Pitfalls**: CUDA/PyTorch version traps, submodules, and pinned dependencies.",
        "3. **5-Minute Smoke Test**: Smallest single-sample inference command to verify everything runs before long jobs.",
        "4. **Full Training / Eval Steps**: Ordered commands plus expected sanity-check metrics.",
      ].join("\n"),
  },

  {
    id: "paper-to-product",
    title: "Research Paper to Commercial API/SDK",
    category: "Services & Research",
    badge: "Research",
    fits: ["research"],
    summary:
      "Transform an academic paper or algorithm into a production-grade, developer-friendly API or SDK product.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType, draft }) => {
      const a = analysis || analyzeSingleRepo(repo, overrideType);
      const papers = repo.papers || [];
      const paperText =
        papers.length > 0
          ? papers.map((p) => `- [${p.title || p.arxiv_id}](${p.url}) (arXiv:${p.arxiv_id})`).join("\n")
          : "No linked arXiv papers detected in README.";

      return [
        `# Product Strategy: Research Paper to Commercial API/SDK for ${repo.full_name}`,
        `**Repository**: https://github.com/${repo.full_name} (${repo.stars?.toLocaleString() ?? 0}★, ${a.licensePosture.badge})`,
        `**Referenced Academic Papers**:\n${paperText}`,
        draft?.notes ? `\n## Concept Notes\n${draft.notes}\n` : "",
        "## MCP Client Instructions",
        `1. Run \`get_readme_section(full_name="${repo.full_name}", query="benchmark paper citation algorithm math evaluation")\` to analyze the research foundation.`,
        `2. Run \`get_repo(full_name="${repo.full_name}")\` to inspect performance, GPU/hardware requirements, and library dependencies.`,
        "",
        "## Output Deliverables",
        "- **Commercialization Feasibility**: Is this algorithm or architecture ready for production inference/runtime or does it need heavy refactoring?",
        "- **Developer DX Friction**: What makes the academic repo hard for ordinary developers to run (CUDA dependencies, complex config, memory bloat)?",
        "- **Packaged API Product**: Design an ultra-clean REST/Python SDK (e.g. `client.predict(...)`) that abstracts the paper's complexity.",
        "- **Monetization Model**: Usage-based API pricing (per token / per request / per hour of compute).",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },

  // =============================================================
  // Dataset Prompts
  // =============================================================
  {
    id: "dataset-profile-explore",
    title: "Schema, Quality & Coverage Exploration Plan",
    category: "Services & Research",
    badge: "Profile Data",
    fits: ["dataset"],
    summary:
      "Understand file formats, field schema, sampling quirks, missingness, and quick DuckDB/Python commands to profile the dataset.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Dataset Exploration & Profiling Guide: ${repo.full_name}`,
        "Act as a Staff Data Engineer evaluating a new external dataset.",
        "",
        "## Dataset Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="schema format fields download columns size")\` for structure details.`,
        "",
        "## Output Deliverables",
        "1. **Format & Schema Summary**: Expected files (CSV/JSONL/Parquet/images), primary keys, and granularity.",
        "2. **Quick Profiling Script**: Concise DuckDB or Python (`polars`/`pandas`) snippet to inspect row counts, nulls, duplicates, and distributions.",
        "3. **Coverage & Bias Checks**: Potential sampling skew, temporal gaps, or label noise to verify before trusting results.",
      ].join("\n"),
  },

  {
    id: "dataset-usage-rights",
    title: "Licensing, Attribution & Commercial Rights Check",
    category: "Architecture & Forking",
    badge: "Usage Rights",
    fits: ["dataset"],
    summary:
      "Separate repository code license from underlying data/CC0/NC/attribution terms before redistributing, training models, or selling apps.",
    toolsUsed: ["get_repo", "get_readme_section", "license_audit"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Dataset Usage Rights & Compliance Checklist: ${repo.full_name}`,
        "Act as a Technical IP & Data Governance Specialist (note: informational guidance, not formal legal counsel).",
        "",
        "## Dataset Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`license_audit(full_name="${repo.full_name}")\` and \`get_readme_section(full_name="${repo.full_name}", query="license citation terms attribution commercial cc0")\`.`,
        "",
        "## Output Deliverables",
        "1. **Code vs. Data License Split**: Whether the repo license governs the data or separate CC-BY / CC-NC / CC0 / custom terms apply.",
        "2. **Permitted Uses Matrix**: Academic research, internal analytics, public redistribution, ML model training, commercial SaaS API.",
        "3. **Required Attribution & Citations**: Exact credit/notice obligations and upstream restrictions (PII, images, trademarks).",
      ].join("\n"),
  },

  {
    id: "dataset-project-ideas",
    title: "High-Signal Analysis & ML Project Ideas",
    category: "Ideation & Brainstorming",
    badge: "Project Ideas",
    fits: ["dataset"],
    summary:
      "Brainstorm compelling visualizations, benchmarks, fine-tuning tasks, and searchable product ideas powered by this dataset.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# High-Signal Project & Analysis Ideas: ${repo.full_name}`,
        "Act as a Data Product Designer and Applied ML Lead.",
        "",
        "## Dataset Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="examples overview fields usage")\`.`,
        "",
        "## Output Deliverables",
        "1. **3 Exploratory Research / Story Questions**: Compelling findings or interactive charts this data can answer.",
        "2. **2 ML / Evaluation Uses**: Classification, retrieval, or domain benchmark tasks well-suited to this corpus.",
        "3. **1 Productized Data Experience**: How a clean search interface, enriched joins, or hosted API makes this dataset far more useful.",
      ].join("\n"),
  },

  // =============================================================
  // Game Prompts (games, engines, emulators, mods)
  // =============================================================
  {
    id: "game-engine-architecture",
    title: "How the Engine, Loop & Assets Work",
    category: "Architecture & Forking",
    badge: "Engine Tour",
    fits: ["game"],
    summary:
      "Trace the game loop, ECS/scene architecture, rendering pipeline, physics/networking, and asset loading without getting lost.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Game & Engine Architecture Tour: ${repo.full_name}`,
        "Act as a Lead Game Engine Programmer.",
        "",
        "## Game Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="architecture build engine controls features")\`.`,
        "",
        "## Output Deliverables",
        "1. **Core Game Loop & State Management**: How frames tick, input is sampled, and state updates (ECS vs. OOP scene graph).",
        "2. **Subsystems Map**: Rendering, audio, physics/collision, AI/pathfinding, and multiplayer/netcode (include a Mermaid diagram).",
        "3. **Assets & Content Pipeline**: How maps, sprites/meshes, shaders, and configs are authored and loaded.",
        "4. **Top 5 Directories/Files to Read First**: Ranked tour to orient a developer in 30 minutes.",
      ].join("\n"),
  },

  {
    id: "game-modding-contributing",
    title: "Modding, Custom Maps & Contributing Guide",
    category: "Learning & 80/20 Mastery",
    badge: "Modding Guide",
    fits: ["game"],
    summary:
      "Build from source smoothly, locate data-driven configs or scripting APIs, and make your first mod, level, or PR.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Modding & Contributing Guide: ${repo.full_name}`,
        "Act as a Core Maintainer welcoming a new modder or contributor.",
        "",
        "## Game Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="build compile modding contributing assets")\`.`,
        "",
        "## Output Deliverables",
        "1. **Fast Local Build**: Toolchain prerequisites, debug vs. release flags, and common build pitfalls.",
        "2. **Modding Seams**: Data files, scripting language (Lua/WASM/JSON/RON), or plugin hooks that work without editing core engine code.",
        "3. **3 Starter Mod / PR Ideas**: Concrete small changes (balance tweak, custom item/entity, UI QOL) to ship in an afternoon.",
        "4. **Asset Licensing Note**: Code vs. artwork/audio license boundaries when publishing mods or forks.",
      ].join("\n"),
  },

  {
    id: "game-learn-gamedev",
    title: "Learn Game Dev Techniques From This Codebase",
    category: "Learning & 80/20 Mastery",
    badge: "Learn Game Dev",
    fits: ["game"],
    summary:
      "Study the smartest algorithms, performance tricks, and architectural patterns used in this game to level up your own projects.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Game Dev Study Guide: ${repo.full_name}`,
        "Act as a Game Programming Mentor extracting transferable lessons from a real codebase.",
        "",
        "## Game Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="architecture features performance graphics multiplayer")\`.`,
        "",
        "## Output Deliverables",
        "1. **3 Signature Engineering Tricks**: Notable algorithms or data structures (e.g. spatial hashing, procedural gen, rollback netcode, fixed timestep).",
        "2. **Performance & Frame-Budget Lessons**: Memory layout, batching, or asset streaming choices.",
        "3. **2 Mini-Experiments**: Small standalone prototypes I can code to practice those exact techniques.",
      ].join("\n"),
  },

  // =============================================================
  // Browser Extension Prompts
  // =============================================================
  {
    id: "ext-permissions-audit",
    title: "Permissions, Content Scripts & Security Review",
    category: "Architecture & Forking",
    badge: "Permissions Audit",
    fits: ["browser_extension"],
    summary:
      "Audit manifest permissions, host match patterns, background workers, storage, and external requests before installing or forking.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType }) =>
      [
        `# Browser Extension Security & Permissions Audit: ${repo.full_name}`,
        "Act as a Browser Security Specialist auditing a Chrome/Firefox extension or userscript.",
        "",
        "## Extension Context",
        ...repoContextLines(repo, analysis, overrideType),
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="permissions privacy manifest features install")\`.`,
        "",
        "## Output Deliverables",
        "1. **Host Access & Permissions Scope**: Which websites (`<all_urls>` vs. specific origins) and browser APIs are needed and why.",
        "2. **Execution Architecture**: Content scripts, background/service worker (MV3 vs. MV2), and page DOM injection boundaries.",
        "3. **Data & Network Posture**: Local storage vs. sync storage vs. external network calls.",
        "4. **Verification Steps**: Exact checks to perform in `manifest.json` / build output before loading unpacked.",
      ].join("\n"),
  },

  {
    id: "ext-customize-fork",
    title: "Customize, Self-Load & Build a Personal Fork",
    category: "Architecture & Forking",
    badge: "Customize",
    fits: ["browser_extension"],
    summary:
      "Build from source, load unpacked in Chrome/Firefox, tweak key behaviors safely, and keep upstream updates easy to merge.",
    toolsUsed: ["get_repo", "get_readme_section", "license_audit"],
    generate: ({ repo, analysis, overrideType, draft }) =>
      [
        `# Personal Fork & Customization Guide: ${repo.full_name}`,
        "Act as a Web Extension Engineer.",
        "",
        "## Extension Context",
        ...repoContextLines(repo, analysis, overrideType),
        draft?.notes ? `- **What I Want to Customize**: ${draft.notes}` : "",
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="build dev install chrome firefox")\` and \`license_audit(full_name="${repo.full_name}")\`.`,
        "",
        "## Output Deliverables",
        "1. **Build & Load Unpacked**: Step-by-step dev build + loading in Chrome/Arc/Brave/Firefox.",
        "2. **Where Core Logic Lives**: Mapping popup/options UI, content scripts, and storage schema.",
        "3. **Clean Customization Strategy**: Minimizing merge conflicts and respecting upstream license/branding rules.",
      ].filter(Boolean).join("\n"),
  },

  {
    id: "ext-build-publish",
    title: "Build & Publish My Own Chrome/Firefox Extension",
    category: "Ideation & Brainstorming",
    badge: "Build Extension",
    fits: ["browser_extension"],
    summary:
      "Use this codebase as a blueprint to design, Manifest-V3-proof, package, and ship your own browser extension.",
    toolsUsed: ["get_repo", "get_readme_section"],
    generate: ({ repo, analysis, overrideType, draft }) =>
      [
        `# Browser Extension Build & Launch Blueprint: Inspired by ${repo.full_name}`,
        "Act as a Product-Minded Browser Extension Developer.",
        "",
        "## Reference Extension Context",
        ...repoContextLines(repo, analysis, overrideType),
        draft?.notes ? `- **My Idea / Niche**: ${draft.notes}` : "",
        "",
        "## Optional MCP Investigation",
        `Call \`get_readme_section(full_name="${repo.full_name}", query="features architecture manifest build")\`.`,
        "",
        "## Output Deliverables",
        "1. **Minimal MV3 Architecture**: Clean separation of popup/sidepanel, content script, and background service worker.",
        "2. **Cross-Browser Portability**: Chrome Web Store + Firefox Add-ons compatibility differences to handle early.",
        "3. **Store Review & Monetization Checklist**: Avoiding Web Store rejections (minimal permissions, privacy disclosure) plus clean freemium/Pro upgrade patterns.",
      ].filter(Boolean).join("\n"),
  },
];

export interface PromptGroupsForType {
  recommended: PromptTemplate<SingleRepoPromptContext>[];
  general: PromptTemplate<SingleRepoPromptContext>[];
  otherByType: { typeId: RepoTypeId; label: string; prompts: PromptTemplate<SingleRepoPromptContext>[] }[];
}

/** Group SINGLE_REPO_PROMPTS for an effective repo type: type-specific + General first, others grouped under "More prompts". */
export function promptsForRepoType(typeId: RepoTypeId): PromptGroupsForType {
  const recommended =
    typeId === "general"
      ? []
      : SINGLE_REPO_PROMPTS.filter((p) => p.fits !== "all" && p.fits.includes(typeId));
  const general = SINGLE_REPO_PROMPTS.filter((p) => p.fits === "all");
  const shownIds = new Set([...recommended, ...general].map((p) => p.id));

  const buckets = new Map<RepoTypeId, PromptTemplate<SingleRepoPromptContext>[]>();
  for (const p of SINGLE_REPO_PROMPTS) {
    if (shownIds.has(p.id) || p.fits === "all") continue;
    const primaryType = p.fits[0];
    if (!primaryType) continue;
    const list = buckets.get(primaryType) ?? [];
    list.push(p);
    buckets.set(primaryType, list);
  }

  const otherByType = REPO_TYPE_OPTIONS
    .filter((o) => o.id !== "general" && buckets.has(o.id))
    .map((o) => ({
      typeId: o.id,
      label: o.label,
      prompts: buckets.get(o.id)!,
    }));

  return { recommended, general, otherByType };
}
