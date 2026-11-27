#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { homedir } from "node:os";
import {
  collect,
  findProjectRoot,
  scanForNextSessions,
  scanForNextSessionsWithStats,
  type Handoff,
  type NextSessionFile,
  type ScanResult,
} from "../lib/handoffs";
import { humanizeDelta } from "../lib/humanize";
import { markFirstFire } from "../lib/first-fire";

// The scan itself lives in lib/handoffs.ts so `/next` can call it too; re-exported
// here because the hook was its original home and tests still address it there.
export {
  findProjectRoot,
  scanForNextSessions,
  scanForNextSessionsWithStats,
  type NextSessionFile,
  type ScanResult,
};

function fmtAge(mtimeMs: number, now: number): string {
  return `${humanizeDelta(now - mtimeMs)} ago`;
}

/**
 * ` · N commits behind` — the repo moved after the handoff was written.
 *
 * Age measures the file and the banner already said it; this measures the code the
 * file describes, and the two come apart exactly when the handoff is most misleading.
 * A pointer reported as a clean 2h52m old had 14 commits behind it, and a session
 * briefed from it and lost turns to work already committed. Sessions that end without
 * a wrap are the normal way this happens, so the banner assumes it rather than
 * treating it as the exception.
 *
 * null (could not tell) and 0 (looked, found none) both render as nothing here: the
 * banner is a warning surface, and only a positive count is a warning.
 */
function fmtBehind(h: Handoff): string {
  return h.commitsSince ? ` · ${h.commitsSince} commit${h.commitsSince === 1 ? "" : "s"} behind` : "";
}

export function buildBanner(opts: {
  sessionCwd: string;
  projectRoot: string;
  handoffs: Handoff[];
  now?: number;
  /** Who reads it. The terminal gets the imperative; the model gets the fact and a guard. */
  channel?: "user" | "model";
  /** Dirs the walk left unsearched at its time budget (ScanResult.cut). */
  cut?: number;
}): string | null {
  const now = opts.now ?? Date.now();
  const local = opts.handoffs.find(h => h.local);
  const siblings = opts.handoffs.filter(h => !h.local);
  const cut = opts.cut ?? 0;
  const unsearched = `${cut} dir${cut === 1 ? "" : "s"} under ${opts.projectRoot} unsearched`;

  // A cut walk that found nothing is not a project with no handoff, and {} says that it is.
  if (!local && siblings.length === 0) {
    return cut
      ? `Continuity: no NEXT_SESSION.md found, but the handoff scan stopped at its time budget with ${unsearched}.`
      : null;
  }
  const cutNote = cut
    ? `The handoff scan stopped at its time budget with ${unsearched}, so a newer handoff may exist.`
    : "";

  const line = (h: Handoff) =>
    `\n  - ${relative(opts.projectRoot, h.path)}  (modified ${fmtAge(h.mtimeMs, now)}${fmtBehind(h)})`;

  if (local) {
    const cta = opts.channel === "model"
      ? "The user may run /next to pick it up; do not run it unprompted."
      : "Run /next to pick it up.";
    let msg = `Continuity: NEXT_SESSION.md present from your last wrap (modified ${fmtAge(local.mtimeMs, now)}${fmtBehind(local)}). ${cta}`;
    if (local.commitsSince) {
      msg += ` Commits landed after it was written — some open threads are likely already done.`;
    }
    if (siblings.length > 0) {
      msg += ` ${siblings.length} sibling handoff${siblings.length === 1 ? "" : "s"} also found:`;
      for (const s of siblings) msg += line(s);
    }
    return cutNote ? `${msg} ${cutNote}` : msg;
  }

  let msg = `Continuity: no NEXT_SESSION.md in this cwd, but ${siblings.length} handoff${siblings.length === 1 ? "" : "s"} in sibling dirs:`;
  for (const s of siblings) msg += line(s);
  return cutNote ? `${msg}\n${cutNote}` : msg;
}

/**
 * Read SessionStart hook payload from stdin: `session_id`, and `source` (startup,
 * resume, clear, compact). Best-effort: a field is null on empty stdin, parse
 * failure, or when missing. Never throws — the hook must never block the session.
 */
