import { App, FileSystemAdapter, Notice, normalizePath, TFile } from "obsidian";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { findTmux, RemoteTarget, TmuxHub } from "./tmux";
import { TerminalSurface, themeFromCss } from "./terminal";
import type { SemanticZoom } from "./zoom";
import { SessionKeeper } from "./keeper";
import { BIN_DIR } from "./agents";
import { findSsh, loadRemoteConfig, parsePortForwards, RemoteConfig, saveRemoteConfig, validateSshHost } from "./remote";

export interface Program {
	name: string;
	command: string;
	/** Working directory; empty = settings.defaultCwd. `~` expands to $HOME. */
	cwd: string;
}

export interface VivariumSettings {
	tmuxPath: string;
	socketName: string;
	tileFolder: string;
	defaultCwd: string;
	fontSize: number;
	fontFamily: string;
	scrollback: number;
	restoreLines: number;
	optionIsMeta: boolean;
	keepShellAfterExit: boolean;
	/**
	 * Agent integration (opt-in, see agents.ts): the vivarium CLI in ~/.vivarium/bin (+ a link in
	 * ~/.local/bin) on every tile's PATH, and a skill for coding agents in ~/.agents/skills and
	 * ~/.claude/skills.
	 */
	agentIntegration: boolean;
	/** Whether we've offered the agent integration once (a one-time prompt). */
	agentPromptShown: boolean;
	/** Let Codex run vivarium's read-only/canvas commands outside its sandbox without asking. */
	codexRules: boolean;
	/** Linux: run tmux in its own systemd scope, so programs can outlive your login (see TmuxHub.ownScope). */
	ownScope: boolean;
	/** Save recent terminal output to ~/.vivarium/snapshots so it's shown again after a reboot. */
	snapshots: boolean;
	tileWidth: number;
	tileHeight: number;
	programs: Program[];
}

export const DEFAULT_SETTINGS: VivariumSettings = {
	tmuxPath: "",
	socketName: "vivarium",
	tileFolder: "Vivarium",
	defaultCwd: "",
	fontSize: 13,
	fontFamily: "",
	scrollback: 5000,
	restoreLines: 1000,
	optionIsMeta: false,
	keepShellAfterExit: true,
	agentIntegration: false,
	agentPromptShown: false,
	codexRules: false,
	ownScope: false,
	snapshots: true,
	tileWidth: 640,
	tileHeight: 400,
	programs: [
		{ name: "Shell", command: "", cwd: "" },
		{ name: "Claude Code", command: "claude", cwd: "" },
		// Codex's default full-screen mode keeps its history out of the terminal's scrollback, and
		// the wheel then recalls old prompts. Inline, the tile scrolls through the conversation.
		{ name: "Codex", command: "codex --no-alt-screen", cwd: "" },
		{ name: "htop", command: "htop", cwd: "" },
	],
};

/** Contents of a `.term` file. The file is the tile's identity; tmux holds its live state. */
/**
 * What a tile id may look like. Vivarium generates them (`t…`, `b…`), but tile files come from the
 * vault (git, sync), and the id ends up in tmux window names, shell commands and file names.
 */
export const TILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface TileSpec {
	version: 1;
	id: string;
	title: string;
	command: string;
	/** Portable working directory (see portableCwd): "", ".", "sub/dir", "~/…" or absolute. */
	cwd: string;
}

export const TILE_EXT = "term";
/** tmux dying twice within this long means restoring is part of the problem: stop doing it. */
const RESTORE_LOOP_MS = 5 * 60_000;

export interface Launch {
	/** Process tmux runs in the pane. */
	command: string;
	/** Text typed into that process once started (then Enter), or null. */
	typeIn: string | null;
	/** In remote SSH mode, resolved by TmuxHub after connect using the host's $SHELL. */
	remoteShell?: { command: string; keepShell: boolean };
}

export class VivariumCore {
	hub: TmuxHub;
	/** Per-device Remote SSH configuration (stored in localStorage, never in vault/data.json). */
	remote: RemoteConfig;
	readonly sizeOwners = new Map<string, TerminalSurface>();
	private surfaces = new Set<TerminalSurface>();
	private cachedTheme: ReturnType<typeof themeFromCss> | null = null;

