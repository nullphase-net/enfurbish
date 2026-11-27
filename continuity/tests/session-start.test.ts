import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { buildBanner, scanForNextSessions, supersededNote } from "../hooks/session-start";
import type { Handoff } from "../lib/handoffs";
import { gitInitClean } from "./helpers/git";

const SCRIPT = join(import.meta.dir, "..", "hooks", "session-start.ts");

function runHook(env: Record<string, string>, stdin?: string) {
  return spawnSync("bun", ["run", SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    input: stdin,
  });
}

test("a scan cut short says so even when it found no handoff", () => {
  const unsearched = buildBanner({ sessionCwd: "/p", projectRoot: "/p", handoffs: [], cut: 3 });
  expect(unsearched).toBe("Continuity: no NEXT_SESSION.md found, but the handoff scan stopped at its time budget with 3 dirs under /p unsearched.");
  expect(buildBanner({ sessionCwd: "/p", projectRoot: "/p", handoffs: [] })).toBeNull();
});

test("a scan cut short warns that a newer handoff may exist", () => {
  const h: Handoff = { path: "/p/NEXT_SESSION.md", rel: "NEXT_SESSION.md", mtimeMs: 0, wrapped: null,
    commitsSince: null, local: true, ownership: "assistant", size: 1, dontForget: 0 };
  for (const channel of ["user", "model"] as const) {
    const msg = buildBanner({ sessionCwd: "/p", projectRoot: "/p", handoffs: [h], now: 1000, channel, cut: 1 })!;
    expect(msg).toEndWith(" The handoff scan stopped at its time budget with 1 dir under /p unsearched, so a newer handoff may exist.");
  }
  expect(buildBanner({ sessionCwd: "/p", projectRoot: "/p", handoffs: [h], now: 1000 })).not.toContain("time budget");
});

// The hook wiring, not only buildBanner: without it a cut walk that found nothing
// printed {} — exactly what a project with no handoff prints.
test("hook reports a cut scan end-to-end on both channels", () => {
  const dir = mkdtempSync(join(tmpdir(), "continuity-hook-cut-"));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "NEXT_SESSION.md"), "handoff");
  const json = JSON.parse(runHook({ CLAUDE_PROJECT_DIR: dir, CONTINUITY_SCAN_MS: "0" }).stdout);
  expect(json.systemMessage).toContain("1 dir under");
  expect(json.hookSpecificOutput.additionalContext).toContain("1 dir under");
});


// A session running a stale copy of the plugin whose checkout it is working in.
function manifests(name: string, running: string, here: string, pin?: string) {
  const base = mkdtempSync(join(tmpdir(), "superseded-"));
  const pluginRoot = join(base, "plugins", "cache", "mkt", name, running);
  const projectDir = join(base, "checkout");
  for (const [dir, version] of [[pluginRoot, running], [join(projectDir, name), here]]) {
    mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
    writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
  }
  if (pin) {
    mkdirSync(join(projectDir, ".claude-plugin"), { recursive: true });
    writeFileSync(join(projectDir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name, source: { source: "git-subdir", ref: pin } }] }));
  }
  return { pluginRoot, projectDir };
}

test("supersededNote names both versions and the way to ship when they differ", () => {
  const { pluginRoot, projectDir } = manifests("continuity", "0.1.0", "0.2.0");
  const line = "continuity 0.1.0 is running, but this checkout has 0.2.0. It reaches sessions only once released: tag it, " +
    "pin the tag in marketplace.json, push, then `claude plugin update continuity@mkt`, then /reload-plugins.";
  expect(supersededNote(pluginRoot, projectDir)).toBe(line);
  expect(supersededNote(pluginRoot, join(projectDir, "continuity"))).toBe(line); // cwd = the plugin's own dir
});

test("supersededNote is empty when the versions match or the cwd is not the checkout", () => {
  const same = manifests("continuity", "0.1.0", "0.1.0");
  expect(supersededNote(same.pluginRoot, same.projectDir)).toBe("");
  const other = manifests("continuity", "0.1.0", "0.2.0");
  expect(supersededNote(other.pluginRoot, mkdtempSync(join(tmpdir(), "elsewhere-")))).toBe("");
});

