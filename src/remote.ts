/**
 * Remote SSH mode configuration and helpers.
 *
 * Host-safety invariants:
 *  - Remote configuration is stored strictly in Obsidian's per-device localStorage (never in
 *    data.json or anywhere inside the vault), so mounting or syncing a vault cannot affect the
 *    host machine.
 *  - Host probing is strictly read-only: it never creates, modifies or removes files or processes.
 *  - Reverse socket forwarding is opt-in and only binds if the remote socket path does not exist,
 *    so a running Obsidian instance on the host can never be disrupted.
 */
import { App } from "obsidian";
import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface RemoteConfig {
	/** Connect to a remote machine's tmux server over SSH instead of running locally. */
	enabled: boolean;
	/** SSH host alias (from ~/.ssh/config) or user@host. */
	host: string;
	/** Absolute path of this vault on the remote host (e.g. /home/you/vault). */
	vaultPath: string;
	/** Path to tmux on the remote host (empty = auto-detect on host). */
	tmuxPath: string;
	/** Path to local ssh binary (empty = auto-detect). */
	sshPath: string;
	/**
	 * Reverse-forward this device's control socket so agents on the host can arrange this canvas
	 * (`vivarium add`, `note`, `fork`). Skipped automatically if the host's socket already exists.
	 */
	forwardControlSocket: boolean;
	/** Comma-separated localhost ports to forward from the host (e.g. "3000, 5173" or "8080:3000"). */
	forwardPorts: string;
}

export interface PortForward {
	local: number;
	remote: number;
}

export interface RemoteProbeResult {
	home: string;
	shell: string;
	tmux: string;
	sessionExists: boolean;
	serverPid: string;
	windowCount: number;
	/** Whether the host's control socket path already exists (if checked). */
	sockExists: boolean;
	/** Whether ~/.vivarium already exists on the host. */
	vivariumDirExists: boolean;
}

export const DEFAULT_REMOTE_CONFIG: RemoteConfig = {
	enabled: false,
	host: "",
	vaultPath: "",
	tmuxPath: "",
	sshPath: "",
	forwardControlSocket: false,
	forwardPorts: "",
};

const REMOTE_STORAGE_KEY = "vivarium-remote";

export function loadRemoteConfig(app: App): RemoteConfig {
	const raw = app.loadLocalStorage(REMOTE_STORAGE_KEY) as Partial<RemoteConfig> | null;
	if (!raw || typeof raw !== "object") return { ...DEFAULT_REMOTE_CONFIG };
	return {
		enabled: Boolean(raw.enabled),
		host: typeof raw.host === "string" ? raw.host : "",
		vaultPath: typeof raw.vaultPath === "string" ? raw.vaultPath : "",
		tmuxPath: typeof raw.tmuxPath === "string" ? raw.tmuxPath : "",
		sshPath: typeof raw.sshPath === "string" ? raw.sshPath : "",
		forwardControlSocket: Boolean(raw.forwardControlSocket),
		forwardPorts: typeof raw.forwardPorts === "string" ? raw.forwardPorts : "",
	};
}

export function saveRemoteConfig(app: App, cfg: RemoteConfig): void {
	app.saveLocalStorage(REMOTE_STORAGE_KEY, cfg);
}

export function findSsh(configured: string): string | null {
	const candidates = [configured.trim(), "/usr/bin/ssh", "/opt/homebrew/bin/ssh", "/usr/local/bin/ssh"];
	for (const c of candidates) if (c && fs.existsSync(c)) return c;
	return null;
}

/** Validate an SSH host target: no leading `-`, no whitespace or shell metacharacters. */
export function validateSshHost(raw: string): string | null {
	const h = raw.trim();
	if (!h || h.startsWith("-") || !/^[A-Za-z0-9._@:[\]+-]+$/.test(h)) return null;
	return h;
}

/** Parse "3000, 5173, 8080:3000" into validated localhost port forwards. */
export function parsePortForwards(raw: string): PortForward[] {
	const out: PortForward[] = [];
	const seenLocal = new Set<number>();
	for (const part of raw.split(/[\s,]+/)) {
		const s = part.trim();
		if (!s) continue;
		const m = /^(\d+)(?::(\d+))?$/.exec(s);
		if (!m) continue;
		const local = parseInt(m[1], 10);
		const remote = m[2] ? parseInt(m[2], 10) : local;
		if (local < 1 || local > 65535 || remote < 1 || remote > 65535) continue;
		if (seenLocal.has(local)) continue;
		seenLocal.add(local);
		out.push({ local, remote });
	}
	return out;
}

