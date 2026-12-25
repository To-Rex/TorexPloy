import type { GuideContent } from './types.ts';

export const guide: GuideContent = {
  intro:
    "TorexPloy is a deployment platform on your own server: apps from Git or Docker images, databases, a file store, domains and HTTPS, backups — all in one panel. This guide takes you from start to finish: what to do, where, and in which order.",
  quickStart: [
    { title: "Install on a server", text: "One command installs Docker, the proxy and the panel; the first visit creates the administrator account.", to: "/guide/install" },
    { title: "Connect Git", text: "In Settings → Git a GitHub App is created in one click: repositories, deploy on push, PR previews.", to: "/settings/git" },
    { title: "Create a project and an app", text: "Inside the project, “Create → Application”: pick the repository, TorexBuilder works out the rest.", to: "/projects" },
    { title: "Give it a domain", text: "The automatic address works right away; point your domain’s A record at the server and HTTPS comes by itself.", to: "/guide/domains" },
  ],
  chapters: [
    {
      id: "start",
      title: "Getting started",
      sections: [
        {
          id: "install",
          icon: "download",
          title: "Installation",
          summary: "You need a 64-bit Linux server (Ubuntu 22.04+ / Debian 12+), at least 2 GB of RAM, open ports 80 and 443, and root access.",
          blocks: [
            { type: "code", label: "On the server, as root (one command)", text: "curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh \\\n  | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git TORXPLOY_PORT=2003 sh" },
            {
              type: "table",
              head: ["Variable", "Meaning"],
              rows: [
                ["`TORXPLOY_SOURCE`", "The repository to build from (`https://github.com/To-Rex/TorexPloy.git`). The panel then follows it for updates."],
                ["`TORXPLOY_PORT`", "The panel port until a domain is set up. Default `3000`; `2003` in the example; `0` opens no port at all."],
                ["`TORXPLOY_REF`", "The branch or tag to build (default `main`)."],
                ["`TORXPLOY_IMAGE`", "A prebuilt image instead of building on the server (`ghcr.io/to-rex/torexploy:main`) — faster, lighter."],
              ],
            },
            {
              type: "steps",
              items: [
                { title: "The script does everything", text: "Installs Docker (if missing), clones the repository and builds the panel image, starts the `ploy-control` container and the Caddy proxy. Usually 3–6 minutes." },
                { title: "Open the panel", text: "`http://<server-ip>:2003` — the port you gave in `TORXPLOY_PORT` (`3000` without it). The first visit creates the administrator." },
                { title: "Panel domain", text: "In [Settings → Web server](/settings/platform) enter a domain such as `deploy.example.uz` (its A record must point at the server). The panel then opens over HTTPS. Without a domain of your own, click **Use … sslip.io** there: the name `<IP>.sslip.io` points at the server by itself, with no DNS to set up. After saving, the DNS and certificate status shows under the field. Ports 80 and 443 of the server must be open; access by IP address keeps working." },
                { title: "Apps domain (optional)", text: "Add a wildcard domain (`*.apps.example.uz`) and every new app gets a neat address. Otherwise an `sslip.io` address based on the server IP is used." },
              ],
            },
            { type: "tip", tone: "info", title: "Another way, and closing the port", text: "You can also clone the repository yourself: `git clone https://github.com/To-Rex/TorexPloy.git && cd TorexPloy && sudo sh deploy/install.sh`. Once the domain is set up, close the port by running the same install command with `TORXPLOY_PORT=0` and `sh -s update` at the end." },
          ],
        },
        {
          id: "concepts",
          icon: "compass",
          title: "Core concepts",
          summary: "Team → Project → Application / Database / File store. Everything fits into this chain.",
          blocks: [
            {
              type: "table",
              head: ["Concept", "What it is", "Where"],
              rows: [
                ["Team", "People and their roles; each team has its own projects. Switched at the top of the sidebar.", "[Settings → Team](/settings/team)"],
                ["Project", "Every part of one product: apps, databases, a file store and shared variables. Services of a project share a network and find each other by name.", "[Projects](/projects)"],
                ["Application", "A service from a Git repository or a Docker image: web (listens on a port) or a background worker.", "Project → Create → Application"],
                ["Database", "PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, ClickHouse, MinIO — one click, with backups.", "Project → Create → Database"],
                ["File store", "S3-compatible storage (SeaweedFS): buckets, keys, public links, a place for backups.", "Project → Create → File store"],
                ["Deployment", "Building and starting one version of an app. Each is numbered (#1, #2…), keeps its log and can be rolled back to.", "Application → Deployments"],
                ["Server", "The machine with the panel (`main`) and extra servers over SSH. You pick the server for every app and database.", "[Servers](/servers)"],
              ],
            },
          ],
        },
        {
          id: "navigation",
          icon: "layout",
          title: "Finding your way around",
          summary: "The sidebar, the ⌘K command palette, live updates, the server clock and language/theme — in a minute.",
          blocks: [
            {
              type: "list",
              items: [
                "**Sidebar** — the Home group (Projects, Deployments, Monitoring, Scheduled tasks, Docker, Proxy) and Settings. The bottom button collapses it into an icon rail.",
                "**Search (⌘K / Ctrl+K)** — jump to any page, project, app or database, switch language and theme.",
                "The **Live** indicator — the panel stays connected to the server: statuses, logs and metrics change without reloading.",
                "**Server clock** — the clock at the top runs in the server’s time zone; click it to change the zone (administrator).",
                "**Profile menu** (bottom left) — language (10: Uzbek in Latin, Cyrillic and the new Latin alphabet, Karakalpak, Russian, English, Kyrgyz, Tajik, Kazakh, Turkmen), theme (light, dark, system), sign out.",
              ],
            },
          ],
        },
      ],
    },
    {
      id: "apps",
      title: "Applications",
      sections: [
        {
          id: "apps-create",
          icon: "rocket",
          title: "Creating an application",
          summary: "Four sources: a GitHub repository, any Git URL, a ready Docker image, or an uploaded folder/zip (Netlify Drop style).",
          to: "/projects",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Open the project → Create → Application", text: "Name, kind (web or background worker) and server." },
                { title: "Pick the source", text: "**GitHub** — repository and branch from a list through the connected GitHub App, deploy on push. **GitLab** and **Bitbucket** — the same, from an account connected with an access token in Settings → Git; the panel adds the webhook itself (when it cannot, it shows why, plus the URL and secret to add it by hand). **Git** — any URL (a deploy key is issued; add it to the repository). **Docker** — an image such as `nginx:1.27` or `ghcr.io/team/app:latest`; private registry logins live in Settings → Registries. **Upload files** — drop a folder of a built site or a .zip: the panel unpacks it, detects the stack, builds and deploys; later versions are dropped in the same place or sent through the API with `curl`." },
                { title: "Create", text: "The first deployment starts right away. The app page shows the process stage by stage." },
              ],
            },
            { type: "tip", tone: "info", text: "A web app listens on a port and gets a domain; a worker runs without a port — for queue consumers, bots, cron." },
          ],
        },
        {
          id: "build",
          icon: "hammer",
          title: "Build methods",
          summary: "TorexBuilder detects the project by itself; when needed, pick a Dockerfile, Nixpacks, Railpack, Heroku/Paketo buildpacks or a static site.",
          blocks: [
            {
              type: "table",
              head: ["Method", "When to pick it"],
              rows: [
                ["TorexBuilder (default)", "Detects Node, Python, Go, PHP, Ruby, Java, .NET, Rust, static sites and more; builds with caching and a non-root container. Fine-tuned through `torexploy.json`."],
                ["Dockerfile", "When the repository has its own Dockerfile; a path and a `--target` stage can be set."],
                ["Nixpacks / Railpack", "When you want Railway-style automatic builds."],
                ["Heroku / Paketo buildpacks", "For projects used to Heroku or Cloud Native Buildpacks."],
                ["Static", "HTML/CSS/JS or an SPA: a build command and an output folder, served by a lightweight web server."],
              ],
            },
            { type: "p", text: "In Application → General → the **Build** card you choose the method. The root folder, install/build commands and system packages sit in the same card under **More options**; most projects never need them. Builders that are not installed show up through the link at the bottom of the card. **Show plan** reveals what was detected, with warnings, before building." },
          ],
        },
        {
          id: "deploy",
          icon: "play",
          title: "The deployment process",
          summary: "Code → Build → Start → Health → Traffic → Finish. The previous version keeps serving until the new one is healthy.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Code", text: "The repository is cloned or the image pulled." },
                { title: "Build", text: "The image is built with the chosen method; the log streams live." },
                { title: "Start", text: "New containers come up on the project network with their variables and links." },
                { title: "Health", text: "Waits for the health check path (e.g. `/healthz`) to answer; the timeout is in the Advanced tab." },
                { title: "Traffic", text: "The proxy switches to the new container — users notice nothing." },
                { title: "Finish", text: "Old containers stop; the version is marked active." },
              ],
            },
            { type: "tip", tone: "info", title: "Strategies", text: "**Rolling** (default) — zero-downtime replacement. **Recreate** — the old one stops first, then the new one starts; for apps that cannot share one volume between two copies. The replica count is in the Advanced tab too." },
          ],
        },
        {
          id: "history",
          icon: "history",
          title: "History, rollback and clean-up",
          summary: "Every deployment keeps its number, status, duration and log; rolling back to an older version is one click.",
          blocks: [
            {
              type: "list",
              items: [
                "**#N** — the number within the app; it never changes after a clean-up. The card shows who started it, branch and commit, date, **how long it took** (queue wait and build time separately).",
                "**Roll back to this version** — in the `⋯` menu; the image is reused, no build, traffic switches without downtime.",
                "**Redeploy** — bring the active version up again with the same image.",
                "**Delete** — removes a finished, non-active deployment with its log and image.",
                "**Clean up** — removes old deployments in one click; the **active** and the **newest** are always kept.",
                "**Image retention** (Settings → Web server) — that many recent images stay on disk; older ones are removed automatically and cannot be rolled back to (“Image removed”).",
              ],
            },
          ],
        },
        {
          id: "env",
          icon: "variable",
          title: "Variables and links",
          summary: "App variables, project-wide shared variables and database links — without copying passwords.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Application → Variables", text: "Fill in the table or switch to the **.env view**: it works like a code editor (line numbers, colours, a broken line is flagged at once). Comments starting with `#` and variables switched off for now (`# DEBUG=1`) are not passed to the app, but they are kept with the variables. `Ctrl+/` (`⌘/` on a Mac) comments the selected lines in or out. Values stay hidden; only the line with the cursor shows." },
                { title: "Link a database", text: "On the same tab, **Add link**: a database and a prefix (`DB_`). The app receives `${DB_DATABASE_URL}`, `${DB_PGHOST}`, `${DB_PGPASSWORD}` and so on — if the password changes, the link follows." },
                { title: "Shared variables", text: "**Shared variables** on the project page go to every app; an app’s own value wins." },
              ],
            },
            { type: "tip", tone: "work", title: "Note", text: "Variables take effect **on the next deployment** — a “Deploy now” reminder appears at the top of the page." },
          ],
        },
        {
          id: "domains",
          icon: "globe",
          title: "Domains and HTTPS",
          summary: "Every web app gets an automatic address; your own domain needs one A record — the certificate is issued and renewed by itself.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "DNS", text: "At your domain provider, point the `A` record at the server IP (and `www` if you want it)." },
                { title: "Application → Domains → Add domain", text: "The domain, optionally a path (`/api`) and a port. HTTPS is on by default. In the list each domain is one line: the state of DNS and the certificate, the HTTPS switch, re-check and remove. The arrow opens the details; when something is wrong they open by themselves." },
                { title: "Wait", text: "Once DNS has propagated the panel shows it (DNS status) and Caddy obtains a Let’s Encrypt certificate — usually within a minute." },
              ],
            },
            { type: "list", items: ["**Redirect** — a 301 such as `www.example.uz` → `example.uz` is set on a domain.", "Domains can also be given to **databases and the file store** (handy for an S3 endpoint).", "The [Proxy](/proxy) page shows which container each domain goes to and the Caddy configuration."] },
          ],
        },
        {
          id: "logs",
          icon: "scroll",
          title: "Logs and terminal",
          summary: "Live logs with level colouring; search, copy, download, full screen. The terminal gets you inside the container.",
          blocks: [
            {
              type: "list",
              items: [
                "**Application → Logs** — container logs stream live; `error`/`warn`/`info` levels are distinguished, with a filter and “follow the tail”. Timestamps use the server’s time zone.",
                "Top-right buttons: **pause**, **show time**, **wrap lines**, **copy**, **download**, **full screen**.",
                "**Deployment log** — each deployment’s own log (build, start, health), via “Open log”.",
                "**Terminal** — Application → General → Terminal (or the `⋯` menu): `sh`/`bash` inside the container. Databases have one too.",
              ],
            },
          ],
        },
        {
          id: "monitoring",
          icon: "activity",
          title: "Monitoring",
          summary: "CPU, memory and network charts for every app and database; an overview per server.",
          to: "/monitoring",
          blocks: [
            { type: "list", items: ["**Application → Monitoring** — live gauges on top (processor, memory, network, containers), refreshed every 15 seconds; below them charts for the last hour/day/week, each with its average and peak.", "The [Monitoring](/monitoring) page — servers and all services in one place; heavy apps stand out.", "Memory and CPU limits are set in the Advanced tab; a container that exceeds them restarts, and that arrives as a [notification](/settings/notifications)."] },
          ],
        },
        {
          id: "cron",
          icon: "clock",
          title: "Cron jobs",
          summary: "Scheduled commands inside an app: reports, clean-ups, imports. Times follow the server’s zone.",
          to: "/schedules",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Application → Cron jobs → Add", text: "A name, a cron expression (`0 3 * * *` — every day at 03:00) and a command (`node scripts/report.js`)." },
                { title: "Runs", text: "The job runs in a separate container on the app’s current image with its variables; “Run now” starts it by hand." },
                { title: "Results", text: "Each run keeps its log and status; the [Scheduled tasks](/schedules) page lists every job in the team." },
              ],
            },
          ],
        },
        {
          id: "previews",
          icon: "git",
          title: "PR previews",
          summary: "Every pull request runs at its own address with a comment linking to it; it is removed when the PR closes.",
          blocks: [
            { type: "p", text: "Enabled on the app’s **PR previews** tab (for web apps from GitHub, GitLab and Bitbucket: merge requests on GitLab, pull requests on Bitbucket). Opening a PR creates and deploys a preview app, every push updates it, closing removes it. A preview can have its own variables (a test database, say)." },
            { type: "tip", tone: "info", text: "If the GitHub App is older, enable the **Pull requests: Read and write** permission and the **Pull request** event in its settings." },
          ],
        },
        {
          id: "compose",
          icon: "layers",
          title: "Docker Compose stacks",
          summary: "Run a ready `docker-compose.yml` of several services — from a repository or pasted by hand.",
          blocks: [
            { type: "p", text: "Project → Create → **Docker Compose**: the file comes from a repository (by path) or is pasted as text. The platform joins the services to the project network, passes `TZ`, lets you attach a domain to the web service; logs and status show per service." },
          ],
        },
      ],
    },
    {
      id: "data",
      title: "Data",
      sections: [
        {
          id: "services",
          icon: "database",
          title: "Databases",
          summary: "PostgreSQL, MySQL, MariaDB, MongoDB, Redis, RabbitMQ, MinIO, ClickHouse — pick a version, one click.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Project → Create → Database", text: "Type, version, name and server. Credentials are generated; if you prefer, switch on **“Choose the credentials myself”** and set the user, database name, password (and the root password for MySQL/MariaDB)." },
                { title: "Connecting", text: "The General tab shows the **Internal address** (`<name>:5432`, inside the project only) and **Credentials** (viewing is recorded in the audit log). Linking to an app happens on the app’s Variables tab." },
                { title: "External access (optional)", text: "Advanced → **Public port**: that server port is opened to the database; the full URL appears under “External address”. Only when needed, and with a firewall." },
              ],
            },
            { type: "tip", tone: "work", text: "Connect from an app through the **internal address** (the database’s name), not `localhost` — they are separate containers on one network." },
          ],
        },
        {
          id: "torex-ai",
          icon: "sparkles",
          title: "TorexAi",
          summary: "The assistant that runs the platform and its servers in plain words: it looks, explains, and acts with your approval.",
          to: "/ai",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Set it up once", text: "The instance administrator adds a provider in [Settings → TorexAi](/settings/ai) (Claude, ChatGPT, Grok, Deploy or any API in the OpenAI format), enters the API key, presses **Check** and marks the models people may pick." },
                { title: "Write", text: "On the [TorexAi](/ai) page say what you need in plain words: “attach shop.example.com to the api application”, “why did the last deploy fail?”, “what filled the disk on the server?”. A file or a screenshot can be attached." },
                { title: "Approve", text: "Reading runs at once and folds into one line of the reply. Anything that changes something is shown as a card: what will happen, and with which command or request. You press **Approve** or **Decline**." },
                { title: "Undo when needed", text: "A finished change keeps an **Undo** button on its card: a setting goes back to its earlier value, a deployment to the earlier version, a file to its earlier contents." },
              ],
            },
            { type: "list", items: ["TorexAi always works with **your role**: what you may not do, it cannot do either.", "Deletions, dangerous shell commands and pushes to a repository **always** ask, even when “do not ask for ordinary changes” is on.", "Fixing an application's code: TorexAi opens the source, edits it, shows the diff and redeploys with your approval. Ask it to push as well so the change stays in git.", "Attach **pictures and files** to a message: with the buttons, by dropping them on the conversation, or with Ctrl+V. The model sees pictures, Claude and ChatGPT read PDFs, the text of Word, Excel and PowerPoint files is extracted, and a zip is listed. A message can be files alone.", "Earlier conversations are in the panel the **Conversations** button opens: search, rename, pin and delete there.", "Passwords and tokens reach the model hidden; you see them whole on the action card.", "It hands over a report, a config or a script as a file, makes pictures (when an image model is connected) and shows metrics as charts."] },
            { type: "tip", tone: "info", title: "Skills: a specialist’s method", text: "TorexAi finds the **skill** a task needs by itself: auditing and hardening a server, looking for traces of a break-in, answering DDoS and password guessing, Docker and dependency security, code review, failed deploys, disk, speed, PostgreSQL and MySQL, backups, SSL, logs, moving to another server and monitoring. The skill is installed by itself from the built-in library or trusted GitHub sources; one whose text looks suspicious waits for the administrator. A skill never changes the approval rules. See it all in [Settings → TorexAi → Skills](/settings/ai/skills)." },
            { type: "tip", tone: "work", title: "Commands on servers", text: "A shell on an SSH server needs the team **admin** role. On the shared local server only the instance administrator may run commands." },
            { type: "tip", tone: "info", title: "Where the data goes", text: "The text of a conversation and the results of tools are sent to the provider you chose. The administrator decides which provider to connect with that in mind." },
          ],
        },
        {
          id: "cli-mcp",
          icon: "terminal",
          title: "CLI and MCP",
          summary: "Run the platform from the terminal with torex, and from AI agents like Claude, Cursor and VS Code over MCP.",
          to: "/settings/mcp",
          blocks: [
            { type: "p", text: "**torex** is TorexPloy’s command line. **MCP** is the open standard AI agents (Claude Code, Claude, Cursor, VS Code, Codex and more) use to run the platform. Both act as you, within your role." },
            { type: "code", label: "Install torex (macOS, Linux; Windows and npm are on the CLI and MCP page)", text: "curl -fsSL https://<panel>/cli/install.sh | sh" },
            {
              type: "steps",
              items: [
                { title: "Sign in", text: "`torex login https://<panel>`: the browser opens; check the code matches the one in your terminal, then pick a team and an access level." },
                { title: "Link a folder", text: "Run `torex link` in your project. After that, commands need no application name." },
                { title: "Work", text: "`torex deploy` (with the build log), `torex up` (uploads the folder’s code and deploys it), `torex logs -f`, `torex env pull`, `torex rollback`, `torex ai \"…\"`." },
                { title: "Connect an AI agent", text: "Take the ready command for your app from [Settings → CLI and MCP](/settings/mcp), for Claude Code `claude mcp add --transport http torexploy https://<panel>/mcp`. The app opens a TorexPloy page in the browser: pick a team and an access level and click **Allow**." },
              ],
            },
            { type: "list", items: ["Access levels: **read only** changes nothing; **changes** deploys and edits variables and domains but deletes nothing; **full** is everything your role allows.", "Deleting, losing data or showing secret values never happens without your explicit yes: the agent first says what would happen and asks you.", "Connected apps and every step they took are on the [CLI and MCP](/settings/mcp) page; most steps undo with one click, and an app can be disconnected any time.", "For an app without OAuth, make a token on that page, or give any MCP client the command `torex mcp`.", "For CI: with `TOREX_URL` and `TOREX_TOKEN` set, torex works without signing in."] },
            { type: "tip", tone: "info", title: "How it differs from TorexAi", text: "TorexAi is the assistant inside the panel and runs on the model the administrator connected. Over MCP your own AI agent (Claude Code, say) works with the same tools and skills." },
          ],
        },
        {
          id: "database-console",
          icon: "grid",
          title: "Database console",
          summary: "Manage PostgreSQL, MySQL and MariaDB on a page of their own, pgAdmin style: tables, SQL, editing, plans, sessions and roles.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Database page → Manage database", text: "The console opens on its own page: the object browser on the left (databases, schemas, tables, views, sequences, functions, triggers), tabs on the right. Open tabs and query text are kept in this browser, so a reload puts everything back." },
                { title: "Overview tab", text: "Server version, uptime, size and connections; live charts (sessions, transactions or queries per second, rows read and written, cache hit ratio); the list of databases — create, drop, open; server settings." },
                { title: "Table → Data", text: "Paging on the server, sorting by clicking a header (Shift for several columns), filters and a free **WHERE** condition. Double-click a cell to edit it (JSON and long text in a larger box, ENUM and booleans from a list, NULL and DEFAULT one click away), add rows or select and delete them — changes are tinted and sent in one transaction on **Save**: if one fails, none is applied." },
                { title: "Table → Structure and DDL", text: "Columns (type, NULL, default, keys, references), indexes with their size, constraints, the tables that reference this one, triggers and statistics. Add, rename or drop a column or index, VACUUM/ANALYZE (OPTIMIZE/CHECK on MySQL), TRUNCATE and DROP — each shows its SQL first and runs when you confirm." },
                { title: "Query tab", text: "A coloured SQL editor that suggests table and column names (Ctrl+Space). **Ctrl+Enter** runs the statement at the caret or the selection, **Ctrl+Shift+Enter** or F5 the whole script. Each result gets a tab; an error is underlined in the editor. Results download as CSV/JSON or copy as a table; there is a history, and .sql files open and save." },
                { title: "Plan (EXPLAIN)", text: "PostgreSQL’s plan as a tree: each step’s share of the cost or time as a colour, expected and actual rows side by side (a big gap means statistics need ANALYZE). **EXPLAIN ANALYZE** really runs the query." },
              ],
            },
            { type: "tip", tone: "info", title: "Transactions", text: "Every query tab has a connection of its own: after `BEGIN`, others do not see your changes until you press **Commit** or **Rollback** — the yellow bar on top of the tab reminds you. A connection idle for 20 minutes is closed and its open transaction rolled back. Turn on **Read only** and the tab’s queries cannot change data." },
            { type: "list", items: ["The **Sessions** tab shows everything connected to the database, live: who, from where, which query and for how long. A long query can be **cancelled** or the session **terminated**.", "**Roles** (Users on MySQL): privileges and membership; create a role or user (with a generated password), change a password, drop one.", "A table downloads as CSV, JSON or an INSERT script (with the current filter and sort); an imported CSV shows up as new rows first, for you to look over and save.", "The console needs the **developer** role (the same as revealing the credentials). Queries that change data, edited rows, exports and terminated sessions are written to the audit log; query text and values are not."] },
            { type: "tip", tone: "work", text: "The console reaches the database through a short-lived helper container on the project network, not an open port — no public port is needed, and it works on remote (SSH) servers too." },
          ],
        },
        {
          id: "backups",
          icon: "archive",
          title: "Backups",
          summary: "By hand or on a schedule; on the server, in S3 or in your own file store; restore in one click.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Database → Backups → Create backup", text: "For PostgreSQL, MySQL, MariaDB, MongoDB, Redis, ClickHouse and MinIO. The backup appears with its size and time; it can be **downloaded** or **restored**." },
                { title: "Database → Backups → Live copy", text: "For PostgreSQL only. The database is repeated without pause on the standby server (chosen under **If this server dies** on the server page). If the server dies, the database continues on that copy and at most the last seconds are lost. Backups are still needed: data deleted by mistake is deleted from the live copy too." },
                { title: "Schedule", text: "A cron expression (in the server’s zone) and how many to keep (1–365): older ones are removed by themselves." },
                { title: "External destination", text: "In [Settings → S3 destinations](/settings/storage) add AWS S3, Cloudflare R2, MinIO… or pick the project’s **File store** — every backup is sent there as well." },
              ],
            },
            { type: "tip", tone: "bad", title: "Restoring", text: "A restore replaces the database’s current data with the backup’s state. Take a fresh backup first." },
            { type: "list", items: ["**Application volumes** — Application → Advanced → Volumes → **Backups**: the volume’s files (uploads, SQLite) are kept as a `.tar.gz` with their owners and permissions. Schedule (every 6 hours, daily, weekly or a cron expression of your own), how many to keep and an S3 destination work as for databases.", "For a program that writes to its files, turn on **Pause the application while copying**: the application freezes for a few seconds, requests wait instead of failing, and the copy is consistent.", "Restoring a volume stops the application, first takes a copy of what is there now (“Before a restore”), replaces the files and starts the application again. If something went wrong, that copy takes you back."] },
          ],
        },
        {
          id: "transfer",
          icon: "download",
          title: "Moving a project to another panel",
          summary: "Export a project with its applications, settings, databases, files and code into one encrypted archive, and import it into another TorexPloy panel.",
          to: "/transfers",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Export", text: "On the project’s page, **⋯ → Export**. Choose what goes in: databases (dumped), file stores, volumes, the applications’ code and, if you like, built images. Settings, variables, domains, cron jobs and keys always go in." },
                { title: "Keep the passphrase", text: "The archive is encrypted with AES-256. The panel makes a strong passphrase (or you give your own) and shows it on the export’s page. Without it nobody can open the archive." },
                { title: "Move the archive", text: "Three ways: download the **.torexploy** file; a **transfer link** (the other panel pulls the archive straight over, the passphrase rides after # in the link); or a copy in **S3**." },
                { title: "Import", text: "On the new panel, [Transfers → Import](/transfers/import): upload the file, paste the link or pick it in S3. Open it with the passphrase." },
                { title: "Confirm the plan", text: "Pick the server, the project’s name and where each application’s code comes from. Domains and ports already taken on this panel show up front. Press **Start import**: the archive is checked, services are made and get their data back, volumes are filled and the applications deployed." },
              ],
            },
            {
              type: "table",
              head: ["Application source", "On the new panel"],
              rows: [
                ["GitHub, the same account connected", "Linked to its repository automatically (by repository name); push deploys and previews work."],
                ["GitHub not connected", "Runs from the archived code (the commit that ran); connect the repository later."],
                ["GitLab, Bitbucket", "Linked when a connection of that kind exists; otherwise the archived code."],
                ["Public git URL, SSH deploy key", "The URL and the deploy key come along."],
                ["Uploaded code", "The archived zip becomes its upload again."],
                ["Built image chosen", "Starts right away with that image, no build."],
              ],
            },
            { type: "list", items: ["Databases are made with **the same users and passwords**, and services keep their names: connection addresses in the applications do not change.", "File stores come back with their buckets, files and **the same access keys**.", "If an import stops half way (a server dropped out, say), **Try again** carries on where it stopped; nothing is made twice.", "From the terminal: `torex export SHOP --link`, then on the other panel `torex import <link>`.", "Moving projects is for team **administrators**; a token must have full access."] },
            { type: "tip", tone: "work", title: "DNS", text: "After the import, point the domains’ DNS records at the new server’s IP: HTTPS certificates are issued by themselves." },
          ],
        },
        {
          id: "filestore",
          icon: "hard-drive",
          title: "File store (S3)",
          summary: "S3-compatible storage for images, documents and backups — works with the AWS SDK, rclone, s3cmd.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Project → Create → File store", text: "SeaweedFS comes up in one click; the General tab shows the endpoint and root keys." },
                { title: "Buckets and keys", text: "On the **Files** tab create a bucket, upload files, get a public link. On the **Keys** tab issue a separate access key per app (limited to the buckets it needs)." },
                { title: "Linking to an app", text: "Variables → Add link: the app receives `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `AWS_*`. External apps, SDK samples (Node, Python, PHP, Go, Java, .NET, Ruby, Django, CLI) and temporary links are on the store’s **Docs** tab, filled in for that very store." },
                { title: "Domain", text: "On the **Domains** tab give it an address such as `files.example.uz` — files are served directly over HTTPS." },
              ],
            },
          ],
        },
        {
          id: "templates",
          icon: "grid",
          title: "Templates",
          summary: "130+ ready apps (n8n, WordPress, Nextcloud, Gitea, Grafana, Open WebUI…) — with the database, storage and settings they need, in one click.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Project → Create → From a template", text: "Browse by category or search; the card says which database it needs and the approximate memory." },
                { title: "Name, server, domain", text: "The right side lists what gets created. Leave the domain blank for an automatic address." },
                { title: "First sign-in", text: "After installing, the General tab shows a **First sign-in** card: where the login and password are (Variables, the log or a setup page)." },
              ],
            },
            { type: "tip", tone: "info", text: "An app from a template is an ordinary app: variables, domain, database, backups — all editable." },
          ],
        },
      ],
    },
    {
      id: "team",
      title: "Team and security",
      sections: [
        {
          id: "roles",
          icon: "users",
          title: "Team and roles",
          summary: "Invite members with a link; give everyone the level of access they need.",
          to: "/settings/team",
          blocks: [
            {
              type: "table",
              head: ["Role", "What they can do"],
              rows: [
                ["Viewer", "Sees everything (logs, metrics, history) but changes nothing."],
                ["Developer", "Creates apps and databases, deploys, manages variables and domains, takes backups."],
                ["Admin", "Additionally: registries, S3 destinations, notifications, servers, Docker and Proxy, deleting services."],
                ["Owner", "The team’s owner: members and roles, deleting the team."],
                ["Instance administrator", "Platform settings (domain, time zone, image retention), updates. Admins and owners of their team can update the panel too."],
              ],
            },
            { type: "p", text: "**Inviting**: Settings → Team → Invite → copy the link and send it (it can be copied again from the pending invitations list). One person can be in several teams — switch at the top of the sidebar." },
          ],
        },
        {
          id: "security",
          icon: "shield",
          title: "Security",
          summary: "Passkeys, two-factor authentication, API tokens, the deploy hook, the audit log.",
          to: "/settings/security",
          blocks: [
            {
              type: "list",
              items: [
                "**Passkeys** — Settings → Security → **Add a passkey**: sign in with a fingerprint, your face or the device PIN, with no password and no code. The sign-in page gains a **Sign in with a passkey** button, and passkeys also appear in the email field's suggestions. A passkey works only on the panel's HTTPS domain (not on an IP address) and is bound to that domain: if the domain changes, passkeys have to be added again. The password stays as the fallback.",
                "**2FA** — Settings → Security: an authenticator app (TOTP) and backup codes.",
                "**Forgotten password** — while you are signed in (through GitHub or a passkey, say), open Settings → Security, click **Forgot your password?** under the password field and confirm it is you with the linked GitHub account or a passkey. For the next 10 minutes the current password is not asked for: set a new one, add a passkey or turn 2FA off. If you cannot get into the panel at all, the server has a `reset-password` command (see the README).",
                "**API tokens** — [Settings → API tokens](/settings/tokens): for CI and scripts; each token belongs to a team and can expire.",
                "**Deploy hook** — at the bottom of Application → Deployments: a secret URL; a `POST` to it starts a deployment (from GitLab CI, say). The link can be rotated at any time.",
                "**Audit log** — [who did what, and when](/settings/audit): sign-ins, changes, password views.",
                "Every secret (passwords, tokens, GitHub keys) is stored encrypted on the server (`PLOY_SECRET_KEY`).",
              ],
            },
          ],
        },
        {
          id: "notifications",
          icon: "bell",
          title: "Notifications",
          summary: "Telegram, Discord, Slack or a signed webhook — about failed deployments, crashing apps, backup errors, servers going offline.",
          to: "/settings/notifications",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Add a channel", text: "The kind (Telegram bot token and chat ID; a Discord/Slack webhook URL; your own webhook) and the message language." },
                { title: "Events", text: "Which events to send: deployment succeeded/failed, app crashed (crash loop), backup failed, server offline, a server running out of disk, memory or processor." },
                { title: "Test", text: "“Save and test” sends a test message; the last delivery status shows in the list." },
              ],
            },
          ],
        },
      ],
    },
    {
      id: "platform",
      title: "Platform",
      sections: [
        {
          id: "servers",
          icon: "server",
          title: "Servers",
          summary: "Besides the `main` server with the panel, connect other servers over SSH; apps and databases run on any of them.",
          to: "/servers",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Servers → Add server", text: "A name, `user@host`, port and a way in: the SSH password (used once to install the panel key, never stored), your own private key, or adding the panel key by hand. The platform connects, checks Docker (installs it if needed) and brings up the proxy." },
                { title: "Verification", text: "Once the status is **Ready**, the server can be picked when creating an app. On a problem, “Verify again” shows the reason." },
                { title: "Public IP", text: "Detected automatically; public ports and DNS checks rely on it. If it was not detected — “Verify again”." },
              ],
            },
            { type: "p", text: "The [Docker](/docker) page lists the server’s containers, images and volumes; the [Proxy](/proxy) page shows routes and Caddy’s state (administrators)." },
          ],
        },
        {
          id: "kubernetes",
          icon: "layers",
          title: "Kubernetes",
          summary: "Connect a cluster to spread applications over several machines and add copies under load. A Docker server is enough for most.",
          to: "/servers",
          blocks: [
            { type: "p", text: "A Kubernetes cluster is one more server in the list: you pick it like any server when creating an application. Choose it when an application has to run on several machines, keep working when one of them goes down, or add copies by itself under load. When one or two servers are enough, a Docker server is simpler and is the recommended choice." },
            {
              type: "steps",
              items: [
                { title: "Connect an existing cluster", text: "[Servers](/servers) → Add server → Kubernetes → Existing cluster. Paste the cluster’s kubeconfig, complete: `kubectl config view --minify --flatten --raw` prints it. For clusters in a cloud (GKE, EKS, AKS) use the script in the “Managed cloud” part of the dialog: it creates access of its own for the panel." },
                { title: "Or install k3s", text: "Add server → Kubernetes → Install k3s. The panel signs in to an empty machine over SSH and installs k3s. The machine needs at least 2 GB of memory and free ports 80 and 443. Neither the panel’s own machine nor a Docker server will do." },
                { title: "Choose a registry", text: "For applications built from source, choose a registry and a repository in the “Where images go” card on the cluster’s page. Connect the registry first on [Settings → Registries](/settings/registries). Its login needs the right to write (push)." },
                { title: "Add machines", text: "On a k3s cluster, “Add machine” signs in to a new machine once and joins it to the cluster. UDP 51820 and TCP 6443 and 10250 have to be open between the machines. To an existing cluster you add machines with its own tools." },
              ],
            },
            {
              type: "table",
              head: ["Works on a cluster", "Stays on Docker servers"],
              rows: [
                ["Web applications and workers: from git, an image or an archive", "Databases and the file store"],
                ["Deploy, rollback, restart", "Compose stacks and templates"],
                ["Variables, domains and HTTPS", "Volumes and their backups"],
                ["Logs, terminal, monitoring", "Cron jobs"],
                ["Replicas and autoscaling under load", "Standby server and project import"],
              ],
            },
            { type: "tip", tone: "work", title: "An image reaches a cluster only through a registry", text: "Nothing is built in the cluster itself: the application is built on a Docker server (usually the panel’s), pushed to the registry, and the cluster pulls it from there. Without a registry only applications from a ready image work. Short-lived tokens (those of AWS ECR, for example) are not supported, and pushed tags are not removed from the registry." },
            {
              type: "list",
              items: [
                "An application on a cluster cannot be linked to a database in one click: turn on the database’s public access and enter its address as a variable. Such a connection is not encrypted.",
                "No volume is attached to an application: files it writes are lost when its pod is replaced.",
                "One cluster belongs to one panel: it cannot be connected to a second one.",
                "Autoscaling looks at processor use, with the threshold fixed at 70 percent. The cluster needs the metrics API (`metrics-server`) for it.",
                "When another ingress holds ports 80 and 443 of the cluster, domains do not open. HTTP/3 does not work on a cluster.",
              ],
            },
          ],
        },
        {
          id: "settings",
          icon: "settings",
          title: "Platform settings",
          summary: "Panel domain, apps domain, time zone, image retention, registries and S3 destinations.",
          to: "/settings/platform",
          blocks: [
            {
              type: "list",
              items: [
                "**Web server** — the panel domain (HTTPS), the wildcard domain for apps, proxy status.",
                "**Time zone** — one IANA zone for the whole instance: dates in the panel, cron and backup schedules, the containers’ `TZ` variable. Also changeable from the clock at the top.",
                "**Image retention** — how many recent images to keep per app (for rollbacks).",
                "**Registries** — Docker Hub, GHCR and private registry logins: for pulling private images.",
                "**DNS** — a Cloudflare account: when a server dies and its applications move to the standby server, their domains follow by themselves.",
                "**S3 destinations** — external storage that receives backups.",
                "**Git** — the GitHub App: created in one click, webhook and permissions set up automatically. GitLab (gitlab.com or your own server) and Bitbucket connect with an access token, kept encrypted and never sent back to a browser.",
              ],
            },
          ],
        },
        {
          id: "updates",
          icon: "refresh",
          title: "Updating",
          summary: "The panel updates itself: when a new version is out, a button appears in the sidebar; apps and databases keep running.",
          blocks: [
            {
              type: "steps",
              items: [
                { title: "Notice", text: "Every 6 hours (`PLOY_UPDATE_INTERVAL_SEC`, at least 600) the tracked branch is checked; on a new commit the sidebar shows **Update available** and Settings → Web server lists the changes." },
                { title: "Update", text: "The instance administrator, or an admin of their team, presses the button (from **Update available** in the sidebar, or the version label at its foot): a temporary `ploy-updater` container prepares the new image, recreates the panel with the same ports and volumes, and checks its health." },
                { title: "If it fails", text: "The old version comes back automatically and the reason shows in the status. By hand — the install command in `update` mode:" },
                { title: "Manual update command", text: "`curl -fsSL https://raw.githubusercontent.com/To-Rex/TorexPloy/main/deploy/install.sh | sudo TORXPLOY_SOURCE=https://github.com/To-Rex/TorexPloy.git sh -s update`" },
              ],
            },
          ],
        },
        {
          id: "troubleshooting",
          icon: "wrench",
          title: "Troubleshooting",
          summary: "The most common situations and their simple fixes.",
          blocks: [
            {
              type: "faq",
              items: [
                { q: "Installing: “port 80 is already used by another container”", a: "Another web server (nginx, apache, traefik) or an old proxy holds port 80. Stop it (`docker ps`, `sudo ss -ltnp | grep :80`) and run the script again — Caddy manages 80/443 itself." },
                { q: "The app cannot reach the database (timeout, connection refused)", a: "Use the **internal address** — the database’s name and port (`postgres:5432`), not `localhost` or the public IP. Easiest: **link** the database to the app and use `${DB_DATABASE_URL}`. The database and the app must be in the same project." },
                { q: "The build failed", a: "Open the deployment log — it shows the stage where it stopped. Usually: a wrong root folder, a missing start command, the Node/Python version. In General → Build set the method and commands explicitly or use a Dockerfile; **Show plan** reveals what was detected." },
                { q: "The domain does not open, or there is no certificate", a: "Check the DNS status in Application → Domains: the A record does not point at the server IP or has not propagated yet. Ports 80 and 443 must be open. Check the route on the Proxy page." },
                { q: "Cannot roll back (“Image removed”)", a: "Versions beyond the image retention limit are removed from disk. Raise the number in Settings → Web server; the commit can also be deployed again." },
                { q: "The deployment sits in “Queued”", a: "Another deployment of this app is running, or the server is busy. Watch the live process on the Deployments page; cancel it if needed." },
                { q: "“Docker is not reachable”", a: "Docker is stopped on the server: `sudo systemctl status docker`, then `sudo systemctl start docker`. For SSH servers — Servers → Verify again." },
                { q: "The external URL has no host, only `:5432`", a: "The server’s public IP was not detected. Servers → the server → **Verify again**; the full address then appears. Remember to open the port in the firewall." },
              ],
            },
          ],
        },
      ],
    },
  ],
};