// The catalog pins each plugin to a tag, so a newer checkout is one of two states:
// released, where update installs it, or a bump waiting on main, where update answers
// "already at the latest version" and a session read that as a broken update.
test("supersededNote says whether marketplace.json pins the checkout's version", () => {
  const update = "`claude plugin update continuity@mkt`";
  const released = manifests("continuity", "0.1.0", "0.2.0", "continuity-v0.2.0");
  const line = `continuity 0.1.0 is running, but this checkout has 0.2.0, pinned as continuity-v0.2.0. Run ${update}, then /reload-plugins. ` +
    'If it answers "already at the latest version", push the pin and the tag first.';
  expect(supersededNote(released.pluginRoot, released.projectDir)).toBe(line);
  expect(supersededNote(released.pluginRoot, join(released.projectDir, "continuity"))).toBe(line);
  const waiting = manifests("continuity", "0.1.0", "0.2.0", "continuity-v0.1.0");
  expect(supersededNote(waiting.pluginRoot, waiting.projectDir)).toBe(
    "continuity 0.1.0 is running, but this checkout has 0.2.0, unreleased: marketplace.json pins continuity-v0.1.0. " +
    `Tag it, pin the tag and push, then ${update} and /reload-plugins. Before the push, update answers "already at the latest version".`);
  const between = manifests("continuity", "0.1.0", "0.3.0", "continuity-v0.2.0");
  expect(supersededNote(between.pluginRoot, between.projectDir)).not.toContain("already at the latest");
});

// A release cut but never pushed read as released for six days: the note read only the
// local pin. origin/main's catalog, read offline, names that state.
test("supersededNote names a pin that origin/main does not carry yet", () => {
  const { pluginRoot, projectDir } = manifests("continuity", "0.1.0", "0.2.0", "continuity-v0.1.0");
  const git = (cwd: string, ...a: string[]) =>
    spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" });
  const remote = mkdtempSync(join(tmpdir(), "superseded-remote-"));
  git(remote, "init", "-q", "--bare", "-b", "main");
  git(projectDir, "init", "-q", "-b", "main");
  git(projectDir, "add", "-A");
  git(projectDir, "commit", "-qm", "pin 0.1.0");
  git(projectDir, "remote", "add", "origin", remote);
  git(projectDir, "push", "-q", "origin", "main");
  writeFileSync(join(projectDir, ".claude-plugin", "marketplace.json"),
    JSON.stringify({ plugins: [{ name: "continuity", source: { source: "git-subdir", ref: "continuity-v0.2.0" } }] }));
  const update = "`claude plugin update continuity@mkt`";
  expect(supersededNote(pluginRoot, projectDir)).toBe(
    "continuity 0.1.0 is running, but this checkout has 0.2.0, pinned as continuity-v0.2.0 here, but origin/main pins continuity-v0.1.0. " +
    `Push main and the tag, then ${update} and /reload-plugins.`);
  git(projectDir, "commit", "-qam", "pin 0.2.0");
  git(projectDir, "push", "-q", "origin", "main");
  expect(supersededNote(pluginRoot, projectDir)).toContain(`pinned as continuity-v0.2.0. Run ${update}`);
  // A catalog on origin/main that does not parse to a plugin list: the local wording, no throw.
  const catalog = join(projectDir, ".claude-plugin", "marketplace.json");
  const pinned = readFileSync(catalog, "utf8");
  writeFileSync(catalog, "{}");
  git(projectDir, "commit", "-qam", "catalog without plugins");
  git(projectDir, "push", "-q", "origin", "main");
  writeFileSync(catalog, pinned);
  expect(supersededNote(pluginRoot, projectDir)).toContain(`pinned as continuity-v0.2.0. Run ${update}`);
});

test("hook emits the note on both channels even with no handoff to report", () => {
  const { pluginRoot, projectDir } = manifests("continuity", "0.1.0", "0.2.0");
  const json = JSON.parse(runHook({ CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PROJECT_DIR: projectDir }).stdout);
  expect(json.systemMessage).toContain("continuity 0.1.0 is running");
  expect(json.hookSpecificOutput.additionalContext).toContain("continuity 0.1.0 is running");
});

test("emits empty JSON when no NEXT_SESSION.md exists anywhere", () => {
  const dir = mkdtempSync(join(tmpdir(), "continuity-hook-"));
  const res = runHook({ CLAUDE_PROJECT_DIR: dir });
  expect(res.status).toBe(0);
  const json = JSON.parse(res.stdout);
  expect(json).toEqual({});
});