function readHookInput(): { sessionId: string | null; source: string | null } {
  try {
    const raw = readFileSync(0, "utf8");
    const obj = raw.trim() ? JSON.parse(raw) : null;
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    return { sessionId: str(obj?.session_id), source: str(obj?.source) };
  } catch {
    return { sessionId: null, source: null };
  }
}

/**
 * One line when this session runs a different version of this plugin than the checkout
 * it is working in. An edit there reaches no session until it ships ("Pushing is not
 * shipping", CLAUDE.md): three sessions ran a stale cached /wrap, one of them the
 * release of the plugin it was running, and pastiche's 0.5.x cache kept minting
 * duplicates after the 0.6.x guard was committed. Duplicated in each plugin's hook,
 * since plugins share no code. "" when the cwd is not this plugin's checkout (or the
 * plugin's own directory in it), the versions match, or a manifest will not read.
 */
export function supersededNote(pluginRoot: string, projectDir: string): string {
  const read = (file: string) => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  const manifest = (dir: string) => read(join(dir, ".claude-plugin", "plugin.json"));
  const running = manifest(pluginRoot);
  if (typeof running?.name !== "string" || typeof running?.version !== "string") return "";
  const dir = [join(projectDir, running.name), projectDir].find((d) => manifest(d)?.name === running.name);
  const here = dir ? manifest(dir) : null;
  if (typeof here?.version !== "string" || here.version === running.version) return "";
  const market = /\/plugins\/cache\/([^/]+)\//.exec(pluginRoot)?.[1];
  const update = market ? `\`claude plugin update ${running.name}@${market}\`` : "update the plugin";
  const head = `${running.name} ${running.version} is running, but this checkout has ${here.version}`;
  // The catalog at the checkout root pins each plugin to a tag, so a newer checkout
  // is released (update installs it) or a bump on main waiting for its tag, where
  // update answers "already at the latest version" and a session read that as broken.
  const catalog = read(join(dirname(dir!), ".claude-plugin", "marketplace.json"));
  const ref = Array.isArray(catalog?.plugins)
    ? catalog.plugins.find((p: any) => p?.name === running.name)?.source?.ref
    : undefined;
  if (typeof ref !== "string") {
    return `${head}. It reaches sessions only once released: tag it, pin the tag in marketplace.json, push, then ${update}, then /reload-plugins.`;
  }
  if (ref === `${running.name}-v${here.version}`) {
    // The pin read here is the local one; update reads the pushed catalog, and a release
    // cut but not pushed read as released for six days (2026-11-03..09). The remote-tracking
    // catalog, read offline, names that state; where git cannot answer, the wording below.
    let pushed: unknown;
    try {
      const r = spawnSync("git", ["-C", dirname(dir!), "show", "origin/main:.claude-plugin/marketplace.json"],
        { encoding: "utf8", timeout: 2000 });
      if (r.status === 0) pushed = JSON.parse(r.stdout).plugins.find((p: any) => p?.name === running.name)?.source?.ref;
    } catch { /* unreadable: git cannot tell */ }
    if (typeof pushed === "string" && pushed !== ref) {
      return `${head}, pinned as ${ref} here, but origin/main pins ${pushed}. ` +
        `Push main and the tag, then ${update} and /reload-plugins.`;
    }
    return `${head}, pinned as ${ref}. Run ${update}, then /reload-plugins. ` +
      'If it answers "already at the latest version", push the pin and the tag first.';
  }
  const latest = ref === `${running.name}-v${running.version}`
    ? ' Before the push, update answers "already at the latest version".'
    : "";
  return `${head}, unreleased: marketplace.json pins ${ref}. Tag it, pin the tag and push, then ${update} and /reload-plugins.${latest}`;
}

const DEFAULT_FIRSTFIRE_DIR = join(homedir(), ".claude", "state", "continuity-firstfire");

