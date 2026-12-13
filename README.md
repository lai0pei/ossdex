## A look at the website

<p align="center"><img src="docs/screenshots/discover.png" alt="The Discover page: themed picks, a spotlight project and rows of rising projects" width="900"></p>

<table>
<tr>
<td width="50%"><a href="docs/screenshots/topics.png"></a></td>
</table>

## Connect your assistant (2 minutes)

Every app uses the same link. You don't need to sign in or install anything:

```
https://ossdex.julianlai.space/mcp
```

<details open>
<summary><b>Claude</b> (claude.ai, Claude Desktop, Claude mobile)</summary>

1. Go to **claude.ai/customize/connectors**. In Claude Desktop, use **Customize → Connectors**.
2. Click **+ Add** → **Add custom connector**. Name it `ossdex`, paste the link and choose **No sign in**.
3. In a chat, open **+** → **Connectors**, switch ossdex on, and start your question with "Use ossdex to…".

Once it is added, it works in the Claude mobile app too.
- **Team or Enterprise plan:** only an owner can add connectors. The owner adds ossdex in Organization settings → Connectors, then you click **Connect**.
- **Free plan:** it allows one custom connector.
</details>

<details>
<summary><b>ChatGPT</b></summary>

1. Go to **chatgpt.com/plugins** → **+** → **Add custom MCP server**.
2. Name it `ossdex`, paste the link, choose **No authentication**, then **Create as a plugin**.
3. In a chat, type `@` and pick ossdex.

If you don't see **Add custom MCP server**, turn on Settings → Apps → Advanced settings → **Developer mode**,
then click **Create app** and paste the same link. On a Business workspace, only an admin can add it.
</details>

<details>
<summary><b>Gemini</b></summary>

1. On **gemini.google.com**, open Settings → **Connected Apps** → Custom apps → **Add a custom app**.
2. Paste the link, then click **Next**.
3. In a chat, type `@` and pick ossdex.

Custom apps need a personal Google account (not work or school), age 18+ in the US, Gemini in English, and
Keep Activity turned on. You can only add them in the web app.
</details>

<details>
<summary><b>No connection at all</b></summary>

On [the website](https://ossdex.julianlai.space), open a project, pick a prompt template, click **Copy**, and
paste the prompt into any assistant.
</details>

Do you use a coding tool like Claude Code, Codex, Gemini CLI or Antigravity? Their setup is in the
[technical guide](deploy/TECHNICAL.md#connect-a-local-server).

## Things to ask

Start with "Use ossdex to…" and ask in plain words. The assistant picks the tools for you.

| you want to… | try asking | tools it uses |
|---|---|---|
| **Find a project to build on** | "Find a permissive, maintained project I can build an invoicing SaaS on." | `search_repos`, `list_repos`, `saas_base` |
| **Find alternatives** | "Find open-source alternatives to Notion and compare the top three." | `find_similar`, `compare_repos` |
| **See what is rising** | "What is rising this week in Rust? Is it a one-day spike or steady growth?" | `get_rising`, `classify_growth` |
| **See what is trending** | "What is trending this week, including brand-new projects?" | `get_trending` |
| **Spot a niche** | "Which topics are gaining stars fastest, and how crowded are they?" | `find_niches`, `count_repos`, `facets`, `opportunity_report` |
| **Understand one project** | "What exactly is `owner/repo`: an app, a library, a template? Show me its install section." | `get_repo`, `classify_artifact`, `get_readme_section` |
| **Check the license** | "Can I host `owner/repo` as a paid service?" | `license_audit` |
| **Check where it can run** | "Can `owner/repo` run on serverless, or does it need a GPU or a background worker? What does it depend on?" | `platform_compat`, `get_runtime_dependencies` |
| **Check it is alive and used** | "Is `owner/repo` still maintained? Are people really using it, or just forking it?" | `get_maintainer_health`, `get_package_adoption`, `analyze_forks` |
| **See the business around it** | "Who sells a hosted version of `owner/repo`? Any funding or relicensing news?" | `get_commercial_landscape`, `get_company_events` |
| **Name your product** | "Is the name 'Driftbase' already used by another project?" | `check_name_collision` |
| **Test an idea** | "Check my idea against common failure modes: a self-hosted invoicing app for dentists." | `evaluate_brief` |


## What it is (and isn't) for

| | best for |
|---|---|
| **ossdex** | Choosing which open-source project to use, fork or build on: license, growth, maintainers, business signals. |
| GitHub's own MCP server | Working *inside* a repo: code, issues, pull requests. Use it after ossdex has helped you pick one. |
| OSSInsight, Best of JS, star-history | Charts for people to look at, with no license checks or advice. |

**Good to know:**
- The data is updated once a day.
- It covers public projects with 300+ stars. It leaves out forks, mirrors, archived projects and lists like "awesome-…". Projects without a license are marked "no license".
- Stars are not quality. Young projects and quiet but solid libraries can be missed, and stars can be faked.
- Star growth is counted from the day collection started. There is no older history.
- It shows a short excerpt of each README and links to GitHub for the rest.

## Privacy, terms and license

The website has a **Privacy & Terms** page (open the Guide, then **Privacy & Terms**). In short: the
data is informational and comes with no warranty, nothing you ask over MCP is logged or stored, and the
only things kept on your device are your theme, saved projects and recent views, which you can clear
there. Licenses and trademark checks are heuristics, not legal advice. The ossdex code is
[MIT licensed](LICENSE). Project names, READMEs and descriptions belong to their authors. ossdex is not
affiliated with or endorsed by GitHub, arXiv, Anthropic, OpenAI or Google. Thank you to arXiv for use
of its open access interoperability. Owners who want a project removed can write to the contact
address shown on that page.

---

Want to run your own copy, see every command and setting, or contribute? Read the
**[technical guide](deploy/TECHNICAL.md)**.