/** POSIX single-quote a string for remote shell transport. */
export function shQuote(s: string): string {
	return "'" + s.replace(/'/g, `'\\''`) + "'";
}

/** Deterministic socket file name on a host (matches ControlServer's formula in control.ts). */
export function remoteVaultSocketName(vaultName: string, remoteVaultPath: string): string {
	const cleanVault = remoteVaultPath.replace(/\/+$/, "") || "/";
	const hash = crypto.createHash("sha256").update(cleanVault).digest("hex").slice(0, 8);
	return `${vaultName.replace(/[^\w.-]+/g, "_")}-${hash}.sock`;
}

/** Deterministic full socket path on the remote host. */
export function remoteVaultSocketPath(remoteHome: string, vaultName: string, remoteVaultPath: string): string {
	return path.posix.join(remoteHome, ".vivarium", remoteVaultSocketName(vaultName, remoteVaultPath));
}

/** Short local directory for SSH ControlMaster sockets (stays well under macOS's 104-byte sun_path limit). */
export function sshControlDir(): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	return path.join("/tmp", `vv-ssh-${uid}`);
}

let ctlSeq = 0;
export function makeSshControlPath(): string {
	const dir = sshControlDir();
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		const st = fs.statSync(dir);
		if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
	} catch {
		// best effort
	}
	return path.join(dir, `c-${process.pid}-${++ctlSeq}.sock`);
}

export function sshBaseArgs(ctlSocket?: string | null): string[] {
	const args = [
		"-n",
		"-T",
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=10",
		"-o", "ControlPersist=no",
	];
	if (ctlSocket && fs.existsSync(ctlSocket)) {
		args.push("-S", ctlSocket);
	} else {
		args.push("-o", "ControlMaster=no");
	}
	return args;
}

/**
 * Run a POSIX `/bin/sh` script on the remote host with positional parameters `$1..$N`.
 * The script body must contain no single quotes or backslashes so `sh -c '...'` parses
 * identically regardless of the remote user's login shell (bash, zsh, fish, tcsh).
 */
export function sshRunSh(
	sshPath: string,
	host: string,
	script: string,
	params: string[],
	opts: { ctlSocket?: string | null; timeout?: number } = {},
): Promise<string> {
	const remoteCmd = ["sh", "-c", `'${script}'`, "_", ...params.map(shQuote)].join(" ");
	const args = [...sshBaseArgs(opts.ctlSocket), "--", host, remoteCmd];
	return new Promise((resolve, reject) => {
		execFile(sshPath, args, { timeout: opts.timeout ?? 15_000, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
			if (err) {
				const detail = (stderr || err.message).trim();
				reject(new Error(friendlySshError(detail, host)));
			} else {
				resolve(stdout);
			}
		});
	});
}

export function friendlySshError(raw: string, host: string): string {
	if (/Permission denied/i.test(raw)) {
		return `SSH authentication failed for ${host}. Make sure key-based login works without a prompt (ssh -o BatchMode=yes ${host}).`;
	}
	if (/Host key verification failed/i.test(raw)) {
		return `SSH host key for ${host} is not trusted yet. Run \`ssh ${host}\` once in a terminal to verify it.`;
	}
	if (/Could not resolve hostname|Name or service not known/i.test(raw)) {
		return `Could not resolve SSH host "${host}". Check the hostname or ~/.ssh/config.`;
	}
	if (/Operation timed out|Connection timed out|ETIMEDOUT/i.test(raw)) {
		return `SSH connection to ${host} timed out.`;
	}
	if (/Connection refused/i.test(raw)) {
		return `SSH connection to ${host} was refused.`;
	}
	return raw || `SSH command on ${host} failed`;
}

/**
 * Read-only probe of the remote host.
 * Creates/modifies nothing on the host; gathers $HOME, $SHELL, tmux path, session status,
 * server PID, and whether the host's control socket path already exists.
 */
