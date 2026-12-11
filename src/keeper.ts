/**
 * SessionKeeper: makes a reboot or crash as painless as possible.
 *
 * tmux keeps programs alive across Obsidian restarts, but a machine restart ends them. So while
 * you work, every few seconds (cheap: one tmux query + one `ps`), we remember per tile:
 *   - whether it's running, what's in the foreground (shell / coding agent / other program),
 *   - the shell's current folder,
 *   - for Claude Code and Codex: *that tile's* session id (see findAgent),
 * and every 30 s a snapshot of its recent output (outside the vault, ~/.vivarium/snapshots).
 *
 * After a restart, tiles that were running come back on their own (see restoreAll / launchFor):
 * Claude Code via `claude --resume <its session>`, Codex via `codex resume <its session>`, everything else with its old output on screen,
 * a divider, and the program started again in the same folder.
 */
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { VivariumCore, Launch, TileSpec } from "./core";

export interface RunState {
	running?: boolean;
	fg?: "shell" | "agent" | "program";
	cwd?: string;
	/** The last coding-agent conversation this tile ran (kept after the agent ends: see agentAt). */
	agent?: { kind: "claude" | "codex"; sessionId: string };
	/** When that agent was last seen running (ms), and its process. */
	agentAt?: number;
	agentPid?: number;
	/** When the tile's pane was first seen dead (ms). */
	diedAt?: number;
}

/**
 * Logging out or shutting down doesn't end everything at once: an agent may be killed a moment
 * before its shell, or a pane a few seconds before tmux. Whatever ended this close to the last
 * time we looked (see LAST_TICK_KEY) ended with the session, not because you quit it.
 */
const ENDED_WITH_SESSION_MS = 45_000;
const validAgent = (st: Partial<RunState>) => !!st.agent && /^[\w-]{8,}$/.test(st.agent.sessionId);

/** If a tile's configured command launches Claude Code or Codex, return which kind. */
export function specAgentKind(command: string): "claude" | "codex" | null {
	const first = command.trim().split(/\s+/)[0] ?? "";
	const bin = path.posix.basename(first).toLowerCase();
	if (bin === "codex" || bin.startsWith("codex-")) return "codex";
	if (bin === "claude" || bin.startsWith("claude-")) return "claude";
	return null;
}

const TICK_MS = 10_000;
const SNAPSHOT_MS = 30_000;
const SNAPSHOT_LINES = 1500;
const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "nu", "login"]);