	zoom: SemanticZoom | null = null;
	/** Control server's local unix socket path, remembered across hub rebuilds. */
	controlSocket = "";
	onHubStateChanged: () => void = () => {};
	/** When the tmux server was found replaced (see makeHub). */
	private serverRestarts: number[] = [];
	/** Remembers what tiles run, so a reboot/crash can restore them (see keeper.ts). */
	readonly keeper = new SessionKeeper(this);

	constructor(public app: App, public settings: VivariumSettings, private pluginDir: string) {
		this.remote = loadRemoteConfig(app);
		this.hub = this.makeHub();
	}

	isRemote(): boolean {
		return this.remote.enabled && validateSshHost(this.remote.host) !== null;
	}

	remoteHost(): string {
		return validateSshHost(this.remote.host) ?? "";
	}

	/** Persist per-device remote SSH config (localStorage only) and optionally switch/reconnect the hub. */
	applyRemoteConfig(next: RemoteConfig, reconnect = false): void {
		this.remote = { ...next };
		saveRemoteConfig(this.app, this.remote);
		if (!reconnect) return;
		this.keeper.stop();
		this.sizeOwners.clear();
		this.hub.dispose();
		this.hub = this.makeHub();
		this.onHubStateChanged();
		// Detach existing surfaces from the old hub, then connect to the new one so live panes reattach.
		this.surfaces.forEach((s) => s.onPanesChanged());
		if (!this.remote.enabled) {
			this.keeper.start();
		}
		if (this.tmuxAvailable()) {
			void this.hub
				.ensureConnected()
				.then(() => {
					if (this.hub.remoteControlSkipped) {
						this.notice(`control socket already exists on ${this.remoteHost()} (host Obsidian may be running), so reverse socket forwarding was skipped`);
					}
					return this.hub.refreshPanes();
				})
				.catch((e) => {
					console.warn("[vivarium] connect failed", e);
				});
		}
	}

	private makeHub(): TmuxHub {
		const socket = this.settings.socketName || "vivarium";
		let hub: TmuxHub;
		if (this.remote.enabled) {
			const sshPath = findSsh(this.remote.sshPath) ?? "ssh";
			const host = validateSshHost(this.remote.host) ?? "";
			const target: RemoteTarget = {
				sshPath,
				host,
				tmuxPath: this.remote.tmuxPath.trim(),
				remoteVaultPath: this.remote.vaultPath.trim(),
				forwardControlSocket: this.remote.forwardControlSocket,
				forwardPorts: parsePortForwards(this.remote.forwardPorts),
				historyLimit: this.settings.restoreLines,
			};
			// Host safety: do not write tmux.conf into the mounted vault, do not inject local PATH,
			// and do not run local systemd-run or auto-restore host sessions from laptop state.
			hub = new TmuxHub("tmux", socket, "", target);
			hub.onServerRestarted = () => {
				this.notice(`remote tmux server on ${host || "host"} restarted; press Restart on the tiles you need.`);
			};
			hub.pathPrefix = "";
			hub.ownScope = false;
		} else {
			const tmux = findTmux(this.settings.tmuxPath);
			const conf = this.writeTmuxConf();
			hub = new TmuxHub(tmux ?? "tmux", socket, conf);
			// The tmux server died (crash, OOM, killed) and took every program with it: bring back what
			// was running, agents with their own conversation, as after a reboot.
			// If it dies again soon after a restore (e.g. out of memory, and the restore made it worse),
			// stop restoring: otherwise every tile restarts over and over.
			hub.onServerRestarted = () => {
				const now = Date.now();
				this.serverRestarts = this.serverRestarts.filter((t) => now - t < RESTORE_LOOP_MS);
				this.serverRestarts.push(now);
				if (this.serverRestarts.length > 1) {
					this.notice("tmux stopped again soon after restoring your programs, so they weren't restored this time. Press Restart on the tiles you need, one at a time.");
					return;
				}
				this.keeper.restoreAll("after tmux stopped unexpectedly").catch((e) => console.warn("[vivarium] restore", e));
			};
			hub.pathPrefix = this.settings.agentIntegration ? BIN_DIR : ""; // the vivarium CLI, for programs and agents in tiles
			hub.ownScope = process.platform === "linux" && this.settings.ownScope;
		}
		hub.onPanesChanged = () => this.surfaces.forEach((s) => s.onPanesChanged());
		hub.onStateChanged = () => this.onHubStateChanged();
		hub.vaultName = this.app.vault.getName();
		hub.controlSocket = this.controlSocket;
		return hub;
	}