function formatSlowNote(elapsedMs: number, walks: Map<string, number>): string {
  const totalDirs = Array.from(walks.values()).reduce((a, b) => a + b, 0);
  // Top 2 contributors by walk count.
  const top = Array.from(walks.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([name, n]) => `./${name} ${n} dirs`)
    .join(", ");
  const secs = (elapsedMs / 1000).toFixed(1);
  const topClause = top.length > 0 ? ` · top: ${top}` : "";
  return ` (slow scan: ${secs}s · ${totalDirs} dirs${topClause})`;
}

function debugLog(line: string) {
  if (!process.env.CONTINUITY_DEBUG) return;
  try {
    appendFileSync(join(homedir(), ".claude", "continuity-hook.log"),
      `${new Date().toISOString()}  ${line}\n`);
  } catch { /* best-effort */ }
}

if (import.meta.main) {
  try {
    // Re-fire suppression: if we've already fired for this session_id, exit silently.
    // Avoids the recurring "briefing buried under N redundant SessionStart fires"
    // failure logged across many wraps in the tooling journal.
    const { sessionId, source } = readHookInput();
    // A compaction summary drops the model's banner: measured 2026-09-26 with a
    // stand-in hook, the model saw no banner after /compact 2 of 2 times, and saw it
    // again when the compact fire went through. So that fire is not suppressed; it
    // carries the model's copy only, since the terminal still has the banner in
    // scrollback.
    let modelOnly = false;
    if (sessionId) {
      const stateDir = process.env.CONTINUITY_FIRSTFIRE_DIR || DEFAULT_FIRSTFIRE_DIR;
      if (!markFirstFire(stateDir, sessionId)) {
        if (source !== "compact") {
          debugLog(`suppressed re-fire for session_id=${sessionId}`);
          process.stdout.write("{}\n");
          process.exit(0);
        }
        modelOnly = true;
      }
    }

    const sessionCwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const projectRoot = findProjectRoot(sessionCwd);
    const { files, elapsedMs, walks, cut } = scanForNextSessionsWithStats(projectRoot);
    // collect() spawns a bounded `git rev-list` per handoff. That is subprocess work
    // on the same blocking path the walk is on, so it belongs in the same budget:
    // timing only the walk under-reports the hook by exactly the part that can hang.
    const t0 = performance.now();
    const handoffs = collect(sessionCwd, projectRoot, files);
    const now = Date.now();
    const banner = buildBanner({ sessionCwd, projectRoot, handoffs, now, cut });
    const stale = supersededNote(process.env.CLAUDE_PLUGIN_ROOT || join(import.meta.dir, ".."), sessionCwd);
    const withStale = (s: string | null) => [s, stale].filter(Boolean).join("\n");
    const totalMs = elapsedMs + (performance.now() - t0);
    debugLog(`cwd=${sessionCwd} root=${projectRoot} files=${files.length} elapsedMs=${totalMs.toFixed(1)} walkMs=${elapsedMs.toFixed(1)} emit=${banner === null ? "empty" : "banner"}`);
    if (banner === null && !stale) {
      process.stdout.write("{}\n");
    } else {
      const slowMsRaw = Number.parseInt(process.env.CONTINUITY_SLOW_MS ?? "500", 10);
      const slowMs = Number.isFinite(slowMsRaw) ? slowMsRaw : 500;
      const withNote = banner && totalMs > slowMs
        ? banner + formatSlowNote(totalMs, walks)
        : banner;
      // Two channels, two readers. systemMessage reaches only the terminal, and a
      // model that cannot see the banner reads its absence as "nothing to report".
      // The model's copy carries the fact and a guard, not the imperative; the
      // slow-scan note is operator diagnostics and stays on the terminal. File
      // content enters context only via /next.
      process.stdout.write(JSON.stringify({
        ...(modelOnly ? {} : { systemMessage: withStale(withNote) }),
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: withStale(buildBanner({ sessionCwd, projectRoot, handoffs, now, cut, channel: "model" })),
        },
      }) + "\n");
    }
    process.exit(0);
  } catch (e) {
    debugLog(`error: ${e instanceof Error ? e.message : String(e)}`);
    process.stdout.write("{}\n");
    process.exit(0);
  }
}