// Two channels, two readers. systemMessage reaches only the terminal; a session on
// 2026-09-21 read its absence from context as "nothing to report" and could not tell
// a silent hook from an empty one. The terminal copy keeps the imperative; the model
// copy states the fact and says not to act on it unprompted. Neither carries the
// file's CONTENT: /next loads that, when the user asks.
test("emits the banner on both channels: imperative for the terminal, fact plus guard for the model, no file content on either", () => {
  const dir = mkdtempSync(join(tmpdir(), "continuity-hook-"));
  writeFileSync(join(dir, "NEXT_SESSION.md"), "# Next session\n\nResume the auth refactor.\n");
  const res = runHook({ CLAUDE_PROJECT_DIR: dir });
  expect(res.status).toBe(0);
  const json = JSON.parse(res.stdout);
  const user: string = json.systemMessage;
  const model: string = json.hookSpecificOutput.additionalContext;
  expect(json.hookSpecificOutput.hookEventName).toBe("SessionStart");
  expect(user).toMatch(/^Continuity: NEXT_SESSION.md present/);
  expect(user).toContain("Run /next");
  expect(user).not.toContain("do not run");
  expect(model).toMatch(/^Continuity: NEXT_SESSION.md present/);
  expect(model).toContain("do not run it unprompted");
  expect(model).not.toContain("Run /next");
  expect(JSON.stringify(json)).not.toContain("Resume the auth refactor.");
});

test("CLAUDE_PROJECT_DIR overrides process.cwd()", () => {
  const projectDir = mkdtempSync(join(tmpdir(), "continuity-proj-"));
  const launchDir = mkdtempSync(join(tmpdir(), "continuity-launch-"));
  writeFileSync(join(projectDir, "NEXT_SESSION.md"), "from project dir");
  const res = spawnSync("bun", ["run", SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
    cwd: launchDir,
  });
  const json = JSON.parse(res.stdout);
  expect(json.systemMessage).toContain("NEXT_SESSION.md present");
});

test("findProjectRoot walks up to nearest .git or CLAUDE.md", async () => {
  const { findProjectRoot } = await import("../hooks/session-start");
  const root = mkdtempSync(join(tmpdir(), "continuity-walk-"));
  mkdirSync(join(root, "a", "b", "c"), { recursive: true });
  writeFileSync(join(root, "CLAUDE.md"), "marker");
  expect(findProjectRoot(join(root, "a", "b", "c"))).toBe(root);
});

test("findProjectRoot falls back to start dir when no marker found", async () => {
  const { findProjectRoot } = await import("../hooks/session-start");
  const root = mkdtempSync(join(tmpdir(), "continuity-walk-nope-"));
  expect(findProjectRoot(root)).toBe(root);
});

test("scanForNextSessions finds files up to depth 4", async () => {
  const { scanForNextSessions } = await import("../hooks/session-start");
  const root = mkdtempSync(join(tmpdir(), "continuity-scan-"));
  mkdirSync(join(root, "a", "b"), { recursive: true });
  mkdirSync(join(root, "a", "b", "c", "d", "e"), { recursive: true });
  writeFileSync(join(root, "NEXT_SESSION.md"), "root");
  writeFileSync(join(root, "a", "NEXT_SESSION.md"), "depth1");
  writeFileSync(join(root, "a", "b", "NEXT_SESSION.md"), "depth2");
  writeFileSync(join(root, "a", "b", "c", "d", "e", "NEXT_SESSION.md"), "depth5");
  const files = scanForNextSessions(root).map((f: any) => f.path).sort();
  expect(files).toEqual([
    join(root, "NEXT_SESSION.md"),
    join(root, "a", "NEXT_SESSION.md"),
    join(root, "a", "b", "NEXT_SESSION.md"),
  ]);
});

test("scanForNextSessions skips ignore dirs", async () => {
  const { scanForNextSessions } = await import("../hooks/session-start");
  const root = mkdtempSync(join(tmpdir(), "continuity-scan-ign-"));
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "node_modules", "pkg", "NEXT_SESSION.md"), "ignore-me");
  writeFileSync(join(root, ".git", "NEXT_SESSION.md"), "ignore-me");
  writeFileSync(join(root, "src", "NEXT_SESSION.md"), "keep-me");
  const files = scanForNextSessions(root).map((f: any) => f.path);
  expect(files).toEqual([join(root, "src", "NEXT_SESSION.md")]);
});