	tmuxAvailable(): boolean {
		if (this.remote.enabled) {
			return findSsh(this.remote.sshPath) !== null && validateSshHost(this.remote.host) !== null;
		}
		return findTmux(this.settings.tmuxPath) !== null;
	}

	backendUnavailableMessage(): string {
		if (this.remote.enabled) {
			if (!findSsh(this.remote.sshPath)) return "ssh not found. Check its path in Settings → Vivarium → Remote SSH.";
			return "Remote SSH mode is enabled, but the SSH host is empty or invalid. Check Settings → Vivarium → Remote SSH.";
		}
		return "tmux not found. Install it (brew install tmux) or set its path in Vivarium settings.";
	}

	private writeTmuxConf(): string {
		const conf = path.join(this.pluginDir, "tmux.conf");
		const body = [
			"# Written by the Vivarium plugin; regenerated on load.",
			"set -g status off",
			`set -g history-limit ${Math.max(this.settings.restoreLines, 20000)}`,
			"set -g default-terminal xterm-256color",
			"set -g remain-on-exit on",
			"set -g allow-rename off",
			"set -g automatic-rename off",
			"set -g escape-time 0",
			"set -g focus-events on",
			// No global `window-size manual` here: tmux 3.6 crashes on start with it. Each tile's window
			// is set to manual on its own instead (see TmuxHub.createWindow).
			"set-environment -g COLORTERM truecolor",
			"set-environment -g TERM_PROGRAM vivarium",
			"",
		].join("\n");
		try {
			fs.mkdirSync(this.pluginDir, { recursive: true });
			fs.writeFileSync(conf, body);
		} catch (e) {
			console.warn("[vivarium] could not write tmux.conf", e);
		}
		return conf;
	}

	registerSurface(s: TerminalSurface): () => void {
		this.surfaces.add(s);
		return () => this.surfaces.delete(s);
	}

	surfacesFor(tileId: string): TerminalSurface[] {
		return [...this.surfaces].filter((s) => s.tileId === tileId);
	}

	theme() {
		return (this.cachedTheme ??= themeFromCss(activeDocument.body));
	}

	fontFamily(): string {
		if (this.settings.fontFamily) return this.settings.fontFamily;
		const mono = getComputedStyle(activeDocument.body).getPropertyValue("--font-monospace").trim();
		return mono || "Menlo, Monaco, 'Courier New', monospace";
	}

	onAppearanceChanged() {
		this.cachedTheme = null;
		this.surfaces.forEach((s) => s.applyAppearance());
	}

	vaultPath(): string {
		const a = this.app.vault.adapter;
		return a instanceof FileSystemAdapter ? a.getBasePath() : (process.env.HOME ?? "/");
	}

	/**
	 * How a working directory is stored in a tile file: portable, so a committed vault works on
	 * another machine. "" = the default (settings / vault), "." or "sub/dir" = inside the vault,
	 * "~/…" = inside your home folder, anything else stays absolute.
	 */
	portableCwd(cwd: string): string {
		if (!cwd.trim()) return "";
		if (this.remote.enabled) {
			const trimmed = cwd.trim();
			if (trimmed === "~" || trimmed.startsWith("~/")) return trimmed;
			const abs = path.posix.resolve(this.resolveCwd(trimmed));
			const vault = this.remote.vaultPath.trim() ? path.posix.resolve(this.remote.vaultPath.trim()) : null;
			const home = this.hub.remoteHome ? path.posix.resolve(this.hub.remoteHome) : null;
			if (vault && abs === vault) return ".";
			if (vault && abs.startsWith(vault + "/")) return path.posix.relative(vault, abs);
			if (home && abs === home) return "~";
			if (home && abs.startsWith(home + "/")) return "~/" + path.posix.relative(home, abs);
			return abs;
		}
		const abs = path.resolve(this.resolveCwd(cwd));
		const vault = path.resolve(this.vaultPath());
		const home = process.env.HOME ? path.resolve(process.env.HOME) : null;
		if (abs === vault) return ".";
		if (abs.startsWith(vault + path.sep)) return path.relative(vault, abs);
		if (home && abs === home) return "~";
		if (home && abs.startsWith(home + path.sep)) return "~/" + path.relative(home, abs);
		return abs;
	}

