import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DORMANT_AFTER, installedCopy, main, parseLedger, recordSurfaced, stalest, termOf, today, type Config, type Surfaced,
} from "../lib/pastiche";

const NOW = today();

function fixture(seed?: string): Config {
  const dir = mkdtempSync(join(tmpdir(), "pastiche-cli-test-"));
  const ledger = join(dir, "nested", "ledger.md");
  if (seed !== undefined) {
    writeFileSync(join(dir, "ledger.md"), seed);
    return cfg(join(dir, "ledger.md"));
  }
  return cfg(ledger);
}

function cfg(ledger: string): Config {
  return {
    ledger,
    due: 2,
    fresh: 2,
    languages: [
      { code: "km", name: "Khmer", domains: "everyday" },
      { code: "es", name: "Spanish", domains: "technical" },
    ],
  };
}

const SEED =
  "- km: ទឹក (teuk) — water | 2026-01-01 | seen: 2026-01-01\n" +
  "- es: la red — network | 2026-02-01 | ✓ | seen: 2026-02-01\n";

describe("--add", () => {
  test("creates the ledger and its parent directory when missing", () => {
    const c = fixture();
    expect(existsSync(c.ledger)).toBe(false);
    expect(main(["--add", "km", "ផ្ទះ (phteah) — house"], c)).toBe(0);
    expect(readFileSync(c.ledger, "utf8"))
      .toBe(`- km: ផ្ទះ (phteah) — house | ${NOW} | seen: ${NOW}\n`);
  });

  test("appends without disturbing existing lines", () => {
    const c = fixture(SEED);
    main(["--add", "es", "el puerto — port"], c);
    const text = readFileSync(c.ledger, "utf8");
    expect(text).toStartWith(SEED);
    expect(text).toEndWith(`- es: el puerto — port | ${NOW} | seen: ${NOW}\n`);
  });

  test("repairs a missing trailing newline instead of joining two entries", () => {
    const c = fixture(SEED.trimEnd());
    main(["--add", "es", "el puerto — port"], c);
    expect(readFileSync(c.ledger, "utf8").split("\n").filter(Boolean).length).toBe(3);
  });

  test("refuses a language code that is not configured", () => {
    const c = fixture(SEED);
    expect(main(["--add", "fr", "bonjour — hello"], c)).toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  test("does not create a duplicate", () => {
    const c = fixture(SEED);
    main(["--add", "es", "la red — network"], c, () => {});
    expect(readFileSync(c.ledger, "utf8").split("\n").filter(Boolean).length).toBe(2);
  });

  test("a missing argument is arg misuse, not a no-op", () => {
    expect(main(["--add", "km"], fixture(SEED))).toBe(2);
  });
});

describe("--seen / --mark", () => {
  test("--seen restamps in place", () => {
    const c = fixture(SEED);
    expect(main(["--seen", "teuk"], c)).toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toContain(`(teuk) — water | 2026-01-01 | seen: ${NOW}`);
  });

  test("--mark adds a ✓ and restamps", () => {
    const c = fixture(SEED);
    expect(main(["--mark", "la red"], c)).toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toContain(`| ✓✓ | seen: ${NOW}`);
  });

  // The repo convention: not-found is reported in text, exit 0. Only the
  // caller misusing the flag is an exit-2 error.
  test("no match leaves the file alone and still exits 0", () => {
    const c = fixture(SEED);
    expect(main(["--seen", "nothing-here"], c)).toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  // Regression: restamping a line already stamped today is a no-op on the
  // text, which the CLI used to report as "no match" — indistinguishable from
  // a genuine miss, and it cost a real session two unrecorded items.
  test("an already-current line is reported as current, not as a miss", () => {
    const seed = `- km: ទឹក (teuk) — water | 2026-01-01 | seen: ${NOW}\n`;
    const c = fixture(seed);
    const said: string[] = [];
    expect(main(["--seen", "teuk"], c, s => said.push(s))).toBe(0);
    expect(said.join("\n")).toContain("already");
    expect(said.join("\n")).not.toContain("no match");
    expect(readFileSync(c.ledger, "utf8")).toBe(seed);
  });

  // --seen said "already current" for two items the session's due list showed
  // last used 2026-09-05, and the output could not say whether another session
  // had stamped them or the list and the ledger disagreed (journal, 2026-09-24).
  // The line on disk answers that; which session wrote it is recorded nowhere.
  test("already current shows the line it found, stamp included", () => {
    const long = "rechazar / el rechazo — to reject / the rejection (la red rechazó el SMS) | 2026-08-12";
    const c = fixture(`- es: ${long} | seen: ${NOW}\n`);
    const said: string[] = [];
    main(["--seen", "rechazar"], c, s => said.push(s));
    expect(said).toEqual([`already current: es: ${long} | seen: ${NOW}`]);
  });

  // `--seen "buenos días"` restamped the greeting and left the correction ending in it
  // due; the session needed a second call in the arrow form (symbion 749059-09b).
  test("a write on a term a correction ends in names that correction, and leaves it alone", () => {
    const fix = "- es: buenas días → buenos días — día is masculine | 2026-02-01 | ✗ | seen: 2026-02-01\n";
    const seed = "- es: buenos días — good morning | 2026-01-01 | seen: 2026-01-01\n" + fix;
    const hint = '; correction "es: buenas días → buenos días" ends in this term: name it that way to reach it';
    for (const args of [["--seen", "buenos días"], ["--mark", "es: buenos días"], ["--tag", "buenos días", "greetings"]]) {
      const c = fixture(seed);
      const said: string[] = [];
      main(args, c, s => void said.push(s));
      expect(said.at(-1)).toEndWith(hint);
      expect(readFileSync(c.ledger, "utf8")).toContain(fix);
    }
    const c = fixture(seed.replace("2026-01-01 | seen: 2026-01-01", `2026-01-01 | seen: ${NOW}`));
    const said: string[] = [];
    main(["--seen", "buenos días"], c, s => void said.push(s)); // already current says it too
    expect(said.at(-1)).toEndWith(hint);
    const plain: string[] = [];
    main(["--seen", "es: buenas días → buenos días"], fixture(seed), s => void plain.push(s));
    main(["--seen", "es: buenos días"], fixture(seed.replace("- es: buenas", "- km: buenas")), s => void plain.push(s));
    expect(plain.some(l => l.includes("; correction"))).toBe(false);
  });

  // "already current" was a claim about the stamp, made by comparing bytes: a
  // line with no seen: field never changed, so it read as current while the due
  // list kept its introduce date. A dupe --add was the other caller until it stopped stamping.
  test("a line with no seen: is restamped, not reported current", () => {
    const c = fixture("- es: el puerto — port | 2026-02-02\n");
    const said: string[] = [];
    main(["--seen", "el puerto"], c, s => said.push(s));
    expect(said.join("\n")).not.toContain("already");
    expect(readFileSync(c.ledger, "utf8")).toBe(`- es: el puerto — port | 2026-02-02 | seen: ${NOW}\n`);
  });

  // Ledger parentheticals carry pronunciation notes, so a needle built as
  // "<script> (<romanization>)" is not a substring of the line. Until the term
  // key dropped the parenthetical this read "no match" plus a near: hint.
  test("a needle whose parenthetical differs from the line's still names the term", () => {
    const seed = `- km: តូច (toch; family: "too", final ch unreleased) — small | 2026-01-01 | seen: 2026-01-01\n`;
    const c = fixture(seed);
    const said: string[] = [];
    expect(main(["--seen", "តូច (toch)"], c, s => said.push(s))).toBe(0);
    expect(said.join("\n")).toContain("restamped");
    expect(readFileSync(c.ledger, "utf8")).toContain(`| seen: ${NOW}`);
  });

  test("a needle hitting several lines says how many it changed", () => {
    const c = fixture(
      "- es: uno — one | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: uno — the number one | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: uno más — one more | 2026-01-01 | seen: 2026-01-01\n");
    const said: string[] = [];
    main(["--seen", "uno"], c, s => said.push(s));
    expect(said.join("\n")).toContain("2 lines");
    expect(readFileSync(c.ledger, "utf8")).toContain("uno más — one more | 2026-01-01 | seen: 2026-01-01");
  });

  test("a missing ledger exits 0 rather than failing the session", () => {
    expect(main(["--seen", "teuk"], fixture())).toBe(0);
  });

  test("a missing term is arg misuse", () => {
    expect(main(["--mark"], fixture(SEED))).toBe(2);
  });
});

// A needle names a TERM, and every line of that term moves together. The term is
// the head with any parenthetical dropped. Measured 2026-09-24/26: a mark on
// "អរគុណ (arkun)" left "អរគុណ (arkun / awkun)" due, and replaying 54 real
// --seen/--mark/--tag calls, 7 restamped 16 lines of OTHER terms by substring
// ("la red" moved la redirección and la redundancia out of the due list).
describe("which lines a needle names", () => {
  const SPLIT =
    "- km: អរគុណ (arkun) — thank you | 2026-01-01 | seen: 2026-01-01\n" +
    "- km: អរគុណ (arkun / awkun) — thanks | 2026-01-02 | seen: 2026-01-02\n";

  for (const [flag, arg] of [["--seen"], ["--mark"], ["--tag", "manners"]] as const) {
    test(`${flag} moves every romanization of a term together`, () => {
      const c = fixture(SPLIT);
      const said: string[] = [];
      main([flag, "អរគុណ (arkun)", ...(arg ? [arg] : [])], c, s => said.push(s));
      expect(said.join("\n")).toContain("2 lines");
      const after = readFileSync(c.ledger, "utf8").split("\n").filter(Boolean);
      expect(after.length).toBe(2);
      expect(after.every(l => (arg ? l.includes(`subj: ${arg}`) : l.includes(`seen: ${NOW}`)))).toBe(true);
    });
  }

  test("an exact term does not drag in terms that merely contain it", () => {
    const seed =
      "- es: la red — network | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: la redirección — a redirect | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: la red interna — internal network | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: rechazar — to reject (la red rechazó el SMS) | 2026-01-01 | seen: 2026-01-01\n";
    const c = fixture(seed);
    main(["--seen", "la red"], c);
    const lines = readFileSync(c.ledger, "utf8").split("\n").filter(Boolean);
    expect(lines.filter(l => l.includes(`seen: ${NOW}`))).toEqual([`- es: la red — network | 2026-01-01 | seen: ${NOW}`]);
  });

  test("a bare script names only its own term, not a phrase that starts with it", () => {
    const seed =
      "- km: ញ៉ាំ (nyam) — to eat | 2026-01-01 | seen: 2026-01-01\n" +
      "- km: ញ៉ាំបាយហើយនៅ? (nyam bai haey nov?) — have you eaten? | 2026-01-01 | seen: 2026-01-01\n";
    const c = fixture(seed);
    main(["--seen", "ញ៉ាំ"], c);
    expect(readFileSync(c.ledger, "utf8")).toContain("have you eaten? | 2026-01-01 | seen: 2026-01-01");
    expect(readFileSync(c.ledger, "utf8")).toContain(`to eat | 2026-01-01 | seen: ${NOW}`);
  });

  // `--mark "ve"` read "ambiguous: 91 terms" on the live ledger (journal #46f0f6):
  // the term is `¡ve!`, so the exact tier never fired and `ve` is in everything.
  test("a term's edge punctuation does not stop its bare word naming it", () => {
    const seed =
      "- es: ¡ve! — go! (tú imperative of ir) | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: el nivel — level | 2026-01-01 | seen: 2026-01-01\n" +
      "- km: ញ៉ាំ (nyam) — to eat | 2026-01-01 | seen: 2026-01-01\n" +
      "- km: ញ៉ាំបាយហើយនៅ? (nyam bai haey nov?) — have you eaten? | 2026-01-01 | seen: 2026-01-01\n";
    const c = fixture(seed);
    main(["--mark", "ve"], c);
    main(["--seen", "ញ៉ាំបាយហើយនៅ"], c);
    // Khmer vowel signs are marks, not punctuation: a bare ញ stays ambiguous.
    main(["--seen", "ញ"], c);
    expect(readFileSync(c.ledger, "utf8")).toBe(seed
      .replace("ir) | 2026-01-01 | seen: 2026-01-01", `ir) | 2026-01-01 | ✓ | seen: ${NOW}`)
      .replace("eaten? | 2026-01-01 | seen: 2026-01-01", `eaten? | 2026-01-01 | seen: ${NOW}`));
  });

  test("an exact term still beats one that differs only in punctuation", () => {
    const seed =
      "- es: ¿qué? — what? | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: qué — what (relative) | 2026-01-01 | seen: 2026-01-01\n";
    const c = fixture(seed);
    main(["--seen", "qué"], c);
    expect(readFileSync(c.ledger, "utf8")).toBe(seed.replace("(relative) | 2026-01-01 | seen: 2026-01-01", `(relative) | 2026-01-01 | seen: ${NOW}`));
  });

  test("a fragment naming one term resolves to all of that term's lines", () => {
    const c = fixture(SPLIT);
    const said: string[] = [];
    main(["--seen", "awkun"], c, s => said.push(s));
    expect(said.join("\n")).toContain("2 lines");
    expect(readFileSync(c.ledger, "utf8").split(`seen: ${NOW}`).length - 1).toBe(2);
  });

  test("a fragment spanning several terms is ambiguous, names them, and writes nothing", () => {
    const seed =
      "- es: la red — network | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: la redirección — a redirect | 2026-01-01 | seen: 2026-01-01\n";
    const c = fixture(seed);
    const said: string[] = [];
    expect(main(["--seen", "la re"], c, s => said.push(s))).toBe(0);
    expect(said).toEqual([`ambiguous "la re": 2 terms contain it — name one: es: la red, es: la redirección`]);
    expect(readFileSync(c.ledger, "utf8")).toBe(seed);
  });

  // The hook's due list prints `es: <term> — <gloss>  [subj]  [last used …]`, and
  // pasting it back is the natural first call. Until 2026-10-01 it read "no match":
  // six consecutive calls in one session, the ledger untouched.
  test("a pasted due line resolves to its term", () => {
    for (const needle of ["es: la red — network", "es: la red — network  [untagged]  [last used 2026-02-01]"]) {
      const c = fixture(SEED);
      const said: string[] = [];
      main(["--seen", needle], c, s => said.push(s));
      expect(said.join("\n")).not.toContain("no match");
      expect(readFileSync(c.ledger, "utf8")).toContain(`network | 2026-02-01 | ✓ | seen: ${NOW}`);
    }
  });

  test("a code on the needle confines it to that language", () => {
    const seed =
      "- km: ok — fine | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: ok — vale | 2026-01-01 | seen: 2026-01-01\n";
    const c = fixture(seed);
    main(["--seen", "es: ok"], c);
    expect(readFileSync(c.ledger, "utf8")).toBe(seed.replace(`vale | 2026-01-01 | seen: 2026-01-01`, `vale | 2026-01-01 | seen: ${NOW}`));
  });

  test("a coded fragment still reports its ambiguity and its near terms", () => {
    const seed =
      "- es: la red — network | 2026-01-01 | seen: 2026-01-01\n" +
      "- es: la redirección — a redirect | 2026-01-01 | seen: 2026-01-01\n";
    const c = fixture(seed);
    const said: string[] = [];
    main(["--seen", "es: la re"], c, s => said.push(s));
    expect(said).toEqual([`ambiguous "es: la re": 2 terms contain it — name one: es: la red, es: la redirección`]);
    const miss: string[] = [];
    main(["--seen", "es: la redx bogus"], c, s => miss.push(s));
    expect(miss).toEqual([`no match "es: la redx bogus" in 2 entries; near: es: la red, es: la redirección`]);
    expect(readFileSync(c.ledger, "utf8")).toBe(seed);
  });

  test("more candidates than three are counted, not dropped", () => {
    const seed = ["uno", "dos", "tres", "cuatro"].map(w => `- es: la red ${w} — x | 2026-01-01 | seen: 2026-01-01\n`).join("");
    const said: string[] = [];
    main(["--seen", "la red"], fixture(seed), s => said.push(s));
    expect(said.at(-1)).toEndWith("name one: es: la red uno, es: la red dos, es: la red tres, +1 more");
  });
});

describe("default and --path", () => {
  test("--path prints the resolved ledger", () => {
    expect(main(["--path"], fixture(SEED))).toBe(0);
  });

  test("bare invocation on a missing ledger exits 0", () => {
    expect(main([], fixture())).toBe(0);
  });

  test("an unknown flag is arg misuse", () => {
    expect(main(["--bogus"], fixture(SEED))).toBe(2);
  });

  test("--due ends with how many terms are untagged", () => {
    const out: string[] = [];
    main(["--due", "1"], fixture(SEED), s => void out.push(s));
    expect(out.at(-1)).toBe("2 of 2 terms untagged: km: ទឹក, es: la red");
  });

  test("--due with a non-numeric count is arg misuse", () => {
    expect(main(["--due", "lots"], fixture(SEED))).toBe(2);
  });

  // "the same selection the hook injects" has to include what the hook rotated out.
  test("--due leaves out an item the hook rotated to the back", () => {
    const c = fixture(SEED);
    c.surfaced = join(dirname(c.ledger), "surfaced.json");
    const entries = parseLedger(SEED);
    const s = Array.from({ length: DORMANT_AFTER }, (_, i) => `s${i}`)
      .reduce((acc, id) => recordSurfaced(acc, stalest(entries, 1, acc), id, NOW), {} as Surfaced);
    writeFileSync(c.surfaced, JSON.stringify(s));
    const out: string[] = [];
    main(["--due", "1"], c, l => void out.push(l));
    expect(out[0]).toContain("la red");
    expect(out.join("\n")).not.toContain("teuk");
  });

  test("--due names the rotation date an item sorts by, and only when it passed the last use", () => {
    const c = fixture(SEED);
    c.surfaced = join(dirname(c.ledger), "surfaced.json");
    writeFileSync(c.surfaced, JSON.stringify({ "km\tទឹក": { at: "2026-01-20", sessions: [] } }));
    const out: string[] = [];
    main(["--due", "2"], c, l => void out.push(l));
    expect(out[0]).toBe("2026-01-01  km: ទឹក (teuk) — water  [untagged]  [rotated 2026-01-20]");
    expect(out[1]).toBe("2026-02-01  es: la red — network  [untagged]");
  });
});

// 421: `--add` wrote whatever code config held, and the reader parsed only
// `[a-z]{2}` — the pt-BR line landed on disk and nothing could see it.
describe("language codes", () => {
  test("a region-tagged code round-trips: --add writes it, --due and --seen read it", () => {
    const c = fixture(SEED);
    c.languages = [{ code: "pt-BR", name: "Portuguese", domains: "technical" }];
    const out: string[] = [];
    main(["--add", "pt-BR", "a rede — network"], c, l => void out.push(l));
    expect(out.at(-1)).toBe("added pt-BR: a rede (3 entries)");
    out.length = 0;
    main(["--due", "9"], c, l => void out.push(l));
    expect(out.join("\n")).toContain("pt-BR: a rede — network");
    out.length = 0;
    main(["--seen", "a rede"], c, l => void out.push(l));
    expect(out[0]).toStartWith("already current");
  });

  test("a code the ledger cannot read back is refused, configured or not", () => {
    for (const languages of [[], [{ code: "PT", name: "Portuguese", domains: "" }]]) {
      const c = fixture(SEED);
      c.languages = languages;
      const out: string[] = [];
      expect(main(["--add", "PT", "a rede — network"], c, l => void out.push(l))).toBe(0);
      expect(out.join("\n")).toContain("PT");
      expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
    }
  });
});

describe("--add - (batch from stdin)", () => {
  const feed = (s: string) => () => s;

  test("adds every line in one write", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    const rc = main(["--add", "km", "-"], c, s => void out.push(s),
      feed("ខ្សែ (khsae) — thread\nផ្ទះ (phteah) — house\n"));
    expect(rc).toBe(0);
    const text = readFileSync(c.ledger, "utf8");
    expect(text).toStartWith(SEED);
    expect(text.split("\n").filter(Boolean).length).toBe(4);
    expect(out.at(-1)).toBe("added km: ខ្សែ (khsae), km: ផ្ទះ (phteah) (4 entries)");
  });

  test("skips blank lines and surrounding whitespace", () => {
    const c = fixture(SEED);
    main(["--add", "km", "-"], c, () => {}, feed("\n  ខ្សែ (khsae) — thread  \n\n\n"));
    expect(readFileSync(c.ledger, "utf8"))
      .toBe(`${SEED}- km: ខ្សែ (khsae) — thread | ${NOW} | seen: ${NOW}\n`);
  });

  test("reports a duplicate against the ledger without dropping the rest", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    main(["--add", "es", "-"], c, s => void out.push(s),
      feed("la red — network\nel puerto — port\n"));
    expect(out).toContain("dupe: la red ×1 — seen kept");
    expect(readFileSync(c.ledger, "utf8")).toBe(`${SEED}- es: el puerto — port | ${NOW} | seen: ${NOW}\n`);
  });

  test("dedupes within the batch itself", () => {
    const c = fixture(SEED);
    main(["--add", "es", "-"], c, () => {}, feed("el puerto — port\nel puerto — port\n"));
    expect(readFileSync(c.ledger, "utf8").split("\n").filter(Boolean).length).toBe(3);
  });

  test("empty stdin writes nothing and still exits 0", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--add", "km", "-"], c, s => void out.push(s), feed("\n  \n"))).toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
    expect(out).toEqual(["stdin empty — nothing to add"]);
  });

  test("an unconfigured language code is refused before stdin is read", () => {
    const c = fixture(SEED);
    let read = false;
    main(["--add", "fr", "-"], c, () => {}, () => { read = true; return "bonjour — hello\n"; });
    expect(read).toBe(false);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });
});

describe("--correct", () => {
  test("writes both forms and the rule, marked ✗", () => {
    const c = fixture(SEED);
    expect(main(["--correct", "es", "costa", "cuesta", "costar is o→ue, stressed forms only"], c))
      .toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toBe(
      `${SEED}- es: costa → cuesta — costar is o→ue, stressed forms only | ${NOW} | ✗ | seen: ${NOW}\n`,
    );
  });

  // The point of keeping corrections in the ledger rather than in languages/<code>.md:
  // they rotate, and getting it right later is recorded on the same line.
  test("--mark on a correction reads ✓✗ — wrong once, right since", () => {
    const c = fixture(SEED);
    main(["--correct", "es", "costa", "cuesta", "o→ue when stressed"], c);
    main(["--mark", "costa → cuesta"], c);
    expect(readFileSync(c.ledger, "utf8")).toContain(`| ${NOW} | ✓✗ | seen: ${NOW}`);
  });

  test("surfaces in the due list like any other entry", () => {
    const c = fixture(SEED);
    main(["--correct", "km", "យាយ (yeay)", "តា (ta)", "yeay is grandma, ta is grandpa"], c);
    const out: string[] = [];
    main(["--due", "9"], c, s => void out.push(s));
    expect(out.some(l => l.includes("យាយ (yeay) → តា (ta)"))).toBe(true);
  });

  test("all three of wrong/right/rule are required", () => {
    const c = fixture(SEED);
    expect(main(["--correct", "es", "costa", "cuesta"], c)).toBe(2);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  test("an unconfigured language code is refused", () => {
    const c = fixture(SEED);
    expect(main(["--correct", "fr", "bonjur", "bonjour", "silent h"], c)).toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  // A mistake that recurs has not stuck, so a repeat must not send it to the back
  // of the rotation, which a restamp did.
  test("a repeated correction adds a ✗ and keeps its stamp, and is not duplicated", () => {
    const c = fixture(SEED + "- es: costa → cuesta — o→ue when stressed | 2026-03-01 | ✓✗ | seen: 2026-03-01\n");
    const out: string[] = [];
    main(["--correct", "es", "costa", "cuesta", "stressed forms only"], c, s => void out.push(s));
    expect(out).toEqual(["✗ again, seen kept: es: costa → cuesta — o→ue when stressed | 2026-03-01 | ✗✓✗ | seen: 2026-03-01"]);
    expect(readFileSync(c.ledger, "utf8")).toBe(
      SEED + "- es: costa → cuesta — o→ue when stressed | 2026-03-01 | ✗✓✗ | seen: 2026-03-01\n",
    );
  });
});

describe("--tag", () => {
  test("sets the subject on a matching entry and reports what it did", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--tag", "la red", "networking"], c, s => void out.push(s))).toBe(0);
    expect(readFileSync(c.ledger, "utf8"))
      .toContain("- es: la red — network | 2026-02-01 | ✓ | subj: networking | seen: 2026-02-01");
    expect(out).toEqual(["tagged: es: la red — network | 2026-02-01 | ✓ | subj: networking | seen: 2026-02-01"]);
  });

  // Retagging replaced the old subject and printed only the new line, so the loss
  // was invisible (journal #3895c2). Untagged terms have nothing to report.
  test("retagging says which subject it replaced; a first tag says nothing about one", () => {
    const c = fixture(SEED);
    const first: string[] = [];
    main(["--tag", "la red", "networking"], c, s => void first.push(s));
    expect(first.some(l => l.startsWith("  was:"))).toBe(false);
    const again: string[] = [];
    main(["--tag", "la red", "rf, hardware", "--replace"], c, s => void again.push(s));
    expect(again).toEqual([
      "  was: networking",
      "tagged: es: la red — network | 2026-02-01 | ✓ | subj: rf, hardware | seen: 2026-02-01",
    ]);
  });

  // A due list snapshotted at session start showed a term [untagged] after another
  // session had tagged it, and the retag overwrote 'software, ops' (journal #81d2a9).
  // Of 9 replacing --tag calls in local transcripts to 2026-10-10, 4 were that, each
  // from a chained --seen && --tag that could not read the stored subject first.
  test("a retag that would drop a stored part is refused, naming it, and writes nothing", () => {
    const c = fixture(SEED);
    main(["--tag", "la red", "networking, rf"], c, () => {});
    const before = readFileSync(c.ledger, "utf8");
    const out: string[] = [];
    expect(main(["--tag", "la red", "hardware, RF"], c, s => void out.push(s))).toBe(0);
    expect(out).toEqual([
      'refused "la red" -> hardware, RF: would drop networking (--replace drops it); ' +
      "have: es: la red — network | 2026-02-01 | ✓ | subj: networking, rf | seen: 2026-02-01",
    ]);
    expect(readFileSync(c.ledger, "utf8")).toBe(before);
  });

  // Widening loses nothing: 'data' -> 'data, verification' was one of the 9. Parts
  // compare without case: the ledger holds 'database, DNS'.
  test("a retag that keeps every stored part needs no --replace", () => {
    const c = fixture(SEED);
    main(["--tag", "la red", "Networking"], c, () => {});
    const out: string[] = [];
    main(["--tag", "la red", "rf, networking"], c, s => void out.push(s));
    expect(out[0]).toBe("  was: Networking");
    expect(out[1]).toStartWith("tagged: es: la red — network");
  });

  test("--replace anywhere but last is arg misuse, not a term or a subject", () => {
    const c = fixture(SEED);
    expect(main(["--tag", "--replace", "la red", "rf"], c, () => {})).toBe(2);
    expect(main(["--tag", "la red", "--replace", "rf"], c, () => {})).toBe(2);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  test("a missing subject is arg misuse, not a silent no-op", () => {
    const c = fixture(SEED);
    expect(main(["--tag", "la red"], c, () => {})).toBe(2);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  test("no match exits 0 and says so, leaving the ledger byte-identical", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--tag", "nonesuch", "rf"], c, s => void out.push(s))).toBe(0);
    expect(out[0]).toContain("no match");
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  // "nothing to change" read to sessions as a failure (journal, 2026-09-22) —
  // the state they asked for is the state on disk, so say that instead.
  test("re-tagging to the same subject reports already-current rather than a write", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    main(["--tag", "la red", "networking"], c, () => {});
    expect(main(["--tag", "la red", "networking"], c, s => void out.push(s))).toBe(0);
    expect(out).toEqual(["already current: es: la red — network | 2026-02-01 | ✓ | subj: networking | seen: 2026-02-01"]);
  });
});

describe("--add with a subject", () => {
  test("a trailing subject lands on the new entry", () => {
    const c = fixture(SEED);
    expect(main(["--add", "es", "la tierra — ground", "rf, hardware"], c, () => {})).toBe(0);
    expect(readFileSync(c.ledger, "utf8"))
      .toContain(`- es: la tierra — ground | ${NOW} | subj: rf, hardware | seen: ${NOW}`);
  });

  test("one subject applies to a whole stdin batch", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--add", "es", "-", "gpu"], c, s => void out.push(s),
      () => "el consumo — power draw\nel calor — heat\n")).toBe(0);
    const text = readFileSync(c.ledger, "utf8");
    expect(text).toContain(`- es: el consumo — power draw | ${NOW} | subj: gpu | seen: ${NOW}`);
    expect(text).toContain(`- es: el calor — heat | ${NOW} | subj: gpu | seen: ${NOW}`);
  });

  // One batch subject tagged every line, so a repeated `la cadena` took the
  // geography meant for `la longitud` (journal #404a39).
  test("a line ending in [subject] takes that subject over the batch's, new or repeat", () => {
    const c = fixture("- es: la cadena — string, chain | 2026-01-01 | seen: 2026-01-01\n");
    const out: string[] = [];
    main(["--add", "es", "-", "geography"], c, s => void out.push(s),
      () => "la cadena — string [programming]\nla longitud — longitude\nel río — river [geography, water]\n");
    const text = readFileSync(c.ledger, "utf8");
    expect(text).toContain("- es: la cadena — string, chain | 2026-01-01 | subj: programming | seen: 2026-01-01");
    expect(text).toContain(`- es: la longitud — longitude | ${NOW} | subj: geography | seen: ${NOW}`);
    expect(text).toContain(`- es: el río — river | ${NOW} | subj: geography, water | seen: ${NOW}`);
    expect(text).not.toContain("[");
    expect(out).toContain("dupe: la cadena ×1 — seen kept; tagged");
  });

  test("a single --add reads a trailing [subject] the same way", () => {
    const c = fixture(SEED);
    main(["--add", "es", "el hilo — thread [concurrency]"], c, () => {});
    expect(readFileSync(c.ledger, "utf8")).toContain(`- es: el hilo — thread | ${NOW} | subj: concurrency | seen: ${NOW}`);
  });

  test("omitting the subject still writes the old shape", () => {
    const c = fixture(SEED);
    expect(main(["--add", "es", "el hilo — thread"], c, () => {})).toBe(0);
    expect(readFileSync(c.ledger, "utf8"))
      .toContain(`- es: el hilo — thread | ${NOW} | seen: ${NOW}`);
  });

  // A repeat restamped and dropped the subject, and said nothing (2026-09-30).
  test("a repeat of an untagged term takes the subject, on every copy", () => {
    const c = fixture(
      "- es: el umbral — threshold | 2026-08-15 | seen: 2026-09-01\n" +
      "- es: la cota — bound (cf. el umbral) | 2026-08-16 | seen: 2026-09-02\n" +
      "- es: el umbral — threshold (cruzar el umbral) | 2026-08-17 | ✓ | seen: 2026-09-03\n",
    );
    const out: string[] = [];
    expect(main(["--add", "es", "el umbral — the tripwire", "rf"], c, s => void out.push(s))).toBe(0);
    expect(out[0]).toBe("dupe: el umbral ×2 — seen kept; tagged");
    expect(out[1]).toBe("  have: es: el umbral — threshold | 2026-08-15 | subj: rf | seen: 2026-09-01");
    expect(readFileSync(c.ledger, "utf8")).toBe(
      "- es: el umbral — threshold | 2026-08-15 | subj: rf | seen: 2026-09-01\n" +
      "- es: la cota — bound (cf. el umbral) | 2026-08-16 | seen: 2026-09-02\n" +
      "- es: el umbral — threshold (cruzar el umbral) | 2026-08-17 | ✓ | subj: rf | seen: 2026-09-03\n",
    );
  });

  // Keeping the stored subject whole dropped the sense a session used: `el eje`
  // kept "geometry, hardware" and lost "dataviz, charts".
  // The tag sits on the middle copy, so first-copy-decides and last-copy-decides
  // both fail; parts compare without case, as --tag's do.
  test("a repeat adds its subject's new parts and drops none, and a tag on any copy counts", () => {
    const seed =
      "- es: el umbral — threshold | 2026-08-15 | seen: 2026-09-01\n" +
      "- es: el umbral — limit | 2026-08-16 | subj: math, rf | seen: 2026-09-02\n" +
      "- es: el umbral — doorway | 2026-08-17 | seen: 2026-09-03\n";
    const c = fixture(seed);
    const out: string[] = [];
    expect(main(["--add", "es", "el umbral — x", "RF, dataviz"], c, s => void out.push(s))).toBe(0);
    expect(out[0]).toBe("dupe: el umbral ×3 — seen kept; subj +dataviz");
    expect(out[1]).toBe("  have: es: el umbral — threshold | 2026-08-15 | subj: math, rf, dataviz | seen: 2026-09-01");
    expect(readFileSync(c.ledger, "utf8")).toBe(
      "- es: el umbral — threshold | 2026-08-15 | subj: math, rf, dataviz | seen: 2026-09-01\n" +
      "- es: el umbral — limit | 2026-08-16 | subj: math, rf, dataviz | seen: 2026-09-02\n" +
      "- es: el umbral — doorway | 2026-08-17 | subj: math, rf, dataviz | seen: 2026-09-03\n",
    );

    const same: string[] = [];
    const c2 = fixture(seed);
    main(["--add", "es", "el umbral — x", "Math"], c2, s => void same.push(s));
    expect(same[0]).toBe("dupe: el umbral ×3 — seen kept");
    expect(readFileSync(c2.ledger, "utf8")).toBe(seed);
  });

  // `queues` gained `queue`, and `3d-printing` gained `3d printing`: two tags for one subject.
  test("a repeat's near form of a stored part is not a new part", () => {
    const gains = (stored: string, given: string) => {
      const c = fixture(`- es: la cola — queue | 2026-02-01 | subj: ${stored} | seen: 2026-02-01\n`);
      main(["--add", "es", "la cola — queue", given], c, () => {});
      return parseLedger(readFileSync(c.ledger, "utf8"))[0].subject;
    };
    expect(gains("queues, downloads", "software, queue")).toBe("queues, downloads, software");
    expect(gains("signal", "signals")).toBe("signal");
    expect(gains("cad, 3d-printing", "3D printing, code_quality")).toBe("cad, 3d-printing, code_quality");
    expect(gains("code quality", "code_quality")).toBe("code quality");
    expect(gains("c", "cs")).toBe("c, cs");
  });
});

describe("--add duplicate detection", () => {
  // A dupe is reported, not refused and not stamped. 0.6.2 restamped it, when sessions
  // added what they had already taught; once the brief had them --add first and pick
  // another on a dupe, the stamp sent unused due terms to the back (symbion 837210-bd4).
  test("a reworded gloss of an existing term is reported, not minted as new, and writes nothing", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--add", "es", "la red — the network, a mesh of hosts"], c, s => void out.push(s))).toBe(0);
    expect(out).toContain("dupe: la red ×1 — seen kept");
    expect(out.join("\n")).toContain("have: es: la red — network");
    expect(out.join("\n")).not.toContain("+ - es: la red — the network");
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  // The 0.6.2 refusal cost 3–4 round trips to find the write to make; the line names it.
  test("a repeat names the --seen and --mark that would stamp it, in its language", () => {
    const out: string[] = [];
    main(["--add", "es", "la red — network"], fixture(SEED), s => void out.push(s));
    expect(out.slice(0, 3)).toEqual([
      "dupe: la red ×1 — seen kept",
      "  have: es: la red — network | 2026-02-01 | ✓ | seen: 2026-02-01",
      `  not stamped: --seen "es: la red" if you use it, --mark if the learner did`,
    ]);
  });

  // Every copy is counted. A line that only MENTIONS the term in its gloss is a
  // different term — that is what head matching buys over --seen's substring needle.
  test("counts every copy, and leaves a gloss mention alone", () => {
    const seed =
      "- es: el umbral — threshold | 2026-08-15 | seen: 2026-09-01\n" +
      "- es: la cota — bound (cf. el umbral) | 2026-08-16 | seen: 2026-09-02\n" +
      "- es: el umbral — threshold (cruzar el umbral) | 2026-08-17 | subj: math | seen: 2026-09-03\n";
    const c = fixture(seed);
    const out: string[] = [];
    expect(main(["--add", "es", "el umbral — the tripwire"], c, s => void out.push(s))).toBe(0);
    expect(out[0]).toBe("dupe: el umbral ×2 — seen kept");
    expect(readFileSync(c.ledger, "utf8")).toBe(seed);
  });

  // The one shape `exists:` still covers: the body is on disk, but under no line
  // with this language and head, so there is no term to report.
  test("an exact body under another language reports exists: and writes nothing", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--add", "km", "la red — network"], c, s => void out.push(s))).toBe(0);
    expect(out).toEqual(["exists: la red — network"]);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  test("a new romanization of an existing term is a repeat, not minted as new", () => {
    const seed = "- km: អរគុណ (arkun / awkun) — thanks | 2026-01-01 | seen: 2026-01-01\n";
    const c = fixture(seed);
    const out: string[] = [];
    main(["--add", "km", "អរគុណ (arkun) — thank you"], c, s => void out.push(s));
    // Both name the stored form: a session drafted with the one it had typed (symbion 916601-1c4).
    expect(out[0]).toBe("dupe: អរគុណ (arkun / awkun) ×1 — seen kept");
    expect(out.at(-1)).toStartWith("not new: km: អរគុណ (arkun / awkun) — a repeat");
    expect(out[2]).toBe(`  not stamped: --seen "km: អរគុណ" if you use it, --mark if the learner did`);
    expect(readFileSync(c.ledger, "utf8")).toBe(seed);
  });

  test("a genuinely new term is still added", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--add", "es", "el hilo — thread"], c, s => void out.push(s))).toBe(0);
    expect(out.join("\n")).toContain("+ - es: el hilo — thread");
    expect(readFileSync(c.ledger, "utf8")).toContain("el hilo — thread");
  });

  test("the same head in another language is a different term and is added", () => {
    const c = fixture("- es: la red — network | 2026-02-01 | seen: 2026-02-01\n");
    expect(main(["--add", "km", "la red — something else entirely"], c, () => {})).toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toContain("- km: la red —");
  });

  test("a dupe mid-batch does not stop the rest of the batch landing", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--add", "es", "-"], c, s => void out.push(s),
      () => "la red — a network of hosts\nel hilo — thread\n")).toBe(0);
    const joined = out.join("\n");
    expect(joined).toContain("dupe: la red");
    expect(joined).toContain("+ - es: el hilo — thread");
    const text = readFileSync(c.ledger, "utf8");
    expect(text).toContain("el hilo — thread");
    expect(text).toContain("la red — network | 2026-02-01 | ✓ | seen: 2026-02-01");
  });

  // The gloss stays as stored, and three sessions read `dupe … restamped` without
  // seeing that the sense they had used was not on disk.
  test("a repeat sharing no sense with the stored gloss names --gloss, and writes no gloss", () => {
    for (const sense of ["fishing net", "fishing net (not a network)"]) {
      const c = fixture(SEED);
      const out: string[] = [];
      main(["--add", "es", `la red — ${sense}`], c, s => void out.push(s));
      expect(out).toContain(`  gloss kept; if yours is another sense, not a rewording: --gloss "es: la red" ${JSON.stringify(sense)}`);
      expect(readFileSync(c.ledger, "utf8")).toContain("la red — network |");
    }
  });

  test("a word only in the stored gloss's lit. part is not a shared sense", () => {
    const cases: [string, string][] = [
      ["el redondeo — fillet (a CAD round); lit. 'the rounding'", "rounding (of a number)"],
      ["al pan, pan — lit. 'to bread, bread, and to wine, wine'; call a thing by its name", "wine"],
    ];
    for (const [stored, sense] of cases) {
      const term = stored.split(" — ")[0];
      const out: string[] = [];
      main(["--add", "es", `${term} — ${sense}`], fixture(`- es: ${stored} | 2026-02-01 | seen: 2026-02-01\n`), s => void out.push(s));
      expect(out).toContain(`  gloss kept; if yours is another sense, not a rewording: --gloss "es: ${term}" ${JSON.stringify(sense)}`);
    }
  });

  // Over 15 sessions read `have:` and picked no other term, and the budget added 0 (439846-e8a).
  test("an --add with a repeat names it as not new on its last line, beside what it added", () => {
    const out: string[] = [];
    main(["--add", "es", "-"], fixture(SEED), s => void out.push(s),
      () => "la red — a network\nel hilo — thread\nla red — the net\n");
    expect(out.at(-1)).toBe("added es: el hilo (3 entries); not new: es: la red, es: la red — " +
      "a repeat spends none of the new-term budget; pick another term for each you meant as new");
  });

  test("an --add with no repeat or a correction's repeat says nothing of it; with no budget, nothing of the budget", () => {
    const say = (c: Config, args: string[]) => {
      const out: string[] = [];
      main(args, c, s => void out.push(s));
      return out.filter(l => l.includes("not new:"));
    };
    expect(say(fixture(SEED), ["--add", "es", "el hilo — thread"])).toEqual([]);
    const c = fixture(SEED);
    main(["--correct", "es", "la rojo", "el rojo", "masculine"], c, () => {});
    expect(say(c, ["--correct", "es", "la rojo", "el rojo", "masculine"])).toEqual([]);
    expect(say({ ...fixture(SEED), fresh: 0 }, ["--add", "es", "la red — network"])).toEqual(["not new: es: la red"]);
  });

  // Whole-gloss containment fired on 729 of 1538 past repeat adds, nearly all rewordings.
  test("a repeat sharing a sense with the stored gloss names nothing", () => {
    const cases: [string, string][] = [
      [SEED, "la red — Network"],
      [SEED, "la red — the network, a mesh of hosts"],
      [SEED, "la red — net, fishing net"],
      [SEED, "la red"],
      ["- es: la cola — the queue | 2026-02-01 | seen: 2026-02-01\n", "la cola — queue of jobs"],
      ["- es: el lanzamiento — lit. 'the throwing'; release | 2026-02-01 | seen: 2026-02-01\n", "el lanzamiento — the release"],
      ["- es: partir — to split. Also to leave | 2026-02-01 | seen: 2026-02-01\n", "partir — to leave"],
    ];
    for (const [seed, body] of cases) {
      const out: string[] = [];
      main(["--add", "es", body], fixture(seed), s => void out.push(s));
      expect(out.some(l => l.includes("--gloss"))).toBe(false);
    }
  });
});

describe("--gloss", () => {
  const TRACKER = "- es: el rastreador — tracker (follows you; GPS) | 2026-09-01 | subj: privacy | seen: 2026-09-02\n";

  test("adds a sense to the gloss, keeping the head, the fields and the stamp", () => {
    const c = fixture(SEED + TRACKER);
    const out: string[] = [];
    expect(main(["--gloss", "el rastreador", "web crawler"], c, s => void out.push(s))).toBe(0);
    const line = "es: el rastreador — tracker (follows you; GPS); web crawler | 2026-09-01 | subj: privacy | seen: 2026-09-02";
    expect(readFileSync(c.ledger, "utf8")).toBe(`${SEED}- ${line}\n`);
    expect(out).toEqual([`glossed: ${line}`]);
  });

  test("--replace swaps the gloss and says what it replaced", () => {
    const c = fixture(SEED + TRACKER);
    const out: string[] = [];
    main(["--gloss", "el rastreador", "crawler", "--replace"], c, s => void out.push(s));
    expect(out).toEqual([
      "  was: tracker (follows you; GPS)",
      "reglossed: es: el rastreador — crawler | 2026-09-01 | subj: privacy | seen: 2026-09-02",
    ]);
  });

  test("a sense the gloss already holds is reported current and writes nothing", () => {
    const c = fixture(SEED + TRACKER);
    const out: string[] = [];
    main(["--gloss", "el rastreador", "gps"], c, s => void out.push(s));
    expect(out[0]).toStartWith("already current: es: el rastreador — tracker (follows you; GPS) |");
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED + TRACKER);
  });

  // The sidecar keys on termKey, so a gloss that moved the head would orphan its count.
  test("a Khmer term keeps its romanization and stays the same term", () => {
    const c = fixture(SEED);
    main(["--gloss", "teuk", "liquid, juice"], c, () => {});
    const [e] = parseLedger(readFileSync(c.ledger, "utf8"));
    expect(e.term).toBe("ទឹក (teuk) — water; liquid, juice");
    expect(e.line).toEndWith("| 2026-01-01 | seen: 2026-01-01");
  });

  test("moves every copy of the term and no other", () => {
    const c = fixture("- es: la red — network | 2026-02-01 | seen: 2026-02-01\n" +
      "- es: la redirección — redirect | 2026-02-02 | seen: 2026-02-02\n" +
      "- es: la red — the net | 2026-02-03 | seen: 2026-02-03\n");
    main(["--gloss", "la red", "fishing net"], c, () => {});
    expect(readFileSync(c.ledger, "utf8")).toBe("- es: la red — network; fishing net | 2026-02-01 | seen: 2026-02-01\n" +
      "- es: la redirección — redirect | 2026-02-02 | seen: 2026-02-02\n" +
      "- es: la red — the net; fishing net | 2026-02-03 | seen: 2026-02-03\n");
  });

  test("a gloss holding the field separator is refused and writes nothing", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--gloss", "la red", "net | web"], c, s => void out.push(s))).toBe(0);
    expect(out[0]).toStartWith('refused "net | web"');
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  test("a missing gloss, or --replace anywhere but last, is arg misuse", () => {
    const c = fixture(SEED);
    expect(main(["--gloss", "la red"], c, () => {})).toBe(2);
    expect(main(["--gloss", "la red", "--replace", "web"], c, () => {})).toBe(2);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  test("no match exits 0, says so and writes nothing", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--gloss", "nonesuch", "web"], c, s => void out.push(s))).toBe(0);
    expect(out[0]).toContain("no match");
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });
});

// A repeat --add with a fixed romanization is a dupe and keeps the old one, and no
// verb could set it: `vinh` for `viny` stayed beside a stray ✗ row (symbion 003757-551).
describe("--romanize", () => {
  const BACK = "- km: ត្រឡប់មកវិញ (trolop mok vinh) — to come back, to return | 2026-11-29 | subj: movement | seen: 2026-11-29\n";

  test("replaces the romanization on every copy, keeping the term, gloss, fields and stamp", () => {
    const copy = BACK.replace("to come back, to return | 2026-11-29", "return | 2026-11-30");
    const c = fixture(SEED + BACK + copy);
    const out: string[] = [];
    expect(main(["--romanize", "ត្រឡប់មកវិញ", "trolop mok viny"], c, s => void out.push(s))).toBe(0);
    const fixed = (l: string) => l.replace("(trolop mok vinh)", "(trolop mok viny)");
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED + fixed(BACK) + fixed(copy));
    expect(out).toEqual([
      "  was: (trolop mok vinh)",
      `romanized (2 lines): ${fixed(BACK).slice(2).trimEnd()}`,
    ]);
    // termOf keys the sidecar's dormancy count: it must not move.
    expect(parseLedger(readFileSync(c.ledger, "utf8")).map(termOf)).toEqual(parseLedger(SEED + BACK + copy).map(termOf));
  });

  test("gives a term with none a parenthetical, and leaves one in the gloss alone", () => {
    const c = fixture("- es: la red — network (LAN) | 2026-02-01 | seen: 2026-02-01\n");
    const out: string[] = [];
    main(["--romanize", "la red", "lah red"], c, s => void out.push(s));
    expect(readFileSync(c.ledger, "utf8")).toBe("- es: la red (lah red) — network (LAN) | 2026-02-01 | seen: 2026-02-01\n");
    expect(out.some(l => l.startsWith("  was:"))).toBe(false);
  });

  // Notes after the romanization hold the heard forms the Khmer rules keep; four live
  // ones did on 2026-12-01, three after ` — ` (which headOf cuts at) and one after `;`.
  test("replaces only the romanization, keeping each kind of note after it, gloss intact", () => {
    for (const note of [' — family: "khnyaum"', '; family: "too", final ch unreleased', " / khnyaum", " (cf. ñ) and more"]) {
      const c = fixture(`- km: ខ្ញុំ (khnyum${note}) — I/me | 2026-08-05 | ✓ | seen: 2026-09-09\n`);
      const out: string[] = [];
      main(["--romanize", "ខ្ញុំ", "khnyom"], c, s => void out.push(s));
      expect(readFileSync(c.ledger, "utf8")).toBe(`- km: ខ្ញុំ (khnyom${note}) — I/me | 2026-08-05 | ✓ | seen: 2026-09-09\n`);
      expect(out[0]).toBe(`  was: (khnyum${note})`);
    }
  });

  test("the form it already has is reported current and writes nothing", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    main(["--romanize", "ទឹក", "teuk"], c, s => void out.push(s));
    expect(out[0]).toStartWith("already current: km: ទឹក (teuk) — water |");
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });

  // A correction's head runs on past its parenthetical, so setting one would drop the right
  // form; with none, the note would land after the right form.
  test("a correction is refused with its line, and nothing is written", () => {
    const paren = "- km: dom (ដំ) → domlaeung — the whole verb | 2026-01-01 | ✗ | seen: 2026-01-01\n";
    const bare = "- es: costa → cuesta — o→ue | 2026-01-01 | ✗ | seen: 2026-01-01\n";
    for (const [line, needle] of [[paren, "km: dom"], [bare, "es: costa → cuesta"]] as const) {
      const c = fixture(SEED + line);
      const out: string[] = [];
      expect(main(["--romanize", needle, "x"], c, s => void out.push(s))).toBe(0);
      expect(out[0]).toStartWith(`refused ${JSON.stringify(needle)}`);
      expect(out.at(-1)).toEndWith(`; have: ${line.slice(2).trimEnd()}`);
      expect(readFileSync(c.ledger, "utf8")).toBe(SEED + line);
    }
  });

  // A shape splitParen does not know is refused, not mangled into `el foo (x) (sin cerrar`.
  test("an unclosed parenthetical is refused and writes nothing", () => {
    const seed = "- es: el foo (sin cerrar — a gloss | 2026-01-01 | seen: 2026-01-01\n";
    const c = fixture(seed);
    const out: string[] = [];
    main(["--romanize", "el foo", "x"], c, s => void out.push(s));
    expect(out[0]).toStartWith('refused "el foo"');
    expect(readFileSync(c.ledger, "utf8")).toBe(seed);
  });

  test("a form holding a paren, a note separator or the field separator is refused and writes nothing", () => {
    for (const form of ["(teuk)", "teuk — water", "teuk | x", "teuk; family", "teuk / tuk"]) {
      const c = fixture(SEED);
      const out: string[] = [];
      expect(main(["--romanize", "ទឹក", form], c, s => void out.push(s))).toBe(0);
      expect(out[0]).toStartWith(`refused ${JSON.stringify(form)}`);
      expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
    }
  });

  test("a missing form or an extra argument is arg misuse; no match exits 0", () => {
    const c = fixture(SEED);
    expect(main(["--romanize", "ទឹក"], c, () => {})).toBe(2);
    expect(main(["--romanize", "ទឹក", "teuk", "--replace"], c, () => {})).toBe(2);
    const out: string[] = [];
    expect(main(["--romanize", "nonesuch", "x"], c, s => void out.push(s))).toBe(0);
    expect(out[0]).toContain("no match");
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
  });
});

// A session renders P= from the version folder it started on, and an update leaves
// that folder on disk: the old code kept writing the ledger after a release shipped.
describe("a cached copy that is not the installed one", () => {
  // `<tmp>/plugins/cache/mkt/pastiche/{0.1.0,0.2.0}`, each lib a stub that says which ran;
  // `install` writes installed_plugins.json's records for pastiche@mkt.
  function plugins() {
    const base = join(mkdtempSync(join(tmpdir(), "pastiche-fwd-")), "plugins");
    const at = (v: string) => join(base, "cache", "mkt", "pastiche", v);
    for (const v of ["0.1.0", "0.2.0"]) {
      mkdirSync(join(at(v), "lib"), { recursive: true });
      writeFileSync(join(at(v), "lib", "pastiche.ts"), `console.log("ran ${v}", ...process.argv.slice(2));\n`);
    }
    const install = (...paths: string[]) => writeFileSync(join(base, "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "pastiche@mkt": paths.map(installPath => ({ scope: "user", installPath })) } }));
    return { base, at, install };
  }

  test("names the installed folder from an older one, and nothing from the installed one", () => {
    const q = plugins();
    q.install(q.at("0.2.0"));
    expect(installedCopy(q.at("0.1.0"))).toBe(q.at("0.2.0"));
    expect(installedCopy(q.at("0.2.0"))).toBeNull();
  });

  test("names nothing outside a plugin cache, or when the records disagree, or the folder is gone", () => {
    expect(installedCopy(join(import.meta.dir, ".."))).toBeNull();
    const q = plugins();
    q.install(q.at("0.2.0"), q.at("0.3.0"));
    expect(installedCopy(q.at("0.1.0"))).toBeNull();
    q.install(q.at("0.9.0"));
    expect(installedCopy(q.at("0.1.0"))).toBeNull();
    writeFileSync(join(q.base, "installed_plugins.json"), "{not json");
    expect(installedCopy(q.at("0.1.0"))).toBeNull();
  });

  test("run from an older folder, the CLI runs the installed copy with the same args", () => {
    const q = plugins();
    q.install(q.at("0.2.0"));
    copyFileSync(join(import.meta.dir, "..", "lib", "pastiche.ts"), join(q.at("0.1.0"), "lib", "pastiche.ts"));
    const run = (env: Record<string, string>) => spawnSync(process.execPath,
      [join(q.at("0.1.0"), "lib", "pastiche.ts"), "--path"],
      { encoding: "utf8", env: { ...process.env, PASTICHE_FORWARDED: "", ...env } });
    const r = run({});
    expect(r.stdout).toBe("ran 0.2.0 --path\n");
    expect(r.stderr).toContain(join(q.at("0.2.0"), "lib", "pastiche.ts"));
    expect(run({ PASTICHE_FORWARDED: "1", PASTICHE_DIR: q.base }).stdout).toBe(`${join(q.base, "ledger.md")}\n`);
  });
});

// Three outputs a session reads to check a write, each of which dropped the part
// that answers the check (tooling-journal review, 2026-09-26).
describe("write output carries the line it is about", () => {
  const LONG = "rechazar / el rechazo — to reject / the rejection (la red rechazó el SMS) | 2026-08-12 | seen: 2026-08-12";

  test("a dupe --add prints its have: line whole, stamp included", () => {
    // Cut at 96 chars, it lost the seen: stamp on 305 of 668 real ledger lines.
    const c = fixture(`- es: ${LONG}\n`);
    const out: string[] = [];
    main(["--add", "es", "rechazar / el rechazo — to refuse"], c, s => void out.push(s));
    expect(out.find(l => l.startsWith("  have:"))).toBe(`  have: es: ${LONG}`);
  });

  test("a --seen that changes the stamp names the line it landed on", () => {
    // A fragment that resolves to one term is only checkable if the output names it.
    const c = fixture(SEED);
    const out: string[] = [];
    main(["--seen", "teuk"], c, s => void out.push(s));
    expect(out).toEqual([`restamped: km: ទឹក (teuk) — water | 2026-01-01 | seen: ${NOW}`]);
  });

  // `| tail -1` cut the outcome off in 62 of 204 sessions, and four of them filed it as
  // a bug: a refused --tag and an unchanged --seen both read `have: <line>`, and an --add
  // read `(47 entries)` (symbion 496582-b7d, 339917-f0a, 195940-901).
  test("the last line of every write holds its outcome and the term as stored", () => {
    const fix = "- es: costa → cuesta — o→ue | 2026-01-01 | ✗ | seen: 2026-01-01\n";
    const seed = "- km: ទឹក (teuk) — water | 2026-01-01 | subj: food | seen: 2026-01-01\n" +
      `- es: hoy — today | ${NOW} | seen: ${NOW}\n` + fix + "- es: dos — two | 2026-01-01 | seen: 2026-01-01\n".repeat(2);
    const cases: [string[], string, string][] = [
      [["--seen", "teuk"], "restamped", "km: ទឹក (teuk)"],
      [["--seen", "hoy"], "already current", "es: hoy"],
      [["--mark", "teuk"], "✓", "km: ទឹក (teuk)"],
      [["--tag", "teuk", "food, home"], "tagged", "km: ទឹក (teuk)"],
      [["--tag", "teuk", "home"], "refused", "km: ទឹក (teuk)"],
      [["--gloss", "teuk", "juice"], "glossed", "km: ទឹក (teuk)"],
      [["--gloss", "teuk", "juice", "--replace"], "reglossed", "km: ទឹក (teuk)"],
      [["--romanize", "teuk", "tuk"], "romanized", "km: ទឹក (tuk)"],
      [["--romanize", "costa → cuesta", "x"], "refused", "es: costa → cuesta"],
      [["--add", "es", "la red — network"], "added", "es: la red"],
      [["--add", "es", "la red"], "added", "es: la red (6 entries"],
      [["--add", "km", "ទឹក (tuk) — juice"], "not new", "km: ទឹក (teuk)"],
      [["--correct", "es", "tiene", "tengo", "first person"], "added", "es: tiene → tengo"],
      [["--correct", "es", "costa", "cuesta", "o→ue"], "✗ again", "es: costa → cuesta"],
      [["--seen", "o"], "ambiguous", "es: hoy"],
      [["--seen", "hoy bogus"], "no match", "es: hoy"],
      [["--dedupe"], "merged 1 term", "5 → 4 lines"],
    ];
    for (const [args, outcome, term] of cases) {
      const out: string[] = [];
      expect(main(args, fixture(seed), s => void out.push(s))).toBe(0);
      expect(out.at(-1)).toStartWith(outcome);
      expect(out.at(-1)).toContain(term);
    }
  });

  test("--due marks an untagged item [untagged] and brackets a tagged one's subject", () => {
    const c = fixture("- km: ទឹក (teuk) — water | 2026-01-01 | subj: family | seen: 2026-01-01\n" +
      "- es: la red — network | 2026-02-01 | seen: 2026-02-01\n");
    const out: string[] = [];
    main(["--due"], c, s => void out.push(s));
    expect(out).toEqual([
      "2026-01-01  km: ទឹក (teuk) — water  [family]",
      "2026-02-01  es: la red — network  [untagged]",
      "1 of 2 terms untagged: es: la red",
    ]);
  });
});

// Legacy copies: --add has matched by term since 0.8.0, but 79 terms still held 193
// extra lines on 2026-09-29, and one of them (el intento) took 2 of 5 due slots.
// The merged line takes its gloss from the first copy and its seen, marks and
// subject from others, so a merge that keeps any one whole line fails.
describe("--dedupe", () => {
  const HEADER = "# ledger\n\nprose the merge must keep\n\n";
  const COPIES =
    "- es: el hilo — thread (of work) | 2026-08-15 | ✓ | subj: work | seen: 2026-09-20\n" +
    "- km: ទឹក (teuk) — water | 2026-01-01 | seen: 2026-01-01\n" +
    "- es: el hilo — the thread (an open thread) | 2026-09-04 | ✓✓ | subj: work, os | seen: 2026-09-24\n" +
    "- es: el hilo — thread (execution thread) | 2026-09-18 | seen: 2026-09-10\n";

  test("merges a term's copies into the first: its gloss and intro, the latest seen, most marks, every subject", () => {
    const c = fixture(HEADER + COPIES);
    const out: string[] = [];
    expect(main(["--dedupe"], c, s => void out.push(s))).toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toBe(HEADER +
      "- es: el hilo — thread (of work) | 2026-08-15 | ✓✓ | subj: work, os | seen: 2026-09-24\n" +
      "- km: ទឹក (teuk) — water | 2026-01-01 | seen: 2026-01-01\n");
    expect(out).toEqual(["  el hilo ×3", "merged 1 term: 4 → 2 lines"]);
  });

  // The term is `termKey`: a romanization in parentheses is not part of it, so
  // these two are one word. The language is part of it.
  test("merges romanization variants of one term, and never across languages", () => {
    const c = fixture(
      "- km: អរគុណ (arkun) — thank you | 2026-08-05 | ✓✓✓✓ | seen: 2026-09-24\n" +
      "- es: OK — okay | 2026-08-06 | seen: 2026-08-06\n" +
      "- km: អរគុណ (arkun / awkun) — thank you | 2026-09-09 | seen: 2026-09-14\n" +
      "- km: OK — okay | 2026-08-07 | seen: 2026-08-07\n");
    main(["--dedupe"], c, () => {});
    expect(readFileSync(c.ledger, "utf8")).toBe(
      "- km: អរគុណ (arkun) — thank you | 2026-08-05 | ✓✓✓✓ | seen: 2026-09-24\n" +
      "- es: OK — okay | 2026-08-06 | seen: 2026-08-06\n" +
      "- km: OK — okay | 2026-08-07 | seen: 2026-08-07\n");
  });

  test("a ledger with no copies is left byte-for-byte alone, and says so", () => {
    const c = fixture(SEED);
    const out: string[] = [];
    expect(main(["--dedupe"], c, s => void out.push(s))).toBe(0);
    expect(readFileSync(c.ledger, "utf8")).toBe(SEED);
    expect(out).toEqual(["no copies: 2 terms, one line each"]);
  });

  // Line count alone hid the copies for a month: every --add printed "(N entries)"
  // while 193 of them were repeats. The term count prints only when it differs.
  test("--add prints the term count beside the line count when copies exist", () => {
    const c = fixture(COPIES);
    const out: string[] = [];
    main(["--add", "es", "el puerto — port"], c, s => void out.push(s));
    expect(out.at(-1)).toBe("added es: el puerto (5 entries, 3 terms)");
  });
});