const PROBE_SCRIPT = [
	'printf "HOME=%s\n" "$HOME";',
	'printf "SHELL=%s\n" "${SHELL:-/bin/sh}";',
	'TMUX_BIN="";',
	'if [ -n "$1" ] && [ -x "$1" ]; then TMUX_BIN="$1"; fi;',
	'if [ -z "$TMUX_BIN" ]; then TMUX_BIN=$(command -v tmux 2>/dev/null || true); fi;',
	'if [ -z "$TMUX_BIN" ]; then for p in /usr/bin/tmux /opt/homebrew/bin/tmux /usr/local/bin/tmux /run/current-system/sw/bin/tmux; do if [ -x "$p" ]; then TMUX_BIN="$p"; break; fi; done; fi;',
	'printf "TMUX=%s\n" "$TMUX_BIN";',
	'if [ -n "$TMUX_BIN" ] && "$TMUX_BIN" -L "$2" has-session -t "$3" 2>/dev/null; then',
	'printf "SESSION=1\n";',
	'printf "PID=%s\n" "$("$TMUX_BIN" -L "$2" display-message -p -t "$3" "#{pid}" 2>/dev/null || true)";',
	'printf "WINS=%s\n" "$("$TMUX_BIN" -L "$2" list-windows -t "$3" -F "#{window_name}" 2>/dev/null | grep -cv "^_hub$" || true)";',
	'else printf "SESSION=0\nPID=\nWINS=0\n"; fi;',
	'if [ -d "$HOME/.vivarium" ]; then printf "VDIR=1\n"; else printf "VDIR=0\n"; fi;',
	'if [ -n "$4" ]; then if [ -e "$HOME/.vivarium/$4" ] || [ -S "$HOME/.vivarium/$4" ]; then printf "SOCK=1\n"; else printf "SOCK=0\n"; fi; else printf "SOCK=0\n"; fi',
].join(" ");

export async function probeRemoteHost(
	sshPath: string,
	host: string,
	socketName: string,
	sessionName: string,
	configuredTmuxPath: string,
	checkSockName = "",
	ctlSocket?: string | null,
): Promise<RemoteProbeResult> {
	const out = await sshRunSh(sshPath, host, PROBE_SCRIPT, [configuredTmuxPath, socketName, sessionName, checkSockName], { ctlSocket });
	const kv = new Map<string, string>();
	for (const line of out.split("\n")) {
		const eq = line.indexOf("=");
		if (eq > 0) kv.set(line.slice(0, eq), line.slice(eq + 1).trim());
	}
	return {
		home: kv.get("HOME") || "",
		shell: kv.get("SHELL") || "/bin/sh",
		tmux: kv.get("TMUX") || "",
		sessionExists: kv.get("SESSION") === "1",
		serverPid: kv.get("PID") || "",
		windowCount: parseInt(kv.get("WINS") || "0", 10) || 0,
		sockExists: kv.get("SOCK") === "1",
		vivariumDirExists: kv.get("VDIR") === "1",
	};
}

/**
 * Read-only read of the host's saved tile session state (~/.vivarium/state/<vault>.json),
 * so Remote SSH can resume a tile's existing Codex/Claude conversation when starting or
 * restarting a closed tile. Touches nothing on the host.
 */
const READ_STATE_SCRIPT = 'f="$HOME/.vivarium/state/$1.json"; [ -r "$f" ] && cat "$f" || true';

export async function readRemoteTileState(
	sshPath: string,
	host: string,
	vaultName: string,
	ctlSocket?: string | null,
): Promise<{ lastTick: number; tiles: Record<string, Record<string, unknown>> }> {
	const safeVault = vaultName.replace(/[^\w.-]+/g, "_");
	try {
		const out = await sshRunSh(sshPath, host, READ_STATE_SCRIPT, [safeVault], { ctlSocket, timeout: 6_000 });
		if (!out.trim()) return { lastTick: 0, tiles: {} };
		const parsed = JSON.parse(out) as { lastTick?: unknown; tiles?: unknown } | null;
		const lastTick = typeof parsed?.lastTick === "number" && Number.isFinite(parsed.lastTick) ? parsed.lastTick : 0;
		const tiles =
			parsed?.tiles && typeof parsed.tiles === "object" && !Array.isArray(parsed.tiles)
				? (parsed.tiles as Record<string, Record<string, unknown>>)
				: {};
		return { lastTick, tiles };
	} catch {
		return { lastTick: 0, tiles: {} };
	}
}