	// ---- which tiles may start on this device ----
	// A tile file is a command. Files can arrive by git pull or sync, so opening a canvas must not
	// run a command this device never agreed to: a tile runs by itself only if it was created here,
	// or you pressed Start once for exactly this command and folder (a changed command asks again).
	// Kept per device, never in the vault.
	private trusted: Record<string, string> | null = null;
	/** Until the first-run migration finishes, everything already in the vault counts as yours. */
	private trustMigrating = false;

	private trustKey(spec: TileSpec): string {
		return `${spec.command.trim()}\n${spec.cwd}`;
	}

	initTrust() {
		this.trusted = (this.app.loadLocalStorage("vivarium-trusted") as Record<string, string> | null) ?? null;
		if (this.trusted) return;
		this.trusted = {};
		// Upgrading from a version before this feature, on a device that already ran tiles: those were
		// running unasked before, keep that. A fresh install trusts nothing it finds in the vault.
		if (this.app.loadLocalStorage("vivarium-tile-state") === null) {
			this.app.saveLocalStorage("vivarium-trusted", this.trusted);
			return;
		}
		this.trustMigrating = true;
		this.app.workspace.onLayoutReady(async () => {
			for (const f of this.app.vault.getFiles().filter((x) => x.extension === TILE_EXT)) {
				const spec = await this.readSpec(f);
				if (spec) this.trust(spec);
			}
			this.trustMigrating = false;
			this.app.saveLocalStorage("vivarium-trusted", this.trusted);
		});
	}

	isTrusted(spec: TileSpec): boolean {
		if (this.trustMigrating) {
			this.trust(spec);
			return true;
		}
		return this.trusted?.[spec.id] === this.trustKey(spec);
	}

	trust(spec: TileSpec) {
		this.trusted ??= {};
		this.trusted[spec.id] = this.trustKey(spec);
		if (!this.trustMigrating) this.app.saveLocalStorage("vivarium-trusted", this.trusted);
	}

	// ---- per-device tile state (never in the vault: no git churn, nothing machine-specific synced) ----
	// Persisted both in Obsidian's localStorage and ~/.vivarium/state/<vault>.json (mode 0600) so
	// agent session IDs survive vault re-opens / localStorage resets and can be read over Remote SSH.
	private stateCache: Record<string, Record<string, unknown>> | null = null;
	private stateTimer: number | null = null;
	private diskLastTick = 0;

	private stateFilePath(): string {
		const vault = this.app.vault.getName().replace(/[^\w.-]+/g, "_");
		return path.join(os.homedir(), ".vivarium", "state", `${vault}.json`);
	}

	private ensureStateCache(): Record<string, Record<string, unknown>> {
		if (this.stateCache) return this.stateCache;
		const local = (this.app.loadLocalStorage("vivarium-tile-state") as Record<string, Record<string, unknown>> | null) ?? {};
		const merged: Record<string, Record<string, unknown>> = { ...local };
		try {
			const raw = JSON.parse(fs.readFileSync(this.stateFilePath(), "utf8")) as {
				lastTick?: unknown;
				tiles?: Record<string, Record<string, unknown>>;
			} | null;
			if (typeof raw?.lastTick === "number" && Number.isFinite(raw.lastTick)) this.diskLastTick = raw.lastTick;
			if (raw?.tiles && typeof raw.tiles === "object") {
				for (const [id, diskTile] of Object.entries(raw.tiles)) {
					const cur = merged[id];
					if (!cur) {
						merged[id] = diskTile;
					} else if (!cur.agent && diskTile.agent) {
						merged[id] = { ...cur, agent: diskTile.agent, agentAt: diskTile.agentAt };
					}
				}
			}
		} catch {
			// best effort: file doesn't exist yet
		}
		this.stateCache = merged;
		return merged;
	}

