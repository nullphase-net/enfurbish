#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export type Language = { code: string; name: string; domains: string };
export type Config = {
  ledger: string;
  languages: Language[];
  /** Stale items re-surfaced per session. */
  due: number;
  /** New items introduced per session. 0 turns introduction off entirely. */
  fresh: number;
  /**
   * The hook's surfacing counts (`recordSurfaced`). Derived from the config dir,
   * never set by the user; absent means "read none", which is what tests want.
   */
  surfaced?: string;
};
export type Entry = {
  line: string;
  code: string;
  /** Everything between the language code and the first `|` — script, romanization, gloss. */
  term: string;
  introduced: string;
  seen: string;
  /**
   * What this term is ABOUT — `rf, hardware`, `family`, `math`. Empty when the
   * line carries no tag, which is most of the ledger and is fine: an untagged
   * item surfaces exactly as it always did.
   */
  subject: string;
};

const DEFAULT_DIR = join(homedir(), ".claude", "pastiche");

export function pasticheDir(): string {
  return process.env.PASTICHE_DIR || DEFAULT_DIR;
}

export function expandTilde(p: string): string {
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

export function loadConfig(dir = pasticheDir()): Config {
  const fallback: Config = {
    ledger: join(dir, "ledger.md"), languages: [], due: 5, fresh: 2, surfaced: join(dir, "surfaced.json"),
  };
  const path = join(dir, "config.json");
  if (!existsSync(path)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return {
      ledger: typeof raw.ledger === "string" ? expandTilde(raw.ledger) : fallback.ledger,
      languages: Array.isArray(raw.languages) ? raw.languages : fallback.languages,
      due: Number.isFinite(raw.due) ? raw.due : fallback.due,
      fresh: Number.isFinite(raw.fresh) ? raw.fresh : fallback.fresh,
      surfaced: fallback.surfaced,
    };
  } catch {
    // Malformed config must not break the session — fall back to defaults.
    return fallback;
  }
}

// A BCP 47 shape (`km`, `yue`, `pt-BR`), because config holds whatever the user
// names a language and `--add` writes it verbatim. `--add` refuses a code this
// cannot read back, so the two cannot drift apart again.
const CODE = /^- ([a-z]{2,3}(?:-[A-Za-z0-9]+)*): /;
const DATE = /(\d{4}-\d{2}-\d{2})/;
const SEEN = /seen: (\d{4}-\d{2}-\d{2})/;
// Lazy + lookahead so the capture stops before the space that separates it
// from the next ` | ` field. A greedy `[^|]+` swallows that space, and a
// re-tag then writes `subj: x| seen:` — the separator silently degrades.
const SUBJ = /subj: ([^|]+?)(?=\s*\||\s*$)/;
/** A `key: value` field, as opposed to the free-text marks field. */
const NAMED = /^\w+:\s/;

/**
 * Parse ledger lines of the shape:
 *   `- km: ទឹក (teuk) — water | 2026-08-05 | ✓✓ | subj: family | seen: 2026-08-12`
 * The marks and `subj:` fields are both optional. A line with no `seen:` falls back to its
 * introduce date, so a hand-written line is never invisible to the sort.
 */
export function parseLedger(text: string): Entry[] {
  const out: Entry[] = [];
  for (const line of text.split("\n")) {
    const code = CODE.exec(line);
    if (!code) continue;
    const parts = line.split(" | ");
    const introduced = DATE.exec(parts[1] ?? "")?.[1] ?? "";
    out.push({
      line,
      code: code[1],
      term: parts[0].slice(code[0].length).trim(),
      introduced,
      seen: SEEN.exec(line)?.[1] ?? introduced,
      subject: SUBJ.exec(line)?.[1].trim() ?? "",
    });
  }
  return out;
}

/**
 * Stalest-first by rotation date: `seen:`, or the date the item went dormant
 * if that is later. Ties keep ledger order (Array.sort is stable), so the
 * selection is deterministic for a given file and sidecar.
 *
 * An item the session used gets today's `seen:` and drops to the back. One it
 * was shown and never used drops back after `DORMANT_AFTER` sessions instead
 * of heading the list forever — ប៉ា did, 2026-09-02 to 2026-09-24.
 */
export function stalest(entries: Entry[], n: number, surfaced: Surfaced = {}): Entry[] {
  return entries
    .map(e => ({ e, at: rotation(e, surfaced) }))
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(0, n)
    .map(x => x.e);
}

/**
 * Which of a brief's `terms` (`<code>: <term>`) are still owed: in the ledger, and with
 * no copy stamped on `since`, the brief's date, or later. The hourly reminder named the
 * brief's list as it stood, and 107 of 149 to 2026-12-23 named a term the session had
 * already used (symbion 896021-8b3); a ledger reset mid-session left it naming terms no
 * ledger held. Matched by `termOf`, never a needle: a term the ledger dropped would
 * else resolve to another that contains it. With no `since` only the missing are dropped.
 */
export function stillDue(text: string, terms: string[], since: string): string[] {
  const entries = parseLedger(text);
  return terms.flatMap(t => {
    const [asked] = parseLedger(`- ${t}`);
    const hits = entries.filter(e => asked && termOf(e) === termOf(asked));
    return !hits.length || (since && hits.some(e => e.seen >= since)) ? [] : [`${hits[0].code}: ${hits[0].term}`];
  });
}

/** Sessions that may show an item without using it before it rotates to the back. */
export const DORMANT_AFTER = 3;

/**
 * Per term: the date its count started (or it last rotated), and the sessions
 * that have shown it since. Keyed by `termOf`, so a tag, a ✓, a new gloss or a
 * merged copy keeps the count. Until 2026-10-01 the key was the whole body, and
 * the 2026-09-29 `--dedupe` dropped every merged copy's count.
 */
export type Surfaced = Record<string, { at: string; sessions: string[] }>;

export function rotation(e: Entry, s: Surfaced): string {
  const at = s[termOf(e)]?.at;
  return typeof at === "string" && at > e.seen ? at : e.seen;
}

/**
 * Count one session against each item it was shown. The item whose count
 * reaches `DORMANT_AFTER` rotates to the back, dated `date`, as if a session
 * had used it then; it comes back when everything else has rotated past it.
 *
 * Sessions, not hook runs: a compaction or resume re-fires the hook under the
 * same session_id and counts once. A `seen:` later than the record means a
 * session used the item, so the count starts over.
 *
 * ponytail: dates, not timestamps — an item used on the same day its count
 * started does not reset it. Only a ledger small enough to show an item twice
 * in one day can hit that; store timestamps if one does.
 * ponytail: never pruned. At most one record per term ever shown, so it is
 * bounded by the ledger; dead records (`at` older than `seen:`) are ignored.
 */
export function recordSurfaced(s: Surfaced, shown: Entry[], sessionId: string, date: string): Surfaced {
  const next = { ...s };
  for (const e of shown) {
    const k = termOf(e);
    const prev = next[k];
    const rec = prev && Array.isArray(prev.sessions) && prev.at >= e.seen
      ? prev
      : { at: e.seen, sessions: [] as string[] };
    if (rec.sessions.includes(sessionId)) continue;
    const sessions = [...rec.sessions, sessionId];
    next[k] = sessions.length >= DORMANT_AFTER ? { at: date, sessions: [] } : { at: rec.at, sessions };
  }
  return next;
}

/**
 * The shown items `recordSurfaced` just sent to the back: their rotation date
 * moved. The hook names them, since the sidecar's post-rotation `sessions: []`
 * read to a session as a bug until it read the source.
 */
export function rotatedBy(before: Surfaced, after: Surfaced, shown: Entry[]): Entry[] {
  return shown.filter(e => rotation(e, after) > rotation(e, before));
}

/** Missing, unreadable or malformed reads as empty: the counts are a hint, never a gate. */
export function loadSurfaced(path?: string): Surfaced {
  if (!path || !existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? byTerm(raw) : {};
  } catch {
    return {};
  }
}

/**
 * Re-key a sidecar written as `<code>: <whole body>`: an orphaned record would
 * put every rotated item back at the head of the due list at once. Where several
 * old keys name one term, the latest `at` wins, the newest state the term was in.
 * The hook saves what it loaded, so the first fire after this rewrites the file.
 */
function byTerm(s: Surfaced): Surfaced {
  const out: Surfaced = {};
  for (const [k, rec] of Object.entries(s)) {
    const code = CODE.exec(`- ${k}`);
    const key = code ? termOf({ code: code[1], term: k.slice(code[0].length - 2) } as Entry) : k;
    if (!(key in out) || String(rec?.at) > String(out[key]?.at)) out[key] = rec;
  }
  return out;
}

/**
 * The hook is the only writer. It is not the ledger: every ledger write still
 * goes through the CLI, and this file holds nothing a session should read.
 *
 * ponytail: read-modify-write with no lock. Two sessions starting in the same
 * instant can lose one count, which costs an item one more showing.
 */
export function saveSurfaced(path: string, s: Surfaced): void {
  writeAtomic(path, `${JSON.stringify(s)}\n`);
}

/**
 * Rewrite `seen:` to `date` on every line of the term `needle` names.
 * A hand-written line with no `seen:` gets one, as `mark()` and `tag()` do: left
 * alone it read as "already current" while the due list kept its introduce date.
 */
export function restamp(text: string, needle: string, date: string): string {
  const hit = new Set(matchingLines(text, needle));
  return text
    .split("\n")
    .map(l => {
      if (!hit.has(l)) return l;
      return SEEN.test(l) ? l.replace(SEEN, `seen: ${date}`) : `${l} | seen: ${date}`;
    })
    .join("\n");
}

/**
 * Prepend a ✓ to the marks field and restamp, on every line of the term
 * `needle` names — marking only ever happens because the item was just used.
 *
 * The marks field is optional and free text (`✓✓ family baseline`), so a line
 * without one gets it inserted before `seen:`, and a hand-written line with no
 * `seen:` at all gets both appended. Marks accumulate and are never decayed;
 * `seen:` is what drives selection.
 */
export function mark(text: string, needle: string, date: string): string {
  const hit = new Set(matchingLines(text, needle));
  return text
    .split("\n")
    .map(l => {
      if (!hit.has(l)) return l;
      const m = markLine(l, "✓");
      return SEEN.test(m) ? m.replace(SEEN, `seen: ${date}`) : `${m} | seen: ${date}`;
    })
    .join("\n");
}

/** Prepend `sym` to a line's marks field, inserting the field when there is none; `seen:` is untouched. */
function markLine(l: string, sym: string): string {
  const parts = l.split(" | ");
  // The marks slot is the first field after the introduce date that is not
  // a named `key: value` one (`subj:`, `seen:`), so a tag never collects a mark.
  let i = 2;
  while (i < parts.length && NAMED.test(parts[i])) i++;
  if (i < parts.length) parts[i] = `${sym}${parts[i]}`;
  else parts.splice(2, 0, sym);
  return parts.join(" | ");
}

/**
 * Set (or replace) the `subj:` tag on every line of the term `needle` names.
 *
 * It exists because the tag has to reach the ~20 items already in rotation, and
 * those lines were written before the field did. A field with no writer for the
 * lines that predate it is a field that stays empty forever.
 */
export function tag(text: string, needle: string, subject: string): string {
  const hit = new Set(matchingLines(text, needle));
  return text
    .split("\n")
    .map(l => (hit.has(l) ? tagLine(l, subject) : l))
    .join("\n");
}

/**
 * Add `sense` to the gloss on every line of the term `needle` names, or with `replace`
 * swap the gloss for it. The head stays, so `termKey` and the dormancy count do too.
 *
 * A repeat `--add` keeps the stored gloss: a reworded gloss is not a new sense and the
 * code cannot tell them apart, so a second sense takes this explicit act (owner's call,
 * 2026-11-09). Until it existed a term used as a crawler stayed glossed "tracker", and
 * the prompt's false-friend rule then argued against the very use the session made.
 */
export function gloss(text: string, needle: string, sense: string, replace = false): string {
  const hit = new Set(matchingLines(text, needle));
  return text
    .split("\n")
    .map(l => {
      if (!hit.has(l)) return l;
      const [first, ...rest] = l.split(" | ");
      const code = CODE.exec(first)![0];
      const body = first.slice(code.length);
      const was = glossOf(body);
      const next = replace || !was ? sense
        : was.toLowerCase().includes(sense.toLowerCase()) ? was : `${was}; ${sense}`;
      return [`${code}${headOf(body)} — ${next}`, ...rest].join(" | ");
    })
    .join("\n");
}

/**
 * A term's body around its parenthetical: `ទឹក`, ` (teuk)`, ` — water`; the middle is ""
 * when there is none. Undefined for a correction, whose head is `wrong → right`: after
 * a parenthetical the arrow follows it and setting the note would drop the right form,
 * and with none the note would land after the right form. All 9 arrow heads on 2026-12-01
 * were corrections. Parens nest one level, and the note may hold ` — `: three km lines did.
 */
function splitParen(body: string): [string, string, string] | undefined {
  const key = termKey(body);
  if (!body.startsWith(key) || headOf(body).includes(" → ")) return undefined;
  const m = /^(?: \((?:[^()]|\([^()]*\))*\))?(?= — |$)/.exec(body.slice(key.length));
  return m ? [key, m[0], body.slice(key.length + m[0].length)] : undefined;
}

/** Where a parenthetical's notes start, after its romanization: `(baay — long vowel; family: "baeey")`. */
const NOTE = / — |;| \/ | \(/;

/**
 * Set the romanization on every line of the term `needle` names: the parenthetical's
 * text up to its first `NOTE` separator. The notes after it stay; they hold the heard
 * forms the Khmer rules say to keep (4 of 137 parentheticals on 2026-12-01), and
 * `--dedupe` already lost three. `termKey` drops the parenthetical, so a repeat `--add`
 * with a fixed form is a dupe and keeps the old one; `vinh` for `viny` stayed (symbion
 * 003757-551). The term, and so the dormancy count's key, does not move. A line
 * `splitParen` cannot split is left as it is.
 */
export function romanize(text: string, needle: string, form: string): string {
  const hit = new Set(matchingLines(text, needle));
  return text
    .split("\n")
    .map(l => {
      if (!hit.has(l)) return l;
      const [first, ...rest] = l.split(" | ");
      const code = CODE.exec(first)![0];
      const parts = splitParen(first.slice(code.length));
      if (!parts) return l;
      const inner = parts[1].slice(2, -1);
      const at = inner.search(NOTE);
      return [`${code}${parts[0]} (${form}${at < 0 ? "" : inner.slice(at)})${parts[2]}`, ...rest].join(" | ");
    })
    .join("\n");
}

/**
 * A gloss's senses, for telling a second sense from a rewording: lowercased, parentheticals
 * dropped, split at `;` `,` `/` and " or ", a leading article cut. Each part earned its
 * place on the 1538-add replay: without the article cut 57 fired, without the split 246,
 * keeping parentheticals 346; cutting a leading "also" changed nothing. A `lit. '…'` part
 * goes too, up to its `;` since the quote may hold commas: it is no sense, and "lit. 'the
 * rounding'" beside "fillet" hid the hint from an --add of "rounding".
 */
function senses(gloss: string): string[] {
  return gloss.toLowerCase().replace(/\([^)]*\)/g, "").replace(/\blit\.[^;]*/g, "").split(/[;,/]| or /)
    .map(s => s.trim().replace(/^(the|a|an|to) /, "")).filter(Boolean);
}

/** A term's gloss: its text after the first ` — `, "" when it has none. */
function glossOf(body: string): string {
  const i = body.indexOf(" — ");
  return i < 0 ? "" : body.slice(i + 3).trim();
}

/** A subject's comma-separated parts, trimmed: what `dedupe` unions and `--tag` will not drop unasked. */
export function subjectParts(subject: string): string[] {
  return subject.split(",").map(s => s.trim()).filter(Boolean);
}

/**
 * What makes two subject parts one on a repeat `--add`: case, a hyphen or underscore for a
 * space, a plural `s`. `la cola` held `queues` and gained `queue`. Replaying the past
 * repeats folds 14 parts, each a true near form. Three letters before the `s`, so `c` and
 * `cs`, or `io` and `ios`, stay two.
 * shortcut: no `-es` or `-ies` plural, since none of the 14 needed one; add it when one does.
 */
function partKey(part: string): string {
  return part.toLowerCase().replace(/[-_\s]+/g, " ").replace(/(?<=...)s$/, "");
}

function tagLine(l: string, subject: string): string {
  if (SUBJ.test(l)) return l.replace(SUBJ, `subj: ${subject}`);
  if (!SEEN.test(l)) return `${l} | subj: ${subject}`;
  const parts = l.split(" | ");
  return [...parts.slice(0, -1), `subj: ${subject}`, parts.at(-1)].join(" | ");
}

/**
 * Every entry line of the one term `needle` names, or none. The writers above
 * rewrite exactly these, so the CLI uses it to tell "nothing matched" apart from
 * "matched, already current" — a rewrite that changes no bytes is otherwise
 * indistinguishable from a miss, and reporting it as one loses real state.
 *
 * A needle names a term (`termKey`), and all of a term's lines move together.
 * The exact term first; else a substring of exactly one term's text (`teuk`),
 * which then resolves to all of that term's lines. A substring spanning several
 * terms names none of them (`termsContaining` says which, for the report). Until
 * 2026-09-26 this was a substring of the whole line, which failed both ways: a
 * mark on `អរគុណ (arkun)` left `អរគុណ (arkun / awkun)` due, and replaying 54
 * real calls, 7 restamped 16 lines of other terms — `la red` moved
 * `la redirección` and `la redundancia` out of the due list unused.
 *
 * Between the two, the exact term with its edge punctuation dropped, when that
 * names one term: `ve` is `¡ve!`, and as a substring it is in 91 terms (#46f0f6).
 */
export function matchingLines(text: string, needle: string): string[] {
  const [entries, bare] = scope(parseLedger(text), needle);
  const want = termKey(bare);
  let key: string | undefined = entries.some(e => termKey(e.term) === want) ? want : undefined;
  if (key === undefined && unpunctuated(want)) {
    const terms = [...new Set(entries.map(e => termKey(e.term)).filter(k => unpunctuated(k) === unpunctuated(want)))];
    if (terms.length === 1) key = terms[0];
  }
  if (key === undefined) {
    const terms = termsContaining(entries, bare);
    if (terms.length === 1) key = terms[0];
  }
  return key === undefined ? [] : entries.filter(e => termKey(e.term) === key).map(e => e.line);
}

/** Each correction, as `<code>: <wrong> → <right>`, whose right form is the term on `line`. */
function correctionsEndingIn(text: string, line: string): string[] {
  const [e] = parseLedger(line);
  const key = termKey(e.term);
  return [...new Set(parseLedger(text)
    .filter(c => c.code === e.code && termKey(c.term).split(" → ")[1] === key)
    .map(c => `${c.code}: ${termKey(c.term)}`))];
}

/**
 * A term without the punctuation at its edges: `¡ve!` → `ve`. Marks (`\p{M}`) are
 * kept, because a Khmer word ends in a vowel sign: `ញ៉ាំ` is ញ plus three of them.
 */
function unpunctuated(key: string): string {
  return key.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "");
}