const q = (s: string) => "'" + s.replace(/'/g, `'\\''`) + "'";

export class SessionKeeper {
	private tickTimer: number | null = null;
	private snapTimer: number | null = null;
	private lastSnap = new Map<string, string>();
	private busy = false;

	constructor(private core: VivariumCore) {}

	start() {
		if (this.core.remote.enabled) return;
		window.setTimeout(() => void this.tick(), 3000);
		this.tickTimer = window.setInterval(() => void this.tick(), TICK_MS);
		this.snapTimer = window.setInterval(() => void this.snapshot(), SNAPSHOT_MS);
	}

	stop() {
		if (this.tickTimer !== null) window.clearInterval(this.tickTimer);
		if (this.snapTimer !== null) window.clearInterval(this.snapTimer);
		this.tickTimer = this.snapTimer = null;
	}

	snapPath(tileId: string) {
		const vault = this.core.app.vault.getName().replace(/[^\w.-]+/g, "_");
		return path.join(os.homedir(), ".vivarium", "snapshots", vault, `${tileId.replace(/[^\w-]/g, "_")}.ans`);
	}

	/** Remember what each tile is running (only writes when something changed). */
	async tick() {
		if (this.core.remote.enabled) return;
		const hub = this.core.hub;
		if (this.busy || !hub.connected || !hub.allPanes().length) return;
		this.busy = true;
		try {
			const [rows, tree] = await Promise.all([hub.listPaneInfo(), processTree()]);
			const now = Date.now();
			for (const r of rows) {
				const prev = this.core.tileState<RunState>(r.tileId);
				let agent = r.dead ? null : await findAgent(r.panePid, tree);
				// Codex is found through files it has open, which a tick can miss: the same process
				// still running below this pane is still that conversation
				if (!agent && !r.dead && prev.agent && prev.agentPid && isBelow(prev.agentPid, r.panePid, tree)) agent = { ...prev.agent, pid: prev.agentPid };
				// A conversation we just resumed runs in a new process, and Codex may not open its
				// transcript until the next message: an agent of the same kind in this tile is still
				// that conversation. Otherwise the next restore would start a fresh one.
				if (!agent && !r.dead && prev.agent) {
					const pid = agentBelow(prev.agent.kind, r.panePid, tree);
					if (pid) agent = { ...prev.agent, pid };
				}
				// Fallback: Codex & Claude print their resume command (`codex resume <uuid>` /
				// `claude --resume <id>`) when exiting or in status. Capture it from scrollback if
				// we haven't detected a live session from processes/fds yet.
				if (!agent && !prev.agent) {
					const screen = await hub.capturePlain(r.paneId, 60).catch(() => "");
					const fromScreen = agentFromScreen(screen);
					if (fromScreen) agent = { ...fromScreen, pid: r.panePid };
				}
				const fg: RunState["fg"] = r.dead ? undefined : agent ? "agent" : SHELLS.has(path.basename(r.command).replace(/^-/, "")) ? "shell" : "program";
				// The conversation is kept when the agent ends: whether to resume it is decided later,
				// from how long before the end it stopped (see agentToResume).
				const next: RunState = {
					running: !r.dead,
					fg,
					cwd: r.cwd || prev.cwd,
					agent: agent ? { kind: agent.kind, sessionId: agent.sessionId } : prev.agent,
					agentAt: agent ? now : prev.agentAt,
					agentPid: agent ? agent.pid : prev.agentPid,
					diedAt: r.dead ? prev.diedAt ?? now : undefined,
				};
				const keys: (keyof RunState)[] = ["running", "fg", "cwd", "agent", "agentAt", "agentPid", "diedAt"];
				if (keys.some((k) => JSON.stringify(next[k]) !== JSON.stringify(prev[k]))) {
					this.core.setTileState(r.tileId, next as Record<string, unknown>);
				}
			}
			this.core.saveLastKeeperTick(now);
		} catch (e) {
			console.debug("[vivarium] keeper tick", e);
		} finally {
			this.busy = false;
		}
	}

	/** Save recent output of tiles whose screen changed since the last snapshot. */
	async snapshot() {
		if (this.core.remote.enabled) return;
		const hub = this.core.hub;
		if (!this.core.settings.snapshots || !hub.connected || !hub.allPanes().length) return;
		try {
			const rows = await hub.listPaneInfo();
			for (const r of rows) {
				if (r.dead) continue;
				const key = `${r.historySize}:${r.cursorY}:${r.activity}`;
				if (this.lastSnap.get(r.tileId) === key) continue;
				this.lastSnap.set(r.tileId, key);
				const text = await hub.captureForSnapshot(r.paneId, SNAPSHOT_LINES);
				const file = this.snapPath(r.tileId);
				fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
				fs.writeFileSync(file, text, { mode: 0o600 });
			}
		} catch (e) {
			console.debug("[vivarium] snapshot", e);
		}
	}

	/** Delete this vault's saved terminal output (when snapshots are turned off). */
	deleteSnapshots() {
		this.lastSnap.clear();
		try {
			fs.rmSync(path.dirname(this.snapPath("x")), { recursive: true, force: true });
		} catch {
			// best effort
		}
	}

	/**
	 * Mark a tile stopped on purpose: it won't auto-restore on boot, while keeping its last
	 * remembered agent conversation so pressing Start later resumes where you left off.
	 */
	forget(tileId: string) {
		this.core.setTileState(tileId, { running: false, fg: undefined, diedAt: undefined });
		this.lastSnap.delete(tileId);
		try {
			fs.unlinkSync(this.snapPath(tileId));
		} catch {
			// best effort
		}
	}

	/** Pick the resume command for a tile if we know its agent conversation. */
	private resumeFor(spec: TileSpec, st: Partial<RunState>, end: number, explicitStart: boolean): string | null {
		if (!validAgent(st)) return null;
		const ownKind = specAgentKind(spec.command);
		// Always resume a Codex/Claude tile's own conversation when starting/restarting it, or when
		// the agent was running near the end of the session (reboot / crash / logout).
		if (agentToResume(st, end) || (ownKind && ownKind === st.agent!.kind && (explicitStart || wasRunningAtEnd(st, end)))) {
			return resumeCommand(spec.command.trim(), st.agent!);
		}
		return null;
	}

	private launchWithCommand(cmd: string): Launch {
		if (this.core.remote.enabled) {
			return { command: "", typeIn: null, remoteShell: { command: cmd, keepShell: true } };
		}
		const shell = process.env.SHELL || "/bin/zsh";
		return { command: `${shell} -l`, typeIn: cmd };
	}

	/** Human-readable command that Start will run (shows `codex resume …` when resuming). */
	displayCommandFor(spec: TileSpec, end = this.lastTick()): string {
		const st = this.core.tileState<RunState>(spec.id);
		const resume = this.resumeFor(spec, st, end, true);
		return resume ?? (spec.command.trim() || "login shell");
	}

	/**
	 * How to start a tile whose tmux window doesn't exist. Resumes the tile's last known
	 * Codex/Claude conversation if available (including via host state in Remote SSH mode);
	 * otherwise restores shell/program output after a reboot, or starts fresh.
	 */
	launchFor(spec: TileSpec, end = this.lastTick()): { launch: Launch; cwd: string; restored: boolean } {
		const fresh = { launch: this.core.launch(spec), cwd: this.core.resolveCwd(spec.cwd), restored: false };
		const st = this.core.tileState<RunState>(spec.id);
		const resume = this.resumeFor(spec, st, end, true);
		if (this.core.remote.enabled) {
			if (!resume) return fresh;
			const cwd = st.cwd || fresh.cwd;
			return { launch: this.launchWithCommand(resume), cwd, restored: true };
		}
		const cwd = st.cwd && fs.existsSync(st.cwd) ? st.cwd : fresh.cwd;
		if (resume) return { launch: this.launchWithCommand(resume), cwd, restored: true };
		if (!wasRunningAtEnd(st, end)) return fresh;
		const shell = process.env.SHELL || "/bin/zsh";
		const snap = this.snapPath(spec.id);
		const replay = fs.existsSync(snap) ? `cat ${q(snap)}; printf '\\n\\033[2m── restored after restart ──\\033[0m\\n\\n'; ` : "";
		return {
			launch: { command: `/bin/sh -c ${q(`${replay}exec ${shell} -l`)}`, typeIn: st.fg === "program" ? spec.command.trim() || null : null },
			cwd,
			restored: true,
		};
	}

	/**
	 * How "Restart" starts a tile: a coding agent comes back with its own conversation (that's what
	 * you lost), anything else starts fresh.
	 */
	restartFor(spec: TileSpec): { launch: Launch; cwd: string } {
		const fresh = { launch: this.core.launch(spec), cwd: this.core.resolveCwd(spec.cwd) };
		const st = this.core.tileState<RunState>(spec.id);
		const resume = this.resumeFor(spec, st, st.diedAt ?? this.lastTick() ?? Date.now(), true);
		if (!resume) return fresh;
		const cwd = this.core.remote.enabled ? st.cwd || fresh.cwd : st.cwd && fs.existsSync(st.cwd) ? st.cwd : fresh.cwd;
		this.core.setTileState(spec.id, { agentAt: Date.now(), diedAt: undefined });
		return { launch: this.launchWithCommand(resume), cwd };
	}

	/**
	 * Before killing/restarting a tile, inspect the live or dead pane (and its scrollback) so we
	 * capture any Codex/Claude session ID that started since the last keeper tick (or over Remote SSH).
	 */
	async prepareRelaunch(spec: TileSpec): Promise<{ launch: Launch; cwd: string }> {
		const pane = this.core.hub.getPane(spec.id);
		if (pane) {
			const live = await this.inspect(spec.id).catch(() => null);
			if (live?.agent) {
				this.core.setTileState(spec.id, {
					agent: live.agent,
					agentAt: Date.now(),
					cwd: live.cwd || undefined,
				});
			}
		}
		return this.restartFor(spec);
	}

	/** When the keeper last looked at the tiles (in this or the previous Obsidian session). */
	lastTick(): number {
		return this.core.lastKeeperTick();
	}

	/** What a tile runs right now: its folder and coding agent (looked up fresh, not from the last tick). */
	async inspect(tileId: string): Promise<{ cwd: string; agent: RunState["agent"] | null } | null> {
		if (this.core.isRemote()) {
			const rows = await this.core.hub.listPaneInfo();
			const r = rows.find((x) => x.tileId === tileId);
			if (!r) return null;
			let a: Found | null = null;
			if (!r.dead) {
				const raw = await this.core.hub.inspectRemote(r.panePid).catch(() => null);
				if (raw) {
					const tree = parseProcessTree(raw.psLines);
					a = findRemoteAgent(r.panePid, tree, raw.claudeSessions, raw.codexOpenFiles);
				}
			}
			if (!a) {
				const screen = await this.core.hub.capturePlain(r.paneId, 60).catch(() => "");
				const fromScreen = agentFromScreen(screen);
				if (fromScreen) a = { ...fromScreen, pid: r.panePid };
			}
			return { cwd: r.cwd, agent: a && { kind: a.kind, sessionId: a.sessionId } };
		}
		const [rows, tree] = await Promise.all([this.core.hub.listPaneInfo(), processTree()]);
		const r = rows.find((x) => x.tileId === tileId);
		if (!r) return null;
		let a = r.dead ? null : await findAgent(r.panePid, tree);
		if (!a) {
			const screen = await this.core.hub.capturePlain(r.paneId, 60).catch(() => "");
			const fromScreen = agentFromScreen(screen);
			if (fromScreen) a = { ...fromScreen, pid: r.panePid };
		}
		return { cwd: r.cwd, agent: a && { kind: a.kind, sessionId: a.sessionId } };
	}

	/** On startup, or after the tmux server died: bring back every tile that was running, without waiting for its canvas. */
	async restoreAll(why = "after restart") {
		if (this.core.remote.enabled) return;
		const end = this.lastTick(); // read before any tick of this session overwrites it
		const files = this.core.app.vault.getFiles().filter((f) => f.extension === "term");
		const wanted: TileSpec[] = [];
		for (const f of files) {
			const spec = await this.core.readSpec(f);
			// a command that changed through a sync since it last ran here waits for Start (core.trust)
			if (spec && wasRunningAtEnd(this.core.tileState<RunState>(spec.id), end) && this.core.isTrusted(spec)) wanted.push(spec);
		}
		if (!wanted.length || !this.core.tmuxAvailable()) return;
		await this.core.hub.ensureConnected();
		await this.core.hub.refreshPanes();
		let n = 0;
		for (const spec of wanted) {
			if (this.core.hub.getPane(spec.id)) continue; // still alive (Obsidian restart only)
			const resuming = agentToResume(this.core.tileState<RunState>(spec.id), end);
			const { launch, cwd } = this.launchFor(spec, end);
			await this.core.hub.ensureWindow(spec.id, launch, cwd, 120, 36).catch((e) => console.warn("[vivarium] restore", e));
			// Running again. A resumed agent counts as running from now on, so if this restore is cut
			// short before the agent is up (another logout, a crash), the next one still resumes it.
			this.core.setTileState(spec.id, resuming ? { running: true, diedAt: undefined, agentAt: Date.now() } : { running: true, diedAt: undefined });
			n++;
		}
		if (n) this.core.notice(`restored ${n} program${n === 1 ? "" : "s"} ${why}`);
	}
}

/** `t` is at most ENDED_WITH_SESSION_MS before `end` (both known). */
const nearEnd = (t: number | undefined, end: number) => !!t && !!end && end - t <= ENDED_WITH_SESSION_MS;

/**
 * Should the tile come back after a restart? If it was running, or its program ended in the last
 * moments before the end (logout / shutdown killed it, not you).
 */
export function wasRunningAtEnd(st: Partial<RunState>, end: number): boolean {
	return !!st.running || nearEnd(st.diedAt, end);
}

/**
 * Should the tile's last agent conversation be resumed? If the agent was in the foreground, or was
 * still running shortly before `end` (it was killed a moment before its shell or the pane).
 * An agent you quit earlier, leaving a shell, isn't brought back.
 */
export function agentToResume(st: Partial<RunState>, end: number): boolean {
	return validAgent(st) && (st.fg === "agent" || nearEnd(st.agentAt, end));
}

type ProcEntry = { ppid: number; comm: string; args: string };
type Tree = Map<number, ProcEntry>;

function parseProcessTree(lines: string[]): Tree {
	const t: Tree = new Map();
	for (const line of lines) {
		const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (!m) continue;
		const args = m[3].trim();
		const first = args.split(/\s+/)[0] ?? "";
		const comm = path.posix.basename(first.replace(/^-/, ""));
		t.set(+m[1], { ppid: +m[2], comm, args });
	}
	return t;
}

function processTree(): Promise<Tree> {
	return new Promise((resolve) => {
		execFile("ps", ["-A", "-o", "pid=,ppid=,args="], { maxBuffer: 8 << 20 }, (err, out) => {
			resolve(err ? new Map() : parseProcessTree(out.split("\n")));
		});
	});
}

/**
 * The command that reopens this tile's conversation, keeping the tile's own flags (model etc.).
 * With `fork`, a copy of it that continues separately (optionally with a first prompt).
 */
export function resumeCommand(own: string, agent: NonNullable<RunState["agent"]>, fork = false, prompt = ""): string | null {
	const p = prompt.trim() ? " " + q(prompt.trim()) : "";
	if (agent.kind === "claude") {
		const base = own.startsWith("claude") ? own.replace(/\s+(--resume|-r|--continue|-c|--fork-session)(\s+[\w-]{8,})?/g, "") : "claude";
		return `${base} --resume ${agent.sessionId}${fork ? " --fork-session" : ""}${p}`;
	}
	if (agent.kind === "codex") {
		// `codex resume|fork <id> [flags]`. Only carry over plain flags: a prompt or another
		// subcommand in the tile's command must not end up as part of it.
		const [bin, ...rest] = own.split(/\s+/).filter(Boolean);
		const flags = bin && path.basename(bin) === "codex" && rest.every((t) => t.startsWith("-")) ? rest : [];
		return ["codex", fork ? "fork" : "resume", agent.sessionId, ...flags].join(" ") + p;
	}
	return null;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Files a running Codex holds open that name its thread (= session): the transcript it appends to
 *  (sessions/YYYY/MM/DD/rollout-<time>-<thread>[_<rollout>].jsonl), and its writer lock. */
const CODEX_OPEN_FILE = [
	new RegExp(`/rollout-.*-(${UUID})(?:_${UUID})?\\.jsonl$`, "i"),
	new RegExp(`/thread-writer-locks/(${UUID})\\.lock$`, "i"),
	new RegExp(`/\\.codex/sessions/.*(${UUID}).*\\.jsonl$`, "i"),
];

const CODEX_ARGS_RE = new RegExp(`\\bcodex(?:\\S*)\\s+resume\\s+(${UUID})\\b`, "i");
const CLAUDE_ARGS_RE = /\bclaude(?:\S*)\s+(?:.*?\s)?(?:--resume|-r)\s+([\w-]{8,})\b/i;
const CODEX_SCREEN_RE = new RegExp(`codex\\s+resume\\s+(${UUID})`, "gi");
const CLAUDE_SCREEN_RE = new RegExp(`claude\\s+(?:--resume|-r)\\s+(${UUID}|[\\w-]{12,})`, "gi");

/** Extract a session ID directly from a process's command line (e.g. `codex resume <uuid>`). */
export function agentFromArgs(args: string): NonNullable<RunState["agent"]> | null {
	const cm = CODEX_ARGS_RE.exec(args);
	if (cm) return { kind: "codex", sessionId: cm[1].toLowerCase() };
	if (!/--fork-session\b/.test(args)) {
		const cl = CLAUDE_ARGS_RE.exec(args);
		if (cl) return { kind: "claude", sessionId: cl[1] };
	}
	return null;
}

/** Extract the most recent resume hint printed in a pane's scrollback (e.g. when Codex/Claude exits). */
export function agentFromScreen(screen: string): NonNullable<RunState["agent"]> | null {
	if (!screen) return null;
	let lastCodex: string | null = null;
	for (const m of screen.matchAll(CODEX_SCREEN_RE)) lastCodex = m[1].toLowerCase();
	if (lastCodex) return { kind: "codex", sessionId: lastCodex };
	let lastClaude: string | null = null;
	for (const m of screen.matchAll(CLAUDE_SCREEN_RE)) lastClaude = m[1];
	if (lastClaude) return { kind: "claude", sessionId: lastClaude };
	return null;
}

function matchesAgent(p: ProcEntry | undefined, kind: "codex" | "claude"): boolean {
	if (!p) return false;
	const c = p.comm.toLowerCase();
	if (c === kind || c.startsWith(`${kind}-`)) return true;
	const tokens = p.args.split(/\s+/).slice(0, 3);
	return tokens.some((tok) => {
		const b = path.posix.basename(tok).toLowerCase();
		return b === kind || b.startsWith(`${kind}-`);
	});
}

/**
 * The coding agent running below this pane's shell, and its session:
 *   - Command-line args (`codex resume <uuid>`, `claude --resume <id>`): instant, even before files open.
 *   - Claude Code writes ~/.claude/sessions/<pid>.json.
 *   - Codex keeps its transcript (or lock) open while running, so we inspect open files for any
 *     descendant process running codex (including native binaries like `codex-tui` or `node .../codex`).
 */
type Found = NonNullable<RunState["agent"]> & { pid: number };

/** `pid` is `rootPid` or one of its descendants. */
function isBelow(pid: number, rootPid: number, tree: Tree): boolean {
	for (let p: number | undefined = pid, guard = 0; p && guard < 200; guard++) {
		if (p === rootPid) return true;
		p = tree.get(p)?.ppid;
	}
	return false;
}

/** A process of kind `codex` or `claude` below this pane, if any. */
function agentBelow(kind: "codex" | "claude", rootPid: number, tree: Tree): number | null {
	for (const [pid, p] of tree) if (pid !== rootPid && matchesAgent(p, kind) && isBelow(pid, rootPid, tree)) return pid;
	return null;
}

function findRemoteAgent(
	rootPid: number,
	tree: Tree,
	claudeSessions: Map<number, string>,
	codexOpenFiles: Map<number, string[]>,
): Found | null {
	const children = new Map<number, number[]>();
	for (const [pid, p] of tree) (children.get(p.ppid) ?? children.set(p.ppid, []).get(p.ppid)!).push(pid);
	const codex: number[] = [];
	const stack = [rootPid];
	let fromArgs: Found | null = null;
	for (let guard = 0; stack.length && guard < 500; guard++) {
		const pid = stack.pop()!;
		if (pid !== rootPid) {
			const sid = claudeSessions.get(pid);
			if (sid) return { kind: "claude", sessionId: sid, pid };
			const entry = tree.get(pid);
			if (!fromArgs && entry) {
				const a = agentFromArgs(entry.args);
				if (a) fromArgs = { ...a, pid };
			}
			if (matchesAgent(entry, "codex")) codex.push(pid);
		}
		stack.push(...(children.get(pid) ?? []));
	}
	for (const pid of codex) {
		const files = codexOpenFiles.get(pid) ?? [];
		for (const re of CODEX_OPEN_FILE) {
			for (const f of files) {
				const m = re.exec(f);
				if (m) return { kind: "codex", sessionId: m[1].toLowerCase(), pid };
			}
		}
	}
	return fromArgs;
}

async function findAgent(rootPid: number, tree: Tree): Promise<Found | null> {
	const children = new Map<number, number[]>();
	for (const [pid, p] of tree) (children.get(p.ppid) ?? children.set(p.ppid, []).get(p.ppid)!).push(pid);
	const dir = path.join(os.homedir(), ".claude", "sessions");
	const codex: number[] = [];
	const stack = [rootPid];
	let fromArgs: Found | null = null;
	for (let guard = 0; stack.length && guard < 500; guard++) {
		const pid = stack.pop()!;
		if (pid !== rootPid) {
			try {
				const d = JSON.parse(fs.readFileSync(path.join(dir, `${pid}.json`), "utf8")) as { sessionId?: unknown } | null;
				if (typeof d?.sessionId === "string" && /^[\w-]{8,}$/.test(d.sessionId)) return { kind: "claude", sessionId: d.sessionId, pid };
			} catch {
				// best effort
			}
			const entry = tree.get(pid);
			if (!fromArgs && entry) {
				const a = agentFromArgs(entry.args);
				if (a) fromArgs = { ...a, pid };
			}
			if (matchesAgent(entry, "codex")) codex.push(pid);
		}
		stack.push(...(children.get(pid) ?? []));
	}
	for (const pid of codex) {
		const files = await openFiles(pid);
		for (const re of CODEX_OPEN_FILE) {
			for (const f of files) {
				const m = re.exec(f);
				if (m) return { kind: "codex", sessionId: m[1].toLowerCase(), pid };
			}
		}
	}
	return fromArgs;
}

/** Paths a process has open (Linux: /proc; macOS: lsof). Empty if we can't tell. */
function openFiles(pid: number): Promise<string[]> {
	if (process.platform === "linux") {
		const fdDir = `/proc/${pid}/fd`;
		try {
			return Promise.resolve(
				fs.readdirSync(fdDir).map((fd) => {
					try {
						return fs.readlinkSync(path.join(fdDir, fd));
					} catch {
						return "";
					}
				}),
			);
		} catch {
			return Promise.resolve([]);
		}
	}
	return new Promise((resolve) => {
		execFile("lsof", ["-n", "-P", "-Fn", "-p", String(pid)], { timeout: 3000, maxBuffer: 4 << 20 }, (_err, out) => {
			resolve(String(out ?? "").split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1)));
		});
	});
}
