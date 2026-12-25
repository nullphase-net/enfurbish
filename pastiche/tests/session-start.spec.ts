import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DORMANT_AFTER, today } from "../lib/pastiche";
import { supersededNote } from "../hooks/session-start";

const HOOK = join(import.meta.dir, "..", "hooks", "session-start.ts");
const ROOT = join(import.meta.dir, "..");

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), "pastiche-hook-test-"));
}

async function runHook(
  pasticheDir: string,
  sessionId?: string,
  { args = [] as string[], deferred = false, extra = {} as Record<string, unknown> } = {},
): Promise<{ stdout: string; code: number }> {
  const payload = { session_id: sessionId, ...(deferred ? { pastiche_deferred: true } : {}), ...extra };
  const proc = Bun.spawn(["bun", "run", HOOK, ...args], {
    // `bun test` runs in UTC and a child does not: past UTC midnight their `today()` differ.
    env: { ...process.env, TZ: "UTC", PASTICHE_DIR: pasticheDir, CLAUDE_PLUGIN_ROOT: ROOT },
    // Claude Code hands every hook a JSON payload on stdin; a manual run has none.
    stdin: sessionId === undefined ? "ignore" : new Blob([JSON.stringify(payload)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  return { stdout, code: await proc.exited };
}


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
  const { pluginRoot, projectDir } = manifests("pastiche", "0.1.0", "0.2.0");
  const line = "pastiche 0.1.0 is running, but this checkout has 0.2.0. It reaches sessions only once released: tag it, " +
    "pin the tag in marketplace.json, push, then `claude plugin update pastiche@mkt`, then /reload-plugins.";
  expect(supersededNote(pluginRoot, projectDir)).toBe(line);
  expect(supersededNote(pluginRoot, join(projectDir, "pastiche"))).toBe(line); // cwd = the plugin's own dir
});

test("supersededNote is empty when the versions match or the cwd is not the checkout", () => {
  const same = manifests("pastiche", "0.1.0", "0.1.0");
  expect(supersededNote(same.pluginRoot, same.projectDir)).toBe("");
  const other = manifests("pastiche", "0.1.0", "0.2.0");
  expect(supersededNote(other.pluginRoot, mkdtempSync(join(tmpdir(), "elsewhere-")))).toBe("");
});

// The catalog pins each plugin to a tag, so a newer checkout is one of two states:
// released, where update installs it, or a bump waiting on main, where update answers
// "already at the latest version" and a session read that as a broken update.
test("supersededNote says whether marketplace.json pins the checkout's version", () => {
  const update = "`claude plugin update pastiche@mkt`";
  const released = manifests("pastiche", "0.1.0", "0.2.0", "pastiche-v0.2.0");
  const line = `pastiche 0.1.0 is running, but this checkout has 0.2.0, pinned as pastiche-v0.2.0. Run ${update}, then /reload-plugins. ` +
    'If it answers "already at the latest version", push the pin and the tag first.';
  expect(supersededNote(released.pluginRoot, released.projectDir)).toBe(line);
  expect(supersededNote(released.pluginRoot, join(released.projectDir, "pastiche"))).toBe(line);
  const waiting = manifests("pastiche", "0.1.0", "0.2.0", "pastiche-v0.1.0");
  expect(supersededNote(waiting.pluginRoot, waiting.projectDir)).toBe(
    "pastiche 0.1.0 is running, but this checkout has 0.2.0, unreleased: marketplace.json pins pastiche-v0.1.0. " +
    `Tag it, pin the tag and push, then ${update} and /reload-plugins. Before the push, update answers "already at the latest version".`);
  const between = manifests("pastiche", "0.1.0", "0.3.0", "pastiche-v0.2.0");
  expect(supersededNote(between.pluginRoot, between.projectDir)).not.toContain("already at the latest");
});

// A release cut but never pushed read as released for six days: the note read only the
// local pin. origin/main's catalog, read offline, names that state.
test("supersededNote names a pin that origin/main does not carry yet", () => {
  const { pluginRoot, projectDir } = manifests("pastiche", "0.1.0", "0.2.0", "pastiche-v0.1.0");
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
    JSON.stringify({ plugins: [{ name: "pastiche", source: { source: "git-subdir", ref: "pastiche-v0.2.0" } }] }));
  const update = "`claude plugin update pastiche@mkt`";
  expect(supersededNote(pluginRoot, projectDir)).toBe(
    "pastiche 0.1.0 is running, but this checkout has 0.2.0, pinned as pastiche-v0.2.0 here, but origin/main pins pastiche-v0.1.0. " +
    `Push main and the tag, then ${update} and /reload-plugins.`);
  git(projectDir, "commit", "-qam", "pin 0.2.0");
  git(projectDir, "push", "-q", "origin", "main");
  expect(supersededNote(pluginRoot, projectDir)).toContain(`pinned as pastiche-v0.2.0. Run ${update}`);
  // A catalog on origin/main that does not parse to a plugin list: the local wording, no throw.
  const catalog = join(projectDir, ".claude-plugin", "marketplace.json");
  const pinned = readFileSync(catalog, "utf8");
  writeFileSync(catalog, "{}");
  git(projectDir, "commit", "-qam", "catalog without plugins");
  git(projectDir, "push", "-q", "origin", "main");
  writeFileSync(catalog, pinned);
  expect(supersededNote(pluginRoot, projectDir)).toContain(`pinned as pastiche-v0.2.0. Run ${update}`);
});

test("hook emits the note on both channels even with no languages configured", async () => {
  const { pluginRoot, projectDir } = manifests("pastiche", "0.1.0", "0.2.0");
  const proc = Bun.spawn(["bun", "run", HOOK], {
    env: { ...process.env, PASTICHE_DIR: freshDir(), CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PROJECT_DIR: projectDir },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const json = JSON.parse(await new Response(proc.stdout).text());
  expect(json.systemMessage).toContain("pastiche 0.1.0 is running");
  expect(json.hookSpecificOutput.additionalContext).toContain("pastiche 0.1.0 is running");
});

describe("session-start hook", () => {
  // The gate is configured languages, not the ledger file. Nothing to teach
  // means silence; something to teach but nowhere to write it yet does not.
  test("emits empty JSON when no languages are configured", async () => {
    const { stdout, code } = await runHook(freshDir());
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({});
  });

  test("still teaches when languages are configured but the ledger is missing", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      ledger: join(dir, "nope", "ledger.md"),
      languages: [{ code: "km", name: "Khmer", domains: "everyday" }],
    }));

    const { stdout, code } = await runHook(dir);
    expect(code).toBe(0);
    const ctx = JSON.parse(stdout).hookSpecificOutput.additionalContext;
    expect(ctx).toContain("nothing due yet");
    expect(ctx).toContain("Introduce up to 2 new term");
  });

  test("injects additionalContext with due items when a ledger exists", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      ledger: join(dir, "ledger.md"),
      due: 1,
      languages: [{ code: "km", name: "Khmer", domains: "everyday" }],
    }));
    writeFileSync(join(dir, "ledger.md"),
      "- km: ទឹក (teuk) — water | 2026-01-01 | seen: 2026-01-01\n" +
      "- km: ផ្ទះ (phteah) — house | 2026-01-01 | seen: 2026-06-01\n");

    const { stdout, code } = await runHook(dir);
    expect(code).toBe(0);
    const out = JSON.parse(stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
    const ctx = out.hookSpecificOutput.additionalContext;
    const due = ctx.split("Due for re-surfacing")[1];
    expect(due).toContain("teuk");        // stalest is due
    expect(due).not.toContain("phteah");  // fresher one is not, due=1
    expect(ctx).toContain("aspiration");  // km language notes came along
  });

  test("counts the untagged terms from the ledger it read", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      ledger: join(dir, "ledger.md"),
      due: 1,
      languages: [{ code: "km", name: "Khmer", domains: "everyday" }],
    }));
    writeFileSync(join(dir, "ledger.md"),
      "- km: ទឹក (teuk) — water | 2026-01-01 | seen: 2026-01-01\n" +
      "- km: ផ្ទះ (phteah) — house | 2026-01-01 | subj: home | seen: 2026-06-01\n");
    const { stdout } = await runHook(dir);
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext.split("Due for re-surfacing")[1])
      .toContain("1 of 2 terms untagged: km: ទឹក\n");
  });

  // 7c2, end to end: the count lives in a sidecar the hook owns, keyed by session.
  function twoTerms(): string {
    const dir = freshDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      ledger: join(dir, "ledger.md"),
      due: 1,
      languages: [{ code: "km", name: "Khmer", domains: "everyday" }],
    }));
    writeFileSync(join(dir, "ledger.md"),
      "- km: ទឹក (teuk) — water | 2026-01-01 | seen: 2026-01-01\n" +
      "- km: ផ្ទះ (phteah) — house | 2026-01-01 | seen: 2026-06-01\n");
    return dir;
  }
  // The due list only: the prompt's fixed script example is "ទឹក (teuk) — water",
  // so a match against the whole context passes whether or not teuk is due.
  const dueOf = (stdout: string): string =>
    JSON.parse(stdout).hookSpecificOutput.additionalContext.split("Due for re-surfacing")[1];

  test(`rotates a due item out after ${DORMANT_AFTER} sessions that did not use it`, async () => {
    const dir = twoTerms();
    const ids = Array.from({ length: DORMANT_AFTER }, (_, i) => `s${i}`);
    // The first session fires twice, as a compaction re-fire does; it counts once.
    for (const id of [ids[0], ...ids]) {
      const { stdout, code } = await runHook(dir, id);
      expect(code).toBe(0);
      expect(dueOf(stdout)).toContain("teuk");
    }
    const due = dueOf((await runHook(dir, "next")).stdout);
    expect(due).toContain("phteah");
    expect(due).not.toContain("teuk");
  });

  // Without it, the only observable was surfaced.json's {at, sessions: []}, which
  // a session read as a bug until it read the source (journal, 2026-09-24).
  test("says which item rotated, in the session that rotated it and in no other", async () => {
    const dir = twoTerms();
    const ids = Array.from({ length: DORMANT_AFTER }, (_, i) => `s${i}`);
    const runs = [ids[0], ...ids, "next"]; // ids[0] twice: a compaction re-fire
    const said: string[] = [];
    for (const id of runs) said.push(dueOf((await runHook(dir, id)).stdout));
    const at = runs.length - 2; // the last of ids: its showing is the one that rotates teuk
    said.forEach((due, i) => expect(due.includes("rotates to back")).toBe(i === at));
    expect(said[at]).toContain(`still due this session, then rotates to back (shown in ${DORMANT_AFTER} sessions since last use): km: ទឹក (teuk)`);
  });

  // The date is the sort key the list was built on: the sidecar after this showing's
  // count would date a just-rotated item today, at the head of a stalest-first list.
  test("a due line names the rotation it sorted by, not the one its own showing made", async () => {
    const dir = twoTerms();
    const prior = Array.from({ length: DORMANT_AFTER - 1 }, (_, i) => `s${i}`);
    writeFileSync(join(dir, "surfaced.json"), JSON.stringify({ "km\tទឹក": { at: "2026-03-01", sessions: prior } }));
    const due = dueOf((await runHook(dir, "last")).stdout);
    expect(due).toContain("ទឹក (teuk) — water  [untagged]  [last used 2026-01-01, rotated 2026-03-01]");
    expect(due).toContain("rotates to back"); // this showing did rotate it
  });

  // The mod sets the flag at SessionStart and injects at the first prompt that is
  // not a schedule's, so a loop session neither carries the terms nor counts them.
  test("a deferred SessionStart teaches nothing and counts nothing", async () => {
    const dir = twoTerms();
    for (let i = 0; i <= DORMANT_AFTER; i++) {
      const { stdout, code } = await runHook(dir, `s${i}`, { deferred: true });
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toEqual({});
    }
    expect(dueOf((await runHook(dir, "next")).stdout)).toContain("teuk");
  });

  test("--vocabulary hands the mod the context and the due terms, and counts the session", async () => {
    const dir = twoTerms();
    for (let i = 0; i < DORMANT_AFTER; i++) {
      const out = JSON.parse((await runHook(dir, `s${i}`, { args: ["--vocabulary"] })).stdout);
      expect(out.terms).toEqual(["km: ទឹក (teuk) — water"]);
      expect(out.context.split("Due for re-surfacing")[1]).toContain("teuk");
      expect(out.date).toBe(today()); // what the mod hands back as `since`
    }
    expect(dueOf((await runHook(dir, "next")).stdout)).not.toContain("teuk");
  });

  // The mod asks this before its hourly reminder; it is a read, so it counts no showing.
  test("--still-due answers from the ledger as it stands, and counts nothing", async () => {
    const dir = twoTerms();
    const terms = ["km: ទឹក (teuk) — water", "km: ផ្ទះ (phteah) — house"];
    const ask = async () => JSON.parse((await runHook(dir, "s0", {
      args: ["--still-due"], extra: { terms, since: "2026-06-01" },
    })).stdout);
    expect(await ask()).toEqual({ terms: [terms[0]] }); // phteah was stamped on `since`
    expect(existsSync(join(dir, "surfaced.json"))).toBe(false);
    unlinkSync(join(dir, "ledger.md"));
    expect(await ask()).toEqual({ terms: [] });
  });

  test("--vocabulary with nothing to teach answers {}", async () => {
    const { stdout, code } = await runHook(freshDir(), "s0", { args: ["--vocabulary"] });
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({});
  });

  test("a run with no session id counts nothing", async () => {
    const dir = twoTerms();
    for (let i = 0; i <= DORMANT_AFTER; i++) {
      expect(dueOf((await runHook(dir)).stdout)).toContain("teuk");
    }
  });

  test("a corrupt sidecar still teaches, and the next session repairs it", async () => {
    const dir = twoTerms();
    writeFileSync(join(dir, "surfaced.json"), "{{{ not json");
    const { stdout, code } = await runHook(dir, "s0");
    expect(code).toBe(0);
    expect(dueOf(stdout)).toContain("teuk");
    expect(() => JSON.parse(readFileSync(join(dir, "surfaced.json"), "utf8"))).not.toThrow();
  });

  // The contract that matters: a broken hook must cost the user a plain session,
  // never a blocked one.
  test("a malformed config still exits 0 with valid JSON", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "config.json"), "{{{ not json at all");
    const { stdout, code } = await runHook(dir);
    expect(code).toBe(0);
    expect(() => JSON.parse(stdout)).not.toThrow();
  });
});