/** The distinct terms whose text contains `needle`, in ledger order. */
export function termsContaining(entries: Entry[], needle: string): string[] {
  const [scoped, bare] = scope(entries, needle);
  return [...new Set(scoped.filter(e => e.term.includes(bare)).map(e => termKey(e.term)))];
}

/**
 * A needle may lead with its language, as every due line does (`es: la red — network`),
 * and pasting one back is the natural first call: until 2026-10-01 it matched nothing,
 * six consecutive calls in one session. The code confines the search to that language;
 * the rest of the line is cut at the gloss by `termKey`, brackets and all.
 */
function scope(entries: Entry[], needle: string): [Entry[], string] {
  const code = CODE.exec(`- ${needle}`);
  return code ? [entries.filter(e => e.code === code[1]), needle.slice(code[0].length - 2)] : [entries, needle];
}

/**
 * Render a ledger line. The only place the on-disk format is written.
 * `marks` seeds the optional third field — `✗` for a correction, so a later
 * `mark()` reads `✓✗`: got it wrong once, right since. `subject` seeds `subj:`,
 * which always follows the marks so `mark()` can find the marks by position.
 * `seen` defaults to the introduce date; only `dedupe` passes another.
 */
export function formatEntry(
  code: string,
  body: string,
  date: string,
  marks?: string,
  subject?: string,
  seen = date,
): string {
  const fields = [body, date];
  if (marks) fields.push(marks);
  if (subject) fields.push(`subj: ${subject}`);
  fields.push(`seen: ${seen}`);
  return `- ${code}: ${fields.join(" | ")}`;
}