/**
 * Read-only inspection of a remote tmux pane's process tree to find a running Claude Code or
 * Codex conversation (for `vivarium me`, `vivarium fork`, and seamless Restart). Touches nothing on the host.
 */
const INSPECT_SCRIPT = [
	'PS_OUT=$(ps -eo pid=,ppid=,args= 2>/dev/null || ps -A -o pid=,ppid=,args= 2>/dev/null || true);',
	'printf "PS_START\n%s\nPS_END\n" "$PS_OUT";',
	'if [ -d "$HOME/.claude/sessions" ]; then',
	'for f in "$HOME/.claude/sessions"/*.json; do',
	'[ -f "$f" ] || continue;',
	'printf "CLAUDE_FILE:%s\n" "$(basename "$f" .json)";',
	'cat "$f" 2>/dev/null || true;',
	'printf "\nCLAUDE_END\n";',
	'done; fi;',
	'if [ -d /proc ]; then',
	'for d in /proc/[0-9]*/cmdline; do',
	'[ -r "$d" ] || continue;',
	'cl=$(tr "\\000" " " < "$d" 2>/dev/null || true);',
	'case "$cl" in *codex*)',
	'p=$(basename "$(dirname "$d")");',
	'for fd in /proc/"$p"/fd/*; do',
	'[ -L "$fd" ] || continue;',
	't=$(readlink "$fd" 2>/dev/null || true);',
	'case "$t" in *rollout-*.jsonl|*thread-writer-locks/*.lock|*/.codex/sessions/*.jsonl) printf "CODEX_FD:%s:%s\n" "$p" "$t" ;; esac;',
	'done ;; esac; done; fi',
].join(" ");

export interface RemoteInspectRaw {
	psLines: string[];
	claudeSessions: Map<number, string>;
	codexOpenFiles: Map<number, string[]>;
}

export async function inspectRemoteProcesses(
	sshPath: string,
	host: string,
	rootPid: number,
	ctlSocket?: string | null,
): Promise<RemoteInspectRaw> {
	const out = await sshRunSh(sshPath, host, INSPECT_SCRIPT, [String(rootPid)], { ctlSocket, timeout: 8_000 });
	const psLines: string[] = [];
	const claudeSessions = new Map<number, string>();
	const codexOpenFiles = new Map<number, string[]>();
	let mode: "none" | "ps" | "claude" = "none";
	let claudePid = 0;
	let claudeBuf = "";
	for (const line of out.split("\n")) {
		if (line === "PS_START") { mode = "ps"; continue; }
		if (line === "PS_END") { mode = "none"; continue; }
		if (mode === "ps") { psLines.push(line); continue; }
		if (line.startsWith("CLAUDE_FILE:")) {
			mode = "claude";
			claudePid = parseInt(line.slice("CLAUDE_FILE:".length), 10) || 0;
			claudeBuf = "";
			continue;
		}
		if (line === "CLAUDE_END") {
			mode = "none";
			if (claudePid > 0 && claudeBuf.trim()) {
				try {
					const parsed = JSON.parse(claudeBuf) as { sessionId?: unknown } | null;
					if (typeof parsed?.sessionId === "string" && /^[\w-]{8,}$/.test(parsed.sessionId)) {
						claudeSessions.set(claudePid, parsed.sessionId);
					}
				} catch {
					// best effort
				}
			}
			continue;
		}
		if (mode === "claude") { claudeBuf += line + "\n"; continue; }
		if (line.startsWith("CODEX_FD:")) {
			const rest = line.slice("CODEX_FD:".length);
			const sep = rest.indexOf(":");
			if (sep > 0) {
				const pid = parseInt(rest.slice(0, sep), 10);
				const file = rest.slice(sep + 1);
				if (pid > 0 && file) {
					const list = codexOpenFiles.get(pid) ?? [];
					list.push(file);
					codexOpenFiles.set(pid, list);
				}
			}
		}
	}
	return { psLines, claudeSessions, codexOpenFiles };
}

/** Remove any stale control socket file we created locally. */
export function cleanupControlSocket(ctlSocket: string | null): void {
	if (!ctlSocket) return;
	try {
		fs.unlinkSync(ctlSocket);
	} catch {
		// best effort
	}
}

export function formatSshAttachCommand(host: string, socketName: string, sessionName: string, tileId: string): string {
	return `ssh -t ${host} tmux -L ${socketName} attach -t ${sessionName}:${tileId}`;
}