test("scanForNextSessions does not follow symlinks", async () => {
  const { scanForNextSessions } = await import("../hooks/session-start");
  const root = mkdtempSync(join(tmpdir(), "continuity-scan-sym-"));
  const other = mkdtempSync(join(tmpdir(), "continuity-scan-other-"));
  writeFileSync(join(other, "NEXT_SESSION.md"), "via-symlink");
  symlinkSync(other, join(root, "linked"));
  writeFileSync(join(root, "NEXT_SESSION.md"), "real");
  const files = scanForNextSessions(root).map((f: any) => f.path);
  expect(files).toEqual([join(root, "NEXT_SESSION.md")]);
});

test("banner lists siblings alongside local handoff", () => {
  const root = mkdtempSync(join(tmpdir(), "continuity-sib-"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "frontend"));
  mkdirSync(join(root, "api"));
  writeFileSync(join(root, "NEXT_SESSION.md"), "root next session");
  writeFileSync(join(root, "frontend", "NEXT_SESSION.md"), "fe");
  writeFileSync(join(root, "api", "NEXT_SESSION.md"), "api");

  const res = runHook({ CLAUDE_PROJECT_DIR: root });
  const json = JSON.parse(res.stdout);
  const msg: string = json.systemMessage;

  expect(msg).toContain("NEXT_SESSION.md present");
  expect(msg).toContain("2 sibling handoffs also found");
  expect(msg).toContain("frontend/NEXT_SESSION.md");
  expect(msg).toContain("api/NEXT_SESSION.md");
  // Delta format: "<1s ago" for files freshly written, or "Ns ago", "Nm Ns ago", etc.
  expect(msg).toMatch(/(modified (<1s|\d+[smhd]( \d+[smhd])?) ago)/);
});

test("heads-up mode: no local file, siblings listed in banner", () => {
  const root = mkdtempSync(join(tmpdir(), "continuity-headsup-"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "frontend"));
  writeFileSync(join(root, "frontend", "NEXT_SESSION.md"), "fe work");

  const res = runHook({ CLAUDE_PROJECT_DIR: root });
  const json = JSON.parse(res.stdout);
  const msg: string = json.systemMessage;

  expect(msg).toContain("no NEXT_SESSION.md in this cwd");
  expect(msg).toContain("1 handoff in sibling dirs");
  expect(msg).toContain("frontend/NEXT_SESSION.md");
  expect(msg).not.toContain("fe work");
});

test("emits empty JSON when CLAUDE_PROJECT_DIR points to a missing directory", () => {
  const res = runHook({ CLAUDE_PROJECT_DIR: "/no/such/path/exists" });
  expect(res.status).toBe(0);
  expect(res.stdout.trim()).toBe("{}");
});

test("scanForNextSessions skips dotdirs (e.g., .cache)", () => {
  const root = mkdtempSync(join(tmpdir(), "scan-dotdir-"));
  mkdirSync(join(root, ".cache"));
  // A handoff in a dotdir must NOT be found.
  writeFileSync(join(root, ".cache", "NEXT_SESSION.md"), "should be skipped");
  // A handoff at the visible root MUST be found.
  writeFileSync(join(root, "NEXT_SESSION.md"), "should be found");
  const found = scanForNextSessions(root);
  const paths = found.map((f) => f.path);
  expect(paths).toContain(join(root, "NEXT_SESSION.md"));
  expect(paths).not.toContain(join(root, ".cache", "NEXT_SESSION.md"));
});

test("scanForNextSessions skips a gitignored directory", () => {
  const root = mkdtempSync(join(tmpdir(), "scan-ignored-dir-"));
  const fx = gitInitClean(root);
  try {
    writeFileSync(join(root, ".gitignore"), "dist/\n");
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist", "NEXT_SESSION.md"), "inside ignored dir");
    writeFileSync(join(root, "NEXT_SESSION.md"), "at root");
    const found = scanForNextSessions(root);
    const paths = found.map((f) => f.path);
    expect(paths).toContain(join(root, "NEXT_SESSION.md"));
    expect(paths).not.toContain(join(root, "dist", "NEXT_SESSION.md"));
  } finally {
    fx.cleanup();
  }
});