/**
 * Merge each term's copies (`sameTerm`'s key: language + `termKey`) into the first
 * copy, in place. It keeps its gloss and introduce date and takes the latest `seen:`,
 * the longest marks (one pre-0.8.0 `--mark` stamped every copy at once, so a sum
 * over-counts) and every copy's subject parts, in order. The first gloss is the
 * original, and across the biggest groups the broader one: `el umbral` is
 * "threshold" there and "the 16384-byte threshold" last, and the first `el registro`
 * carries its false-friend note (owner's choice, 2026-09-29). Lines are appended, so
 * the first copy is the earliest: all 79 real groups ran in date order. The other
 * glosses survive only in the ledger's own history.
 *
 * `--add` stopped minting copies in 0.8.0, and these were left in place then because
 * they had cost the due list nothing. On 2026-09-29 79 terms still held 193 extra
 * lines, and one term (el intento) took 2 of 5 due slots.
 */
export function dedupe(text: string): { text: string; merged: string[] } {
  const lines = text.split("\n");
  const byTerm = new Map<string, number[]>();
  lines.forEach((l, i) => {
    const e = parseLedger(l)[0];
    if (!e) return;
    byTerm.set(termOf(e), [...(byTerm.get(termOf(e)) ?? []), i]);
  });
  const drop = new Set<number>();
  const merged: [string, number][] = [];
  for (const idx of byTerm.values()) {
    if (idx.length < 2) continue;
    const es = idx.map(i => parseLedger(lines[i])[0]);
    const [first] = es;
    const marks = es
      .map(e => e.line.split(" | ").slice(2).filter(f => !NAMED.test(f)).join(""))
      .reduce((a, b) => (b.length > a.length ? b : a));
    const subject = [...new Set(es.flatMap(e => subjectParts(e.subject)))];
    lines[idx[0]] = formatEntry(
      first.code,
      first.term,
      first.introduced,
      marks || undefined,
      subject.join(", ") || undefined,
      es.map(e => e.seen).sort().at(-1),
    );
    for (const i of idx.slice(1)) drop.add(i);
    merged.push([headOf(first.term), idx.length]);
  }
  return {
    text: lines.filter((_, i) => !drop.has(i)).join("\n"),
    merged: merged.sort((a, b) => b[1] - a[1]).map(([h, n]) => `${h} ×${n}`),
  };
}