	private flushTileState() {
		if (this.remote.enabled || !this.stateCache) return;
		this.app.saveLocalStorage("vivarium-tile-state", this.stateCache);
		try {
			const file = this.stateFilePath();
			fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
			const tmp = `${file}.${process.pid}.tmp`;
			const lastTick = Math.max(this.diskLastTick, Number(this.app.loadLocalStorage("vivarium-keeper-last-tick")) || 0);
			fs.writeFileSync(tmp, JSON.stringify({ lastTick, tiles: this.stateCache }), { mode: 0o600 });
			fs.renameSync(tmp, file);
		} catch {
			// best effort
		}
	}

	/** Read last keeper tick (localStorage or ~/.vivarium/state/<vault>.json). */
	lastKeeperTick(): number {
		if (this.remote.enabled) return this.hub.remoteLastTick;
		this.ensureStateCache();
		const local = Number(this.app.loadLocalStorage("vivarium-keeper-last-tick")) || 0;
		return Math.max(local, this.diskLastTick);
	}

	saveLastKeeperTick(ts: number) {
		if (this.remote.enabled) return;
		this.diskLastTick = ts;
		this.app.saveLocalStorage("vivarium-keeper-last-tick", ts);
		if (this.stateTimer === null && this.stateCache) {
			this.stateTimer = window.setTimeout(() => {
				this.stateTimer = null;
				this.flushTileState();
			}, 1000);
		}
	}

	tileState<T = Record<string, unknown>>(id: string): Partial<T> {
		if (this.remote.enabled) {
			return (this.hub.remoteTileStates[id] ?? {}) as Partial<T>;
		}
		return (this.ensureStateCache()[id] ?? {}) as Partial<T>;
	}

	setTileState(id: string, patch: Record<string, unknown> | null) {
		if (this.remote.enabled) {
			// In Remote SSH mode, keep updates strictly in memory (never overwrite laptop or host disk state).
			if (patch === null) delete this.hub.remoteTileStates[id];
			else this.hub.remoteTileStates[id] = { ...this.hub.remoteTileStates[id], ...patch };
			return;
		}
		const cache = this.ensureStateCache();
		if (patch === null) delete cache[id];
		else cache[id] = { ...cache[id], ...patch };
		if (this.stateTimer !== null) window.clearTimeout(this.stateTimer);
		this.stateTimer = window.setTimeout(() => {
			this.stateTimer = null;
			this.flushTileState();
		}, 500);
	}

	resolveCwd(cwd: string): string {
		if (this.remote.enabled) {
			const remoteVault = this.remote.vaultPath.trim();
			const remoteHome = this.hub.remoteHome;
			let c = (cwd || this.settings.defaultCwd || remoteVault || "~").trim();
			if (c === "~") return remoteHome || "~";
			if (c.startsWith("~/")) return remoteHome ? path.posix.join(remoteHome, c.slice(2)) : c;
			if (!path.posix.isAbsolute(c)) {
				const base = remoteVault || remoteHome || "~";
				if (base === "~") return c === "." ? "~" : `~/${c}`;
				return path.posix.join(base, c);
			}
			return c;
		}
		let c = cwd || this.settings.defaultCwd || this.vaultPath();
		if (c.startsWith("~")) c = path.join(process.env.HOME ?? "/", c.slice(1));
		if (!path.isAbsolute(c)) c = path.join(this.vaultPath(), c);
		return c;
	}