test("scanForNextSessions still finds a gitignored NEXT_SESSION.md at root", () => {
  // The filter prunes ignored *directories*, not ignored *files*. A handoff
  // file that's gitignored at root must still be surfaced.
  const root = mkdtempSync(join(tmpdir(), "scan-ignored-file-"));
  const fx = gitInitClean(root);
  try {
    writeFileSync(join(root, ".gitignore"), "NEXT_SESSION.md\n");
    writeFileSync(join(root, "NEXT_SESSION.md"), "should still be found");
    const found = scanForNextSessions(root);
    expect(found.map((f) => f.path)).toContain(join(root, "NEXT_SESSION.md"));
  } finally {
    fx.cleanup();
  }
});

test("scanForNextSessions does NOT find NEXT_SESSION.md inside a gitignored dir", () => {
  // Acknowledged edge case from the spec: if a user keeps a handoff inside
  // a gitignored directory, the dir-prune skips it. Locking the behavior in.
  const root = mkdtempSync(join(tmpdir(), "scan-handoff-in-ignored-"));
  const fx = gitInitClean(root);
  try {
    writeFileSync(join(root, ".gitignore"), "coverage/\n");
    mkdirSync(join(root, "coverage"));
    writeFileSync(join(root, "coverage", "NEXT_SESSION.md"), "inside ignored dir");
    const found = scanForNextSessions(root);
    expect(found).toEqual([]);
  } finally {
    fx.cleanup();
  }
});

test("slow-scan suffix appears when CONTINUITY_SLOW_MS=0 forces it (and a handoff is present)", () => {
  const root = mkdtempSync(join(tmpdir(), "scan-slow-suffix-"));
  // Create some directories that get walked so 'top:' has something to name.
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "src", "a"));
  mkdirSync(join(root, "src", "b"));
  writeFileSync(join(root, "NEXT_SESSION.md"), "handoff");
  const res = spawnSync("bun", ["run", SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, CONTINUITY_SLOW_MS: "0" },
  });
  const json = JSON.parse(res.stdout);
  expect(json.systemMessage).toContain("Continuity:");
  expect(json.systemMessage).toContain("(slow scan:");
  expect(json.systemMessage).toContain("dirs · top:");
  expect(json.systemMessage).toMatch(/top: \.\/\S+ \d+ dirs/);
});

test("first fire emits banner, second fire with same session_id is suppressed", () => {
  const root = mkdtempSync(join(tmpdir(), "continuity-refire-"));
  const stateDir = mkdtempSync(join(tmpdir(), "continuity-refire-state-"));
  writeFileSync(join(root, "NEXT_SESSION.md"), "handoff");
  const sid = "test-session-refire";
  const env = { CLAUDE_PROJECT_DIR: root, CONTINUITY_FIRSTFIRE_DIR: stateDir };

  // First fire: full banner.
  const res1 = runHook(env, JSON.stringify({ session_id: sid }));
  expect(res1.status).toBe(0);
  const json1 = JSON.parse(res1.stdout);
  expect(json1.systemMessage).toContain("NEXT_SESSION.md present");

  // Second fire with same session_id: suppressed.
  const res2 = runHook(env, JSON.stringify({ session_id: sid }));
  expect(res2.status).toBe(0);
  expect(res2.stdout.trim()).toBe("{}");
});

// A compaction summary drops the model's banner. Measured 2026-09-26 on Claude Code
// 2.1.283 with a stand-in hook (context on the first fire per session_id, {} after):
// after /compact the model reported no banner, 2 of 2; a resume without compaction
// still showed it; letting the compact fire through restored it, 1 of 1. The terminal
// keeps the banner in scrollback, so the compact fire carries the model's copy only.
test("a compact fire re-sends the banner to the model only; resume stays suppressed", () => {
  const root = mkdtempSync(join(tmpdir(), "continuity-compact-"));
  const stateDir = mkdtempSync(join(tmpdir(), "continuity-compact-state-"));
  writeFileSync(join(root, "NEXT_SESSION.md"), "handoff");
  const env = { CLAUDE_PROJECT_DIR: root, CONTINUITY_FIRSTFIRE_DIR: stateDir };
  const fire = (source: string) => JSON.parse(runHook(env, JSON.stringify({ session_id: "s", source })).stdout);

  expect(fire("startup").systemMessage).toContain("NEXT_SESSION.md present");
  const compact = fire("compact");
  expect(compact.systemMessage).toBeUndefined();
  expect(compact.hookSpecificOutput.additionalContext).toContain("NEXT_SESSION.md present");
  expect(fire("resume")).toEqual({});
});