/**
 * Render a correction body: what they said, what it should be, and why.
 *
 * Corrections live in the ledger rather than in `languages/<code>.md` because
 * they need rotation. The notes files are invariant facts about the language;
 * a correction is a fact about this learner, and it should keep surfacing until
 * it sticks and then rotate out on its own. The wrong form is kept because it is
 * the half that predicts the next mistake.
 */
export function formatCorrection(wrong: string, right: string, rule: string): string {
  return `${wrong} → ${right} — ${rule}`;
}

export function buildContext(opts: {
  cfg: Config;
  due: Entry[];
  /** The due items this session's showing rotated to the back (`rotatedBy`). */
  rotated?: Entry[];
  /** `untaggedCount` over the whole ledger; rendered only when some are untagged. */
  untagged?: { n: number; of: number; names: string };
  /** The sidecar `due` was sorted by, read before this showing was counted. */
  surfaced?: Surfaced;
  notes: string;
  pluginRoot: string;
}): string {
  const { cfg, due, rotated = [], untagged, surfaced = {}, notes, pluginRoot } = opts;
  const langs = cfg.languages.length
    ? cfg.languages.map(l => `- ${l.name} (${l.code}) — ${l.domains}`).join("\n")
    : "- (none configured — see the plugin README)";
  // The list sorts by rotation, so a line says when that passed its last use: printed
  // alone, `last used` read as unsorted (09-23, 10-05, 10-16, 09-23; symbion 857247-06c).
  const dueList = due.length
    ? due.map(e => {
        const r = rotation(e, surfaced);
        return `  - ${e.code}: ${e.term}  [${e.subject || "untagged"}]  [last used ${e.seen}${r > e.seen ? `, rotated ${r}` : ""}]`;
      }).join("\n")
    : "  (nothing due yet — the ledger is empty or not created; the first terms you\n" +
      "   introduce start it)";
  // "rotated to back", under a list still headed by the item, left a session unsure whether to use it.
  const rotatedLine = rotated.length
    ? `\n  still due this session, then rotates to back (shown in ${DORMANT_AFTER} sessions since last use): ` +
      rotated.map(e => `${e.code}: ${headOf(e.term)}`).join(", ")
    : "";
  const untaggedLine = untagged?.n ? `\n  ${untagged.n} of ${untagged.of} terms untagged: ${untagged.names}` : "";
  const freshRule = cfg.fresh > 0
    ? `\nIntroduce up to ${cfg.fresh} new term${cfg.fresh === 1 ? "" : "s"} per session, drawn from what the work is
actually about. Run --add on a term before you teach it, not after: the first
words a session reaches for are often in the ledger already. A \`not new:\` answer
means the term was not new and spent none of this budget, so pick another and
add that one. A hunch that they already have a term is no reason to withhold it:
--add neither duplicates nor stamps a repeat, so checking one costs nothing and
skipping one can cost them the word. If you use a repeat anyway, --seen it. This
budget is separate from the due list — reinforcement never crowds it out. No
natural opening, though, means spend less; filler is worse than silence.\n`
    : "";

  return `# pastiche — ambient language infusion

Weave a few terms per session into your responses, tied to whatever the work
actually is. Steady drip, not quizzing. Never turn the session into a lesson.

Languages, and when to reach for each:
${langs}

Re-surface the due items listed below — that is what the learner is forgetting
right now. Re-teach without ceremony; forgetting is expected, not a failure.

A due item the session gives no opening is a scheduling mismatch, not a retention
failure. Leave it due rather than forcing it: after ${DORMANT_AFTER} sessions without
use it moves to the back of the queue on its own. The test is the one the new-term
budget already uses: does this session's work touch the term's subject.

The bracket after a due term IS that subject — [rf, hardware], [family]. Read it
and answer the test; don't re-derive the subject from the gloss when the line already
says it. [untagged] means nobody has tagged it yet, not that it has no subject: derive
it as before, and tag it with --tag once you know. Tag what you add, too — an untagged
addition is the next session re-deriving what this one already knew.

A term fits only where its gloss fits. A due word that looks like the English word
your sentence needs but glosses differently is a false friend: the shape is the
trap, not the opening. Use it in the glossed meaning or leave it due.
${freshRule}
When the learner uses a term themselves, unprompted, they are priming you:
- Already in the ledger → append a ✓ to its line and restamp it.
- Not in the ledger → they already have it. Append it with a ✓. Confirm or
  correct in a clause and move on; never teach it back at them.

When they correct you — a wrong form, a bad ending, a mangled tense — record it.
That is the highest-value signal this system gets, and it is not vocabulary: the
wrong form is kept next to the right one because it is what predicts the next
mistake. A correction rotates like any other entry; --mark it once you get it right.

Non-Latin scripts: always script + informal phonetic romanization + gloss —
ទឹក (teuk) — water. Romanization is load-bearing; use informal phonetic
romanization, not academic transliteration.
Idioms and proverbs: literal translation AND actual meaning, always.

When something is finished, close with a one-line recap: one target language,
then its English translation. Target language + English — never two target
languages, and never the target language alone.
${notes}
Ledger: ${cfg.ledger}

Due for re-surfacing (stalest first):
${dueList}${rotatedLine}${untaggedLine}

Write the ledger with these, never by editing the file — they own the format:
  P=${join(pluginRoot, "lib", "pastiche.ts")}
  bun run $P --seen "<term>"                 # used it — rotates it out
  bun run $P --mark "<term>"                 # they used it right — ✓ and rotate
  bun run $P --add <code> "<term> — <gloss>" [subject]   # new or primed item; a repeat is reported, not stamped
  bun run $P --add <code> - [subject]        # ...or several, one per stdin line;
                                             #   "el hilo — thread [concurrency]" tags that line alone
  bun run $P --tag "<term>" "<subject>"      # set a term's subject; dropping a stored part takes --replace
  bun run $P --gloss "<term>" "<sense>"      # add a sense its gloss lacks; --replace swaps the gloss
  bun run $P --romanize "<term>" "<form>"    # replace its romanization; notes after it stay
  bun run $P --correct <code> "<wrong>" "<right>" "<rule>"   # they corrected you`;
}

