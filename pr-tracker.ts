/**
 * pr-tracker: lists the pull requests opened or pushed to during the current omp session.
 *
 * Detects PR creation from tool results (`gh pr create` via bash/eval, the `github`
 * tool's `pr_create` op, directly or through `write xd://github`) and pushes (`git push`
 * via bash/eval, resolved to the branch's PR with `gh pr list --head`; the `github` tool's
 * `pr_push` op). A push whose report is hidden (`-q`, output filtered through grep/tail) is
 * found in the `update by push` reflog entries of the repos the command names. Each PR is
 * persisted as a session entry so it survives resume, and shown
 * in a widget below the editor. `/prs` refreshes title/state from GitHub; `/prs toggle`
 * hides/shows it.
 */
import { type Dirent, existsSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";

// Name kept from when only created PRs were tracked: existing (and backfilled) sessions use it.
const ENTRY_TYPE = "pr-tracker.opened";
const WIDGET_KEY = "pr-tracker";
const MAX_ROWS = 10;
const PR_URL = /https:\/\/[^\s/]+\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
const GH_PR_CREATE = /\bgh\s+pr\s+create\b/;
const GITHUB_PR_CREATE_OP = /["']?op["']?\s*:\s*["']pr_create["']/;
const GIT_PUSH = /\bgit\b[^\n|;&]*\bpush\b/;
const GITHUB_PR_PUSH_OP = /["']?op["']?\s*:\s*["']pr_push["']/;
const PUSH_TARGET = /^To\s+(\S+)/;
// ` * [new branch]  a -> b`, `   1a2b..3c4d  a -> b`, ` + 1a2b...3c4d a -> b (forced update)`
const PUSHED_REF = /^\s*[*+ ]?\s*(?:\[new branch\]|[0-9a-f]+\.\.\.?[0-9a-f]+)\s+\S+\s+->\s+(\S+)/;
const GITHUB_REMOTE = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;
// Paths a push command may run in: `cd <dir>`, `git -C <dir>`, and absolute/home/dot-relative tokens.
const CD_OR_C_DIR = /(?:\bcd|\s-C)\s+(['"]?)([^\s'";|&()<>$`]+)\1/g;
const PATH_TOKEN = /(?:^|[\s'"=(])((?:~|\.{1,2})?\/[^\s'";|&()<>$`]*)/g;
const MAX_PUSH_DIRS = 8;
// GitHub's PR state colors (Primer dark: fgColor-muted, fgColor-open, fgColor-done).
const GITHUB_DRAFT = "#9198a1";
const GITHUB_OPEN = "#3fb950";
const GITHUB_MERGED = "#ab7df8";
// GitHub's Octicons for the same states, as Nerd Font codepoints (nf-oct-*).
const STATE_ICONS: Record<string, string> = {
	DRAFT: "\u{f4dd}", // git-pull-request-draft
	OPEN: "\u{f407}", // git-pull-request
	MERGED: "\u{f419}", // git-merge
	CLOSED: "\u{f4dc}", // git-pull-request-closed
};

interface PushedBranch {
	repo: string;
	branch: string;
}

interface TrackedPr {
	url: string;
	openedAt: number;
}

interface PrMetadata {
	title: string;
	state: string;
	isDraft: boolean;
}

// Module scope is shared between the main session and its in-process subagents
// (factories are rebound per session), so subagent detections reach the main widget here.
const mainSessionSinks = new Set<(url: string) => void>();

function isPrCreateCall(toolName: string, input: Record<string, unknown>): boolean {
	switch (toolName) {
		case "bash":
			return GH_PR_CREATE.test(String(input.command ?? ""));
		case "eval": {
			const code = String(input.code ?? "");
			return GH_PR_CREATE.test(code) || GITHUB_PR_CREATE_OP.test(code);
		}
		case "github":
			return input.op === "pr_create";
		case "write":
			return String(input.path ?? "").startsWith("xd://github") && GITHUB_PR_CREATE_OP.test(String(input.content ?? ""));
		default:
			return false;
	}
}

function resultText(event: ToolResultEvent): string {
	return event.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
}

function createdPrUrls(event: ToolResultEvent): string[] {
	// No `isError` gate: a compound command (`gh pr create … ; pkill …`) can exit non-zero after the
	// PR was opened. A URL in a create call's output is a real PR, even gh's "already exists" one.
	if (!isPrCreateCall(event.toolName, event.input)) return [];
	// One call can open several PRs (e.g. `gh pr create` per branch in a loop), so keep every URL.
	return [...new Set(resultText(event).match(PR_URL))];
}

function isPushCall(toolName: string, input: Record<string, unknown>): boolean {
	switch (toolName) {
		case "bash":
			return GIT_PUSH.test(String(input.command ?? ""));
		case "eval":
			return GIT_PUSH.test(String(input.code ?? ""));
		default:
			return false;
	}
}

function isPrPushCall(toolName: string, input: Record<string, unknown>): boolean {
	if (toolName === "github") return input.op === "pr_push";
	if (toolName === "write") {
		return String(input.path ?? "").startsWith("xd://github") && GITHUB_PR_PUSH_OP.test(String(input.content ?? ""));
	}
	return toolName === "eval" && GITHUB_PR_PUSH_OP.test(String(input.code ?? ""));
}

/** Branches updated on GitHub remotes, read from git's own push report (`To <remote>` + ref lines). */
function pushedBranches(text: string): PushedBranch[] {
	const found = new Map<string, PushedBranch>();
	let repo: string | undefined;
	for (const line of text.split("\n")) {
		const target = PUSH_TARGET.exec(line);
		if (target) {
			const remote = GITHUB_REMOTE.exec(target[1]);
			repo = remote ? `${remote[1]}/${remote[2]}` : undefined;
			continue;
		}
		const ref = repo ? PUSHED_REF.exec(line) : null;
		if (!repo || !ref) continue;
		const branch = ref[1].replace(/^refs\/heads\//, "");
		found.set(`${repo}:${branch}`, { repo, branch });
	}
	return [...found.values()];
}

function expandDir(raw: string, base: string): string {
	if (raw === "~" || raw.startsWith("~/")) return join(homedir(), raw.slice(1));
	return resolve(base, raw);
}

/** Existing directories a push command names, in order of appearance, capped at MAX_PUSH_DIRS. */
function pushCandidateDirs(command: string, base: string): string[] {
	const dirs = new Set<string>([base]);
	const raws = [...command.matchAll(CD_OR_C_DIR)].map(m => m[2]);
	raws.push(...[...command.matchAll(PATH_TOKEN)].map(m => m[1]));
	for (const raw of raws) {
		if (dirs.size >= MAX_PUSH_DIRS) break;
		const dir = expandDir(raw, base);
		if (dirs.has(dir) || !existsSync(dir) || !statSync(dir).isDirectory()) continue;
		dirs.add(dir);
	}
	return [...dirs];
}

async function reflogFiles(dir: string): Promise<string[]> {
	const entries: Dirent[] = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
	return entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
}

/** True when a reflog holds an `update by push` entry stamped within [since, until] (unix seconds). */
async function pushedWithin(file: string, since: number, until: number): Promise<boolean> {
	// Reflogs are append-only: a file last written before the call can't hold its entry.
	if ((await stat(file)).mtimeMs < since * 1000) return false;
	for (const line of (await readFile(file, "utf8")).split("\n")) {
		const tab = line.indexOf("\t");
		if (tab < 0 || line.slice(tab + 1) !== "update by push") continue;
		const time = Number(line.slice(0, tab).split(" ").at(-2));
		if (time >= since && time <= until) return true;
	}
	return false;
}

function loadTrackedPrs(ctx: ExtensionContext): TrackedPr[] {
	// All entries, not just the active branch: a PR stays open on GitHub after a rewind.
	const byUrl = new Map<string, TrackedPr>();
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
		const pr = entry.data as TrackedPr | undefined;
		if (pr?.url && !byUrl.has(pr.url)) byUrl.set(pr.url, pr);
	}
	return [...byUrl.values()];
}

interface ComposerBorderColorInput {
	sessionName?: string;
	thinkingLevel?: string;
}

// omp's own composer border rule: a theme key from the thinking level, or a hex derived from the
// session name. Internal module, so it's loaded lazily and the widget falls back to "border" if
// a later omp moves it, instead of the whole extension failing to load.
let composerBorderColor: ((input: ComposerBorderColorInput) => string) | undefined;
void import("@oh-my-pi/pi-coding-agent/modes/interactive/border-color")
	.then((mod: object) => {
		if ("composerBorderColor" in mod && typeof mod.composerBorderColor === "function") {
			composerBorderColor = mod.composerBorderColor as (input: ComposerBorderColorInput) => string;
		}
	})
	.catch(() => undefined);

function paintHex(hex: string, text: string): string {
	const value = Number.parseInt(hex.slice(1), 16);
	return `\x1b[38;2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}m${text}\x1b[39m`;
}

export default function prTracker(pi: ExtensionAPI): void {
	// Unix second each push call started, keyed by tool call, for the reflog fallback's window.
	const pushStarts = new Map<string, number>();
	// repo:branch → PR URL, so later pushes to a tracked branch skip the `gh` lookup.
	const branchPrs = new Map<string, string>();
	let prs: TrackedPr[] = [];
	const metadata = new Map<string, PrMetadata>();
	let visible = true;
	let mainCtx: ExtensionContext | undefined;

	function stateLabel(ctx: ExtensionContext, meta: PrMetadata | undefined): string {
		const theme = ctx.ui.theme;
		// omp picks the `nerd` preset from a Glyph Protocol handshake or the user's symbolPreset;
		// elsewhere these glyphs would draw as boxes, so they're shown only then.
		const withIcon = (state: string, text: string): string =>
			theme.symbols.preset === "nerd" ? `${STATE_ICONS[state] ?? " "} ${text}` : text;
		if (!meta) return theme.fg("dim", withIcon("", "…     "));
		const state = meta.isDraft && meta.state === "OPEN" ? "DRAFT" : meta.state;
		const label = withIcon(state, state.padEnd(6));
		switch (state) {
			case "DRAFT":
				return paintHex(GITHUB_DRAFT, label);
			case "OPEN":
				return paintHex(GITHUB_OPEN, label);
			case "MERGED":
				return paintHex(GITHUB_MERGED, label);
			default:
				return theme.fg("muted", label);
		}
	}

	function render(): void {
		const ctx = mainCtx;
		if (!ctx?.hasUI) return;
		if (!visible || prs.length === 0) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}
		const theme = ctx.ui.theme;
		const shown = prs.slice(0, MAX_ROWS);
		const lines = [
			theme.fg("muted", `PRs of this session (${prs.length})`),
			...shown.map(pr => {
				const meta = metadata.get(pr.url);
				const title = meta ? `  ${theme.fg("dim", meta.title)}` : "";
				return `${stateLabel(ctx, meta)} ${pr.url}${title}`;
			}),
		];
		if (prs.length > shown.length) lines.push(theme.fg("dim", `… ${prs.length - shown.length} more (/prs)`));
		// Docked above the prompt; the leading rule separates the list from the transcript above it.
		// omp takes a string array or a factory; the factory returns a `{ render(width) }` rows object
		// so the rule can span the full width. A bare rows object (no factory) crashes the TUI.
		const rule = theme.symbols.box.horizontal;
		// Colour is resolved per frame so it follows the prompt's when the session is renamed or the
		// thinking level changes. Bash/python/vim input modes recolour the prompt but aren't visible here.
		const paintRule = (text: string): string => {
			const color = composerBorderColor?.({ sessionName: pi.getSessionName(), thinkingLevel: pi.getThinkingLevel() });
			if (color?.startsWith("#")) return paintHex(color, text);
			try {
				return theme.fg((color ?? "border") as Parameters<typeof theme.fg>[0], text);
			} catch {
				return theme.fg("border", text);
			}
		};
		ctx.ui.setWidget(
			WIDGET_KEY,
			// Rows indented one column, like the prompt's own padding; the rule stays full width.
			() => ({ render: (width: number): string[] => [paintRule(rule.repeat(width)), ...lines.map(line => ` ${line}`)] }),
			{ placement: "aboveEditor" },
		);
	}

	async function fetchMetadata(url: string): Promise<void> {
		try {
			const result = await pi.exec("gh", ["pr", "view", url, "--json", "title,state,isDraft"], { timeout: 15_000 });
			if (result.code !== 0) {
				pi.logger.warn("pr-tracker: gh pr view failed", { url, stderr: result.stderr });
				return;
			}
			metadata.set(url, JSON.parse(result.stdout) as PrMetadata);
		} catch (error) {
			pi.logger.warn("pr-tracker: metadata fetch failed", { url, error: String(error) });
		}
	}

	async function refreshAll(): Promise<void> {
		await Promise.all(prs.map(pr => fetchMetadata(pr.url)));
		render();
	}

	function record(url: string): void {
		if (prs.some(pr => pr.url === url)) return;
		const pr: TrackedPr = { url, openedAt: Date.now() };
		prs.push(pr);
		pi.appendEntry(ENTRY_TYPE, pr);
		render();
		void fetchMetadata(url).then(render);
	}

	function restore(ctx: ExtensionContext): void {
		if (ctx.agent.kind !== "main") return;
		// Re-registered on every restore: switch/branch/tree can follow a shutdown without a new start.
		mainSessionSinks.add(record);
		mainCtx = ctx;
		prs = loadTrackedPrs(ctx);
		render();
		void refreshAll();
	}

	pi.on("session_start", (_event, ctx) => restore(ctx));
	pi.on("session_switch", (_event, ctx) => restore(ctx));
	pi.on("session_branch", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("session_shutdown", () => {
		mainSessionSinks.delete(record);
	});
	// End of each user turn: re-read title/state so merges or draft flips done meanwhile show up.
	// Skips non-terminal settles (auto-continuations) and subagents, whose loops end mid-turn.
	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.willContinue || prs.length === 0) return;
		void refreshAll();
	});

	async function prForBranch({ repo, branch }: PushedBranch): Promise<string | undefined> {
		const key = `${repo}:${branch}`;
		const known = branchPrs.get(key);
		if (known) return known;
		try {
			const result = await pi.exec(
				"gh",
				["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", "url", "--limit", "1"],
				{ timeout: 15_000 },
			);
			if (result.code !== 0) {
				pi.logger.warn("pr-tracker: gh pr list failed", { repo, branch, stderr: result.stderr });
				return undefined;
			}
			const url = (JSON.parse(result.stdout) as { url: string }[])[0]?.url;
			if (url) branchPrs.set(key, url);
			return url;
		} catch (error) {
			pi.logger.warn("pr-tracker: PR lookup failed", { repo, branch, error: String(error) });
			return undefined;
		}
	}

	/** GitHub branches of `dir`'s repo whose remote-tracking ref a push updated in [since, until]. */
	async function reflogPushes(dir: string, since: number, until: number): Promise<PushedBranch[]> {
		const [commonDir, remotes] = await Promise.all([
			pi.exec("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 5_000 }),
			pi.exec("git", ["-C", dir, "config", "--get-regexp", "^remote\\..*\\.url$"], { timeout: 5_000 }),
		]);
		if (commonDir.code !== 0 || remotes.code !== 0) return [];
		const repos = new Map<string, string>();
		for (const line of remotes.stdout.split("\n")) {
			const match = /^remote\.(.+)\.url\s+(\S+)$/.exec(line);
			const github = match && GITHUB_REMOTE.exec(match[2]);
			if (github) repos.set(match[1], `${github[1]}/${github[2]}`);
		}
		if (repos.size === 0) return [];
		const logsDir = join(commonDir.stdout.trim(), "logs", "refs", "remotes");
		const found: PushedBranch[] = [];
		for (const file of await reflogFiles(logsDir)) {
			const ref = relative(logsDir, file);
			const remote = [...repos.keys()].find(name => ref.startsWith(`${name}/`));
			if (!remote || !(await pushedWithin(file, since, until))) continue;
			found.push({ repo: repos.get(remote)!, branch: ref.slice(remote.length + 1) });
		}
		return found;
	}

	/** Pushes a command ran without git's report in its output (`-q`, filtered through grep/tail). */
	async function quietPushes(command: string, base: string, since: number): Promise<PushedBranch[]> {
		const until = Math.ceil(Date.now() / 1000) + 1;
		const perDir = await Promise.all(
			pushCandidateDirs(command, base).map(dir => reflogPushes(dir, since, until).catch(() => [])),
		);
		// Worktrees of one repo share its reflogs, so the same push can surface from several dirs.
		return [...new Map(perDir.flat().map(pushed => [`${pushed.repo}:${pushed.branch}`, pushed])).values()];
	}

	function deliver(url: string, ctx: ExtensionContext): void {
		if (ctx.agent.kind === "main") record(url);
		else for (const sink of mainSessionSinks) sink(url);
	}

	pi.on("tool_call", event => {
		if (isPushCall(event.toolName, event.input as Record<string, unknown>)) {
			pushStarts.set(event.toolCallId, Math.floor(Date.now() / 1000) - 1);
		}
	});

	pi.on("tool_result", (event, ctx) => {
		const pushStart = pushStarts.get(event.toolCallId);
		pushStarts.delete(event.toolCallId);
		for (const url of createdPrUrls(event)) deliver(url, ctx);
		if (event.isError) return;
		if (isPrPushCall(event.toolName, event.input)) {
			for (const url of new Set(resultText(event).match(PR_URL))) deliver(url, ctx);
		}
		if (!isPushCall(event.toolName, event.input)) return;
		// Lookups run detached so the tool result isn't held up by `git`/`gh`; a push before the PR
		// exists finds nothing, and the later `gh pr create` records it instead.
		const lookUp = (branches: PushedBranch[]): void => {
			for (const pushed of branches) {
				void prForBranch(pushed).then(url => {
					if (url) deliver(url, ctx);
				});
			}
		};
		const reported = pushedBranches(resultText(event));
		if (reported.length > 0 || pushStart === undefined) {
			lookUp(reported);
			return;
		}
		const command = String(event.input.command ?? event.input.code ?? "");
		const base = typeof event.input.cwd === "string" ? expandDir(event.input.cwd, ctx.cwd) : ctx.cwd;
		void quietPushes(command, base, pushStart).then(lookUp);
	});

	const SUBCOMMANDS = [
		{ value: "add", label: "add", description: "Track PR URLs this session missed: /prs add <url> [url…]" },
		{ value: "toggle", label: "toggle", description: "Hide or show the PR list" },
	];

	pi.registerCommand("prs", {
		description: "Refresh the PRs of this session; `/prs add <url>` tracks a PR; `/prs toggle` hides or shows the list",
		getArgumentCompletions: prefix => {
			const matches = SUBCOMMANDS.filter(sub => sub.value.startsWith(prefix));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const [sub = "", ...rest] = args.trim().split(/\s+/);
			if (sub === "toggle") {
				visible = !visible;
				render();
				return;
			}
			if (sub === "add") {
				const urls = [...new Set(rest.join(" ").match(PR_URL))];
				if (urls.length === 0) {
					ctx.ui.notify("Usage: /prs add https://github.com/<owner>/<repo>/pull/<n> [more URLs]", "warning");
					return;
				}
				const added = urls.filter(url => !prs.some(pr => pr.url === url));
				visible = true;
				for (const url of added) record(url);
				const skipped = urls.length - added.length;
				ctx.ui.notify(
					`Added ${added.length} PR${added.length === 1 ? "" : "s"}${skipped > 0 ? `, ${skipped} already tracked` : ""}`,
					"info",
				);
				return;
			}
			if (prs.length === 0) {
				ctx.ui.notify("No PRs in this session yet", "info");
				return;
			}
			visible = true;
			await refreshAll();
			ctx.ui.notify(`Refreshed ${prs.length} PR${prs.length === 1 ? "" : "s"}`, "info");
		},
	});
}