	/**
	 * How tmux starts a tile. With "keep shell" on, we start your login shell and *type* the
	 * command into it, exactly as if you had: Ctrl+C returns to a prompt, ↑ re-runs it, and PATH,
	 * aliases and functions match your normal terminal. Otherwise the program is the pane's
	 * process and the tile shows "exited" when it ends.
	 */
	launch(spec: TileSpec): Launch {
		const cmd = spec.command.trim();
		if (this.remote.enabled) {
			return { command: "", typeIn: null, remoteShell: { command: cmd, keepShell: this.settings.keepShellAfterExit } };
		}
		const shell = process.env.SHELL || "/bin/zsh";
		if (!cmd) return { command: `${shell} -l`, typeIn: null };
		if (this.settings.keepShellAfterExit) return { command: `${shell} -l`, typeIn: cmd };
		const q = (s: string) => "'" + s.replace(/'/g, `'\\''`) + "'";
		return { command: `${shell} -lic ${q(cmd)}`, typeIn: null };
	}

	async readSpec(file: TFile): Promise<TileSpec | null> {
		try {
			const raw = JSON.parse(await this.app.vault.cachedRead(file)) as Partial<TileSpec> | null;
			if (!raw || typeof raw.id !== "string" || !TILE_ID.test(raw.id)) return null;
			return { version: 1, id: raw.id, title: raw.title ?? file.basename, command: raw.command ?? "", cwd: raw.cwd ?? "" };
		} catch {
			return null;
		}
	}

	/** Create a new `.term` file for a program. */
	async createTileFile(program: Program): Promise<TFile> {
		const id = "t" + Math.random().toString(36).slice(2, 9);
		const folder = normalizePath(this.settings.tileFolder || "Vivarium");
		if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder).catch(() => {});
		const base = (program.name || "Program").replace(/[\\/:*?"<>|#^[\]]/g, "-").trim() || "Program";
		let p = normalizePath(`${folder}/${base}.${TILE_EXT}`);
		for (let i = 2; this.app.vault.getAbstractFileByPath(p); i++) p = normalizePath(`${folder}/${base} ${i}.${TILE_EXT}`);
		const spec: TileSpec = { version: 1, id, title: program.name, command: program.command, cwd: this.portableCwd(program.cwd) };
		this.trust(spec); // made here: may run here
		return this.app.vault.create(p, JSON.stringify(spec, null, 2) + "\n");
	}

	async killTile(spec: TileSpec) {
		await this.stopTile(spec.id);
	}

	/** Stop every tile's program, as "Stop program" does: nothing comes back until you press Start. */
	async stopAll() {
		await this.hub.ensureConnected().catch(() => {});
		await this.hub.refreshPanes().catch(() => {});
		for (const p of this.hub.allPanes()) await this.stopTile(p.tileId);
		this.notice("stopped all programs");
	}

	/** Stop a tile's program on purpose: it also won't be restored after a restart. */
	async stopTile(tileId: string) {
		this.keeper.forget(tileId);
		await this.hub.killWindow(tileId);
	}

	notice(msg: string) {
		new Notice(`Vivarium: ${msg}`);
	}

	/** Create a `.web` tile file for a page. */
	async createWebFile(url: string, title?: string): Promise<TFile> {
		const id = "b" + Math.random().toString(36).slice(2, 9);
		const folder = normalizePath(this.settings.tileFolder || "Vivarium");
		if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder).catch(() => {});
		let host = title || url;
		try {
			const u = new URL(url);
			// local files: their name; web: the host (github.com, localhost:3000)
			host = title || (u.protocol === "file:" ? decodeURIComponent(u.pathname.split("/").pop() || "file") : u.host) || url;
		} catch {
			// best effort
		}
		const base = host.replace(/[\\/:*?"<>|#^[\]]/g, "-").trim().slice(0, 60) || "Web";
		let p = normalizePath(`${folder}/${base}.web`);
		for (let i = 2; this.app.vault.getAbstractFileByPath(p); i++) p = normalizePath(`${folder}/${base} ${i}.web`);
		return this.app.vault.create(p, JSON.stringify({ version: 1, id, kind: "web", title: base, url }, null, 2) + "\n");
	}

	dispose() {
		this.keeper.stop();
		if (this.stateTimer !== null) {
			window.clearTimeout(this.stateTimer);
			this.stateTimer = null;
			this.flushTileState();
		}
		this.hub.dispose();
	}
}