/** Read `languages/<code>.md` for each configured language, concatenated. */
export function loadNotes(pluginRoot: string, cfg: Config): string {
  const chunks: string[] = [];
  for (const l of cfg.languages) {
    const p = join(pluginRoot, "languages", `${l.code}.md`);
    if (!existsSync(p)) continue;
    try {
      chunks.push(readFileSync(p, "utf8").trim());
    } catch {
      /* unreadable reference file is not worth failing a session over */
    }
  }
  return chunks.length ? `\n${chunks.join("\n\n")}\n` : "";
}

/** The term itself, without its gloss — `la red` out of `la red — network`. */
export function headOf(body: string): string {
  return body.split(" — ")[0].trim();
}

/**
 * What makes two lines the same term: the head with any parenthetical dropped.
 * The parenthetical is a romanization or a note, and neither is the term:
 * `អរគុណ (arkun)` and `អរគុណ (arkun / awkun)` are one word, and so are
 * `តូច (toch)` and `តូច (toch; final ch unreleased)`. On 2026-09-24 three km
 * terms were split this way across 657 entries; no es term was.
 */
export function termKey(body: string): string {
  return headOf(body).split(" (")[0].trim();
}

/** One term across its copies: the language and the `termKey`. */
export function termOf(e: Entry): string {
  return `${e.code}\t${termKey(e.term)}`;
}

/**
 * Terms with no `subj:` on any copy, out of all terms. Two sessions each tagged five
 * and neither could see how many remained (journal #ec85f2). Terms, not lines: 3
 * legacy groups carried the tag on an older copy only. `names` is the first three, as
 * `--tag` takes them: "1 of 399" alone sent the reader to the ledger to find the one.
 */
export function untaggedCount(entries: Entry[]): { n: number; of: number; names: string } {
  const tagged = new Map<string, boolean>();
  for (const e of entries) tagged.set(termOf(e), (tagged.get(termOf(e)) ?? false) || !!e.subject);
  const bare = [...new Set(entries.filter(e => !tagged.get(termOf(e))).map(e => `${e.code}: ${termKey(e.term)}`))];
  return {
    n: bare.length, of: tagged.size,
    names: bare.slice(0, 3).join(", ") + (bare.length > 3 ? `, +${bare.length - 3} more` : ""),
  };
}

/**
 * Every ledger line for the same language and the same term (`termKey`).
 * This is the check `text.includes(body)` cannot make: nine sessions wrote nine
 * glosses of `el registro` and each one looked new. All of them, not the first,
 * because copies have to rotate together.
 */
export function sameTerm(text: string, code: string, body: string): string[] {
  const key = termKey(body);
  return parseLedger(text)
    .filter(e => e.code === code && termKey(e.term) === key)
    .map(e => e.line);
}