test("different session_id is not suppressed", () => {
  const root = mkdtempSync(join(tmpdir(), "continuity-refire-distinct-"));
  const stateDir = mkdtempSync(join(tmpdir(), "continuity-refire-distinct-state-"));
  writeFileSync(join(root, "NEXT_SESSION.md"), "handoff");
  const env = { CLAUDE_PROJECT_DIR: root, CONTINUITY_FIRSTFIRE_DIR: stateDir };

  const res1 = runHook(env, JSON.stringify({ session_id: "alpha" }));
  const res2 = runHook(env, JSON.stringify({ session_id: "beta" }));
  expect(JSON.parse(res1.stdout).systemMessage).toContain("NEXT_SESSION.md present");
  expect(JSON.parse(res2.stdout).systemMessage).toContain("NEXT_SESSION.md present");
});

test("missing stdin or session_id does not suppress (best-effort)", () => {
  // If the harness doesn't pass session_id we can't dedupe; emit normally
  // so the user still gets the banner.
  const root = mkdtempSync(join(tmpdir(), "continuity-refire-nostdin-"));
  const stateDir = mkdtempSync(join(tmpdir(), "continuity-refire-nostdin-state-"));
  writeFileSync(join(root, "NEXT_SESSION.md"), "handoff");
  const env = { CLAUDE_PROJECT_DIR: root, CONTINUITY_FIRSTFIRE_DIR: stateDir };

  // No stdin at all.
  const res1 = runHook(env);
  expect(JSON.parse(res1.stdout).systemMessage).toContain("NEXT_SESSION.md present");

  // Malformed stdin.
  const res2 = runHook(env, "not-json");
  expect(JSON.parse(res2.stdout).systemMessage).toContain("NEXT_SESSION.md present");

  // Valid JSON but no session_id field.
  const res3 = runHook(env, JSON.stringify({ source: "startup" }));
  expect(JSON.parse(res3.stdout).systemMessage).toContain("NEXT_SESSION.md present");
});

test("slow scan with no handoffs still emits {} (suffix-only invariant)", () => {
  const root = mkdtempSync(join(tmpdir(), "scan-slow-empty-"));
  mkdirSync(join(root, "src"));
  // No NEXT_SESSION.md anywhere.
  const res = spawnSync("bun", ["run", SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, CONTINUITY_SLOW_MS: "0" },
  });
  expect(res.status).toBe(0);
  expect(res.stdout.trim()).toBe("{}");
});

// --- buildBanner: commits-behind is the warning age cannot give -------------

const HO = (over: Partial<Handoff> = {}): Handoff => ({
  path: "/proj/NEXT_SESSION.md",
  rel: "NEXT_SESSION.md",
  mtimeMs: Date.parse("2026-09-08T18:00:00Z"),
  wrapped: "2026-09-08T18:00:00Z",
  commitsSince: null,
  local: true,
  ownership: "assistant",
  size: 512,
  dontForget: 0,
  ...over,
});

const NOW = Date.parse("2026-09-08T20:00:00Z");

test("buildBanner warns when the repo moved past the handoff", () => {
  const msg = buildBanner({ sessionCwd: "/proj", projectRoot: "/proj", now: NOW,
    handoffs: [HO({ commitsSince: 9 })] })!;
  expect(msg).toContain("9 commits behind");
  expect(msg).toContain("already done");
});

// The other direction, and the reason it matters: 0 and null are both "no warning",
// and a banner that cried wolf on every current handoff would be ignored.
test("buildBanner stays silent about commits when there are none, and when it cannot tell", () => {
  for (const n of [0, null]) {
    const msg = buildBanner({ sessionCwd: "/proj", projectRoot: "/proj", now: NOW,
      handoffs: [HO({ commitsSince: n })] })!;
    expect(msg).toContain("NEXT_SESSION.md present");
    expect(msg).not.toContain("behind");
    expect(msg).not.toContain("already done");
  }
});

test("buildBanner carries commits-behind onto sibling lines too", () => {
  const msg = buildBanner({ sessionCwd: "/proj/sub", projectRoot: "/proj", now: NOW,
    handoffs: [HO({ local: false, commitsSince: 3 })] })!;
  expect(msg).toContain("sibling dirs");
  expect(msg).toContain("3 commits behind");
});

test("buildBanner returns null when there is nothing to say", () => {
  expect(buildBanner({ sessionCwd: "/proj", projectRoot: "/proj", now: NOW, handoffs: [] })).toBe(null);
});