/**
 * The LOCAL calendar date, not the UTC one.
 *
 * `toISOString()` rolls over at UTC midnight, which is 19:00 CDT — so an evening
 * session stamped every entry it wrote with tomorrow's date, and `seen:` drives
 * rotation, so an 8pm term outranked a 9am term that was genuinely newer.
 * Measured 2026-08-18 22:07 CDT and again 2026-09-08 23:00 CDT.
 */
export function today(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Write via temp file + rename, the same way `journal-append.ts` and
 * `affirm.ts` do. Used for the ledger and the hook's sidecar. The ledger has
 * concurrent writers in practice — another
 * session appended six entries to it mid-review on 2026-09-08 — and a bare
 * `writeFileSync` can be observed truncated. This closes the truncation half;
 * the lost-update window is narrowed, not eliminated.
 */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw e;
  }
}

const USAGE = `usage: pastiche.ts [--due <n>]
       --seen "<term>"              restamp: used it, rotate it out
       --mark "<term>"              ✓ and restamp: they used it correctly
       --add <code> "<term> — <gloss>" [subject]
       --add <code> - [subject]     read one "<term> — <gloss>" per line from stdin;
                                    the subject tags every line but one ending in
                                    its own: "el hilo — thread [concurrency]"
       --tag "<term>" "<subject>" [--replace]
                                    set what an existing term is about; a subject
                                    that drops a stored part takes --replace
       --gloss "<term>" "<sense>" [--replace]
                                    add a sense the gloss lacks; --replace
                                    swaps the gloss for it
       --romanize "<term>" "<form>"  replace the romanization in the parentheses
                                    after the term; notes after it are kept
       --correct <code> "<wrong>" "<right>" "<rule>"
       --dedupe                     merge each term's copies into one line
       --path`;

/**
 * ponytail: "not found" exits 0 per repo convention — the caller is a session
 * reading stdout, not a shell branching on $?. Only arg misuse exits 2.
 */
export function main(
  args: string[],
  cfg = loadConfig(),
  emit: (s: string) => void = s => void process.stdout.write(`${s}\n`),
  stdin: () => string = () => readFileSync(0, "utf8"),
): number {
  const flag = args[0];
  const out = (s: string) => void emit(s);
  const read = () => (existsSync(cfg.ledger) ? readFileSync(cfg.ledger, "utf8") : "");
  const usage = (): number => (process.stderr.write(`${USAGE}\n`), 2);

  // Every verb ends on one line that holds its outcome and the stored term, with any
  // detail above it. Sessions keep the end of the output: 380 of 656 calls to 2026-12-23
  // piped to `tail` or `head`, and in 62 of 204 sessions that cut the outcome off, so a
  // refused --tag and an unchanged --seen read as the same `have:` line (symbion 496582-b7d).
  const edit = (fn: typeof restamp, verb: string, arg = today(), was?: (line: string) => string): number => {
    const needle = args[1];
    if (!needle) return usage();
    const before = read();
    if (!before) return out(`no ledger at ${cfg.ledger} — --add starts one`), 0;

    const hits = matchingLines(before, needle);
    if (!hits.length) {
      const entries = parseLedger(before);
      const names = (terms: string[]) => terms.slice(0, 3).map(t => {
        const e = entries.find(x => termKey(x.term) === t)!;
        return `${e.code}: ${headOf(e.term)}`;
      }).join(", ") + (terms.length > 3 ? `, +${terms.length - 3} more` : "");
      const terms = termsContaining(entries, needle);
      if (terms.length > 1) {
        return out(`ambiguous ${JSON.stringify(needle)}: ${terms.length} terms contain it — name one: ${names(terms)}`), 0;
      }
      // Retry on the leading token, after any code, and show what it nearly hit.
      const code = CODE.exec(`- ${needle}`)?.[0].slice(2) ?? "";
      const head = code + needle.slice(code.length).split(" ")[0];
      const near = head === needle ? [] : termsContaining(entries, head);
      return out(`no match ${JSON.stringify(needle)} in ${entries.length} entries${near.length ? `; near: ${names(near)}` : ""}`), 0;
    }

    const after = fn(before, needle, arg);
    const n = hits.length > 1 ? ` (${hits.length} lines)` : "";
    // A correction's right form is often a term of its own: `--seen "buenos días"` restamped
    // the greeting and left `buenas días → buenos días` due (symbion 749059-09b; a --tag did
    // the same, journal #d8b2c4). The arrow form is the correction's own name.
    const also = correctionsEndingIn(before, hits[0])
      .map(k => `; correction ${JSON.stringify(k)} ends in this term: name it that way to reach it`).join("");
    // Worded as the success it is: the state asked for is the state on disk.
    // "nothing to change" read to sessions as a failure. The line itself goes out
    // with it, whole — its stamp is at the end — so a due list that disagrees can
    // be checked against the disk. Which session wrote the stamp is not recorded.
    if (before === after) return out(`already current${n}: ${hits[0].slice(2)}${also}`), 0;
    writeAtomic(cfg.ledger, after);
    // What the write replaced, when it replaced something: a retag dropped the old
    // subject and printed only the new line (journal #3895c2).
    const prev = was?.(hits[0]);
    if (prev) out(`  was: ${prev}`);
    // The line it landed on: a fragment that resolves to one term (`teuk`) is only
    // checkable if the output names the term it resolved to.
    return out(`${verb}${n}: ${fn(hits[0], needle, arg).slice(2)}${also}`), 0;
  };

  if (flag === "--path") return out(cfg.ledger), 0;
  if (flag === "--seen") return edit(restamp, "restamped");
  if (flag === "--mark") return edit(mark, "✓");
  if (flag === "--tag") {
    if (!args[2] || args.slice(1, 3).includes("--replace")) return usage();
    // A retag that drops a stored part takes --replace. A due list snapshotted at
    // session start showed a term [untagged] after another session tagged it, and a
    // chained `--seen && --tag` overwrote 'software, ops' unread: 4 of the 9 replacing
    // calls in local transcripts (journal #81d2a9). Widening drops nothing, so it passes.
    const before = read();
    const hits = before ? matchingLines(before, args[1]) : [];
    const keep = new Set(subjectParts(args[2]).map(p => p.toLowerCase()));
    const dropped = [...new Set(hits.flatMap(l => subjectParts(parseLedger(l)[0]?.subject ?? "")))]
      .filter(p => !keep.has(p.toLowerCase()));
    if (dropped.length && args[3] !== "--replace") {
      return out(`refused ${JSON.stringify(args[1])} -> ${args[2]}: would drop ${dropped.join(", ")} (--replace drops ${dropped.length === 1 ? "it" : "them"}); have: ${hits[0].slice(2)}`), 0;
    }
    return edit(tag, "tagged", args[2], l => parseLedger(l)[0]?.subject ?? "");
  }
  if (flag === "--gloss") {
    if (!args[2] || args.slice(1, 3).includes("--replace")) return usage();
    // ` | ` separates a line's fields: a gloss holding one would split the line.
    if (/ \| |\n/.test(args[2])) return out(`refused ${JSON.stringify(args[2])}: " | " separates the ledger's fields`), 0;
    const replace = args[3] === "--replace";
    return edit(
      (t, n, s) => gloss(t, n, s, replace), replace ? "reglossed" : "glossed", args[2],
      replace ? l => glossOf(parseLedger(l)[0]?.term ?? "") : undefined,
    );
  }
  if (flag === "--romanize") {
    if (!args[2] || args.length > 3) return usage();
    // A paren would end the parenthetical early, ` | ` would split the line's fields, and
    // a `NOTE` separator would read as the start of a note on the next --romanize.
    if (/[()\n;]| \| | — | \/ /.test(args[2])) {
      return out(`refused ${JSON.stringify(args[2])}: give the romanization bare, without ( ) ; " / " " — " or " | "; notes after it are kept`), 0;
    }
    const before = read();
    const odd = (before ? matchingLines(before, args[1]) : []).find(l => !splitParen(parseLedger(l)[0]?.term ?? ""));
    if (odd) {
      return out(`refused ${JSON.stringify(args[1])}: a correction, or no "<term> (<form>) — <gloss>" shape to set it in; have: ${odd.slice(2)}`), 0;
    }
    return edit(romanize, "romanized", args[2], l => splitParen(parseLedger(l)[0]?.term ?? "")?.[1].trim() ?? "");
  }

  if (flag === "--dedupe") {
    const before = read();
    if (!before) return out(`no ledger at ${cfg.ledger} — --add starts one`), 0;
    const { text, merged } = dedupe(before);
    const n = parseLedger(text).length;
    if (!merged.length) return out(`no copies: ${n} terms, one line each`), 0;
    writeAtomic(cfg.ledger, text);
    out(`  ${merged.slice(0, 10).join(", ")}${merged.length > 10 ? `, +${merged.length - 10} more` : ""}`);
    return out(`merged ${merged.length} term${merged.length === 1 ? "" : "s"}: ${parseLedger(before).length} → ${n} lines`), 0;
  }

  if (flag === "--add" || flag === "--correct") {
    const code = args[1];
    if (!code) return usage();
    // The reader decides what the writer may write. Checked before config
    // membership, because an empty `languages` skips that check entirely.
    if (parseLedger(formatEntry(code, "-", "")).at(0)?.code !== code) {
      return out(`language code ${JSON.stringify(code)} would not read back from the ledger — use a BCP 47 tag like pt or pt-BR`), 0;
    }
    const codes = cfg.languages.map(l => l.code);
    if (codes.length && !codes.includes(code)) {
      return out(`unknown language ${JSON.stringify(code)} — configured: ${codes.join(", ")}`), 0;
    }

    let bodies: string[];
    let marks: string | undefined;
    let subject: string | undefined;
    let own: (string | undefined)[] = [];
    if (flag === "--correct") {
      // Three args rather than one composed string: if the session assembled
      // "<wrong> → <right> — <rule>" itself, the format would live in the prompt.
      // No `-` batch form — corrections arrive one at a time, unlike a session's
      // vocabulary dump.
      const [, , wrong, right, rule] = args;
      if (!wrong || !right || !rule) return usage();
      bodies = [formatCorrection(wrong, right, rule)];
      marks = "✗";
    } else {
      const body = args[2];
      if (!body) return usage();
      // `-` batches the whole session's additions into one call. Each Bash call is
      // an independent chance for the permission layer to block, so N terms added
      // one-per-call meant N chances to silently lose one; this makes it one.
      bodies = body === "-"
        ? stdin().split("\n").map(s => s.trim()).filter(Boolean)
        : [body];
      // One subject for the whole batch, unless a line ends `[its own]`, the shape
      // the due list prints: one batch subject tagged a restamped `la cadena` with
      // the geography meant for the line after it (journal #404a39).
      subject = args[3];
      own = bodies.map(b => /\s*\[([^[\]]+)\]$/.exec(b)?.[1].trim());
      bodies = bodies.map(b => b.replace(/\s*\[[^[\]]+\]$/, ""));
    }
    if (!bodies.length) return out("stdin empty — nothing to add"), 0;

    const before = read();
    let text = before;
    const added: string[] = [];
    const skipped: string[] = [];
    const dupes: string[] = [];
    const repeats: string[] = [];
    let again = "";
    const date = today();
    for (const [i, b] of bodies.entries()) {
      const subj = own[i] ?? subject;
      // The same term, by head — the part before the gloss — which catches a
      // reworded gloss the substring test below cannot see. It piled up as the
      // old comment here guessed: 69 terms duplicated, 168 redundant lines,
      // `el umbral` seventeen times, each reported as new. Matching against the
      // accumulator, not `before`, also dedupes within a batch.
      //
      // A hit is reported, not refused, and not stamped. It was restamped from 0.6.2,
      // when sessions added what they had already taught; since 0.16.0 the brief has
      // them --add first and pick another on a dupe, and the restamp sent unused due
      // terms to the back (symbion 837210-bd4: 5 of 7 adds in one session). A term
      // used anyway takes the --seen the output names. The copy count goes out with
      // it — it is data about the ledger's shape, not noise.
      const hits = sameTerm(text, code, b);
      if (hits.length) {
        // A mistake that recurs has not stuck: one more ✗, and the stamp stays, so
        // the correction stays due. A restamp sent it to the back.
        if (flag === "--correct") {
          const hit = new Set(hits);
          text = text.split("\n").map(l => (hit.has(l) ? markLine(l, "✗") : l)).join("\n");
          again = `✗ again, seen kept${hits.length > 1 ? ` (${hits.length} lines)` : ""}: ${markLine(hits[0], "✗").slice(2)}`;
          continue;
        }
        // The subject's new parts join the stored ones and none is dropped, as with
        // --tag short of --replace. Keeping the stored subject whole lost the sense a
        // session used: `el eje` kept geometry and dropped dataviz.
        const stored = [...new Set(hits.flatMap(l => subjectParts(SUBJ.exec(l)?.[1] ?? "")))];
        const known = new Set(stored.map(partKey));
        const gained = subjectParts(subj ?? "").filter(p => !known.has(partKey(p)));
        const merged = [...stored, ...gained].join(", ");
        const hit = new Set(hits);
        const after = gained.length ? text.split("\n").map(l => (hit.has(l) ? tagLine(l, merged) : l)).join("\n") : text;
        // The stored head, not the caller's: a session drafted with the romanization it
        // had typed, (leeng), for a term held as (leng) (symbion 916601-1c4).
        const head = headOf(parseLedger(hits[0])[0].term);
        const note = !gained.length ? "" : stored.length ? `; subj +${gained.join(", ")}` : "; tagged";
        dupes.push(
          `dupe: ${head} ×${hits.length} — seen kept${note}`,
          // Whole: the stamp is at the end, and 305 of 668 real lines ran past a 96-char cut.
          `  have: ${(gained.length ? tagLine(hits[0], merged) : hits[0]).slice(2)}`,
          `  not stamped: --seen ${JSON.stringify(`${code}: ${termKey(b)}`)} if you use it, --mark if the learner did`,
        );
        // The gloss stays as stored, and a bare `dupe … restamped` hid that from three
        // sessions in a row that had used a second sense. Only the session can tell a
        // sense from a rewording, so the line names the act instead of taking it, and
        // only when no sense is shared: replayed over 1538 past repeat adds, comparing
        // whole glosses fired on 729, nearly all rewordings; this fires on 32.
        const mine = senses(glossOf(b));
        const shares = (l: string) => senses(glossOf(parseLedger(l)[0].term))
          .some(s => mine.some(m => m.includes(s) || s.includes(m)));
        if (mine.length && !hits.some(shares)) {
          dupes.push(`  gloss kept; if yours is another sense, not a rewording: --gloss ${JSON.stringify(`${code}: ${termKey(b)}`)} ${JSON.stringify(glossOf(b))}`);
        }
        repeats.push(`${code}: ${head}`);
        text = after;
        continue;
      }
      // The body is on disk but under no line with this language and head — a
      // gloss mention, another language — so there is no term to report.
      if (text.includes(b)) { skipped.push(b); continue; }
      const line = formatEntry(code, b, date, marks, subj);
      text = text && !text.endsWith("\n") ? `${text}\n${line}\n` : `${text}${line}\n`;
      added.push(line);
    }
    if (text !== before) {
      mkdirSync(dirname(cfg.ledger), { recursive: true });
      writeAtomic(cfg.ledger, text);
    }
    for (const l of added) out(`+ ${l}`);
    for (const d of dupes) out(d);
    const all = parseLedger(text);
    const terms = new Set(all.map(termOf)).size;
    // Over 15 sessions read the `have:` lines and picked no other term, so a budget of 2
    // added 0 (symbion 439846-e8a): `not new:` says what a repeat means for the budget.
    return out([
      added.length && `added ${added.map(l => `${code}: ${headOf(parseLedger(l)[0].term)}`).join(", ")} (${all.length} entries${terms < all.length ? `, ${terms} terms` : ""})`,
      skipped.length && `exists: ${skipped.join(", ")}`,
      again,
      repeats.length && `not new: ${repeats.join(", ")}` +
        (cfg.fresh > 0 ? " — a repeat spends none of the new-term budget; pick another term for each you meant as new" : ""),
    ].filter(Boolean).join("; ")), 0;
  }

  if (flag && flag !== "--due") return usage();

  // Default: what's due, the same selection the hook injects.
  const text = read();
  if (!text) return out(`no ledger at ${cfg.ledger} — --add starts one`), 0;
  const n = flag === "--due" && args[1] ? Number.parseInt(args[1], 10) : cfg.due;
  if (!Number.isFinite(n)) return usage();
  const entries = parseLedger(text);
  const surfaced = loadSurfaced(cfg.surfaced);
  for (const e of stalest(entries, n, surfaced)) {
    const r = rotation(e, surfaced);
    out(`${e.seen}  ${e.code}: ${e.term}  [${e.subject || "untagged"}]${r > e.seen ? `  [rotated ${r}]` : ""}`);
  }
  const hidden = entries.length - Math.min(n, entries.length);
  if (hidden > 0) out(`+${hidden} fresher`);
  const u = untaggedCount(entries);
  if (u.n) out(`${u.n} of ${u.of} terms untagged: ${u.names}`);
  return 0;
}

/**
 * The installed copy of this plugin, when `root` is another cached version of it; else null.
 *
 * A session renders `P=` from the version folder it started on, `/reload-plugins` fires no
 * SessionStart, and an update leaves the old folders on disk, so a session that outlived an
 * update kept writing the ledger with the old code (seen 2026-11-09: `--add` from 0.14.0 after
 * 0.14.1 shipped). Null unless `root` sits in `<plugins>/cache/<market>/<name>/<version>` and
 * every install record of `<name>@<market>` names one other folder that holds this file.
 */
export function installedCopy(root: string): string | null {
  const m = /^(.*\/plugins)\/cache\/([^/]+)\/([^/]+)\/[^/]+$/.exec(root);
  if (!m) return null;
  try {
    const raw = JSON.parse(readFileSync(join(m[1], "installed_plugins.json"), "utf8"));
    const recs = raw?.plugins?.[`${m[3]}@${m[2]}`];
    const paths = [...new Set((Array.isArray(recs) ? recs : []).map(r => r?.installPath))];
    const [only] = paths;
    return paths.length === 1 && typeof only === "string" && only !== root &&
      existsSync(join(only, "lib", "pastiche.ts")) ? only : null;
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  // The env guard stops a loop where `root` and `installPath` name one folder two ways.
  const fwd = process.env.PASTICHE_FORWARDED ? null : installedCopy(root);
  if (fwd) {
    const lib = join(fwd, "lib", "pastiche.ts");
    process.stderr.write(`pastiche: ${root} is not the installed copy; ran ${lib} — use it as P\n`);
    const r = Bun.spawnSync([process.execPath, lib, ...process.argv.slice(2)], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
      env: { ...process.env, PASTICHE_FORWARDED: "1" },
    });
    process.exit(r.exitCode ?? 1);
  }
  process.exit(main(process.argv.slice(2)));
}
