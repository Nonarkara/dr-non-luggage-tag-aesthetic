#!/usr/bin/env node
/**
 * tag-audit — the PO Completeness gate, made runnable.
 *
 * `docs/critique-checklist.md` is the human gate. This is the machine half:
 * the subset of that checklist a computer can decide without judgment.
 *
 * It cannot tell you whether an element carries meaning. It can tell you that
 * a corner is rounded, that the id outranks the destination, that a colour
 * appears with no domain behind it, or that a banned typeface crept in.
 *
 * Usage:
 *   node tools/tag-audit.mjs [path] [--strict] [--json]
 *
 * Exit: 0 clean (or warnings only) · 1 errors found · 2 bad usage
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

const SCAN_EXT = ['.html', '.css', '.js', '.mjs', '.jsx', '.ts', '.tsx', '.svelte', '.vue'];
// `.non-slop/` is the vendored instrument, not a tag surface. Its colour
// catalogs list the indigo hexes they detect, and its spatial fixtures contain
// the defects they prove (off-scale gaps, rounded corners, pure black). Scoring
// those strings as luggage-tag UI is what turned the PO gate red the moment the
// design law was adopted. The instrument's own scanner skips this folder, and
// quietenVendor excludes it from eslint, oxlint, and tsc, for the same reason:
// a gate that fails on vendored code is a gate that gets switched off.
// Product files stay on every rule, at the same severity. The folder is a path
// segment, so a refresh of the vendor cannot reopen the gate by adding a file.
const SKIP = [
  /node_modules/,
  /\.git/,
  /dist/,
  /build/,
  /package-lock\.json$/,
  /tools\/tag-audit\.mjs$/,
  /(?:^|[\\/])\.non-slop(?:[\\/]|$)/,
];

/** Each rule: {re, msg, severity, note?}. `error` blocks ship; `warn` asks a human. */
const RULES = {
  // ── Material: the tag is a flat printed object ────────────────────────
  material: [
    { re: /border-radius\s*:\s*(?!\s)(?!0\b|50%|var\(--tag-radius\))[^;]+/g,
      msg: 'Rounded corner. A tag is die-cut, not a pill. --tag-radius is 0.' },
    { re: /borderRadius\s*:\s*['"](?!0|50%)/g,
      msg: 'Rounded corner (JS style). --tag-radius is 0.' },
    { re: /box-shadow\s*:(?![^;]*inset)[^;]*[1-9]/g,
      msg: 'Drop shadow. Printed ink casts none. Use a rule, not elevation.' },
    { re: /(radial|conic)-gradient\s*\(/g,
      msg: 'Radial or conic gradient. No press makes this mark.' },
    { re: /repeating-(linear|radial)-gradient\s*\(/g,
      msg: 'Repeating gradient. Legitimate only for a machine symbol (barcode bars) or a carrier livery band. Decorative stripes fail PO.',
      severity: 'warn' },
    { re: /backdrop-filter\s*:|filter\s*:[^;]*blur\s*\(/g,
      msg: 'Blur / glassmorphism. Checklist (f): do not invert the tag into a dark glass card.' },
  ],

  // ── Type: four ranks, and the object is not a template ───────────────
  type: [
    { re: /['"](Inter|Roboto|Poppins|Montserrat|Open Sans|Lato|Geist|Space Grotesk|Manrope|DM Sans)['"]/g,
      msg: 'Banned template typeface. Recognisable as machine output; the tag uses a condensed grotesque.' },
    { re: /family=(Inter|Roboto|Poppins|Montserrat|Open\+Sans|Lato|Geist|Space\+Grotesk)\b/g,
      msg: 'Banned template typeface in a font URL.' },
    { re: /font-size\s*:\s*(?!var\(--tag-)[0-9.]+(px|rem|em)/g,
      msg: 'Off-token font-size. Size is information — it comes from a rank token, not a number.',
      severity: 'warn' },
  ],

  // ── Colour: ground + ink. Colour is a domain, never a rank ───────────
  colour: [
    { re: /#(?:6366f1|818cf8|8b5cf6|a855f7|7c3aed|6d28d9|4f46e5)\b/gi,
      msg: 'Indigo/violet accent. The most-cited tell of generated design, and no domain owns it.' },
    { re: /#(?:3b82f6|2563eb|60a5fa)\b/gi,
      msg: 'Default framework blue. Not a domain colour.' },
    { re: /#(?:0{3}|0{6})\b/g,
      msg: 'Pure #000. Thermal ink is #111111 — pure black reads as unstyled, not as printed.',
      severity: 'warn' },
  ],

  // ── PO Completeness: noise the gate already forbids in prose ─────────
  noise: [
    { re: /(?:seamless(?:ly)?|cutting-edge|unlock the power|transform your|elevate your|supercharge|revolutionis|game-chang)\w*/gi,
      msg: 'Marketing sentence. Checklist (b): no filler, motivational, or marketing copy.' },
    { re: /(?:Welcome back|Get started in|Now in Beta|Powered by AI)/gi,
      msg: 'Filler chrome. No domain owns it.' },
    { re: /[\u{1F300}-\u{1FAFF}\u{2728}\u{2B50}\u{1F947}-\u{1F949}]/gu,
      msg: 'Emoji. Checklist (b): no emoji, sparkle, or "welcome back".' },
  ],
};

/** Rules that only make sense inside a rendered surface. */
const UI_ONLY = new Set(['noise']);
const UI_EXT = ['.html', '.jsx', '.tsx', '.svelte', '.vue'];

/**
 * Blank out comment spans so a rule never fires on prose describing that rule.
 * Padding preserves column numbers.
 */
function stripComments(line) {
  const pad = (m) => ' '.repeat(m.length);
  let out = line.replace(/\/\*[\s\S]*?\*\//g, pad).replace(/<!--[\s\S]*?-->/g, pad);
  if (/^\s*(?:\/\/|\/\*|\*|<!--)/.test(out)) return ' '.repeat(line.length);
  const s = out.search(/(?<!:)\/\//);
  return s === -1 ? out : out.slice(0, s) + ' '.repeat(out.length - s);
}

/**
 * Blank out `.tag-noise` regions.
 *
 * The examples are before/after demonstrations: the Before panel is SUPPOSED to
 * fail the gate. `.tag-noise` is the repo's existing vocabulary for that, so it
 * is reused here rather than inventing a second marker. Newlines are preserved
 * so reported line numbers stay true.
 */
function maskNoise(text, isUi) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  let out = text.replace(/\.tag-noise[^{]*\{[^}]*\}/g, blank); // CSS rule blocks
  if (!isUi) return out;
  // Single elements declared as deliberate failures.
  out = out.replace(/<(\w+)[^>]*\bdata-po="fail"[^>]*>[\s\S]*?<\/\1>/g, blank);
  // HTML subtree: from the opening tag carrying tag-noise to its matching close.
  const open = /<(\w+)([^>]*\bclass="[^"]*\btag-noise\b[^"]*"[^>]*)>/g; // subtree form
  let m;
  while ((m = open.exec(out)) !== null) {
    const tag = m[1];
    let depth = 1, i = open.lastIndex;
    const step = new RegExp(`<${tag}\\b|</${tag}>`, 'g');
    step.lastIndex = i;
    let t;
    while (depth > 0 && (t = step.exec(out)) !== null) {
      depth += t[0].startsWith('</') ? -1 : 1;
      i = step.lastIndex;
    }
    out = out.slice(0, m.index) + blank(out.slice(m.index, i)) + out.slice(i);
    open.lastIndex = m.index;
  }
  return out;
}

/**
 * A press lays down solid ink. It cannot blend.
 *
 * So a two-stop gradient whose stops MEET at the same position is not a
 * gradient at all — it is a hard split, the mark a two-pass press makes, and
 * it is how Stock B encodes two domains on one face. A gradient whose stops
 * do NOT meet renders a colour transition, which no press can do.
 *
 * The distinction is structural, so it is checked structurally rather than
 * banned by keyword.
 */
function checkGradients(text, rel) {
  const found = [];
  const re = /(?<!repeating-)linear-gradient\s*\(([^;]*?)\)\s*(?:;|$)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    // Split on top-level commas only — `var(--x, 46%)` carries its own comma.
    const parts = [];
    let depth = 0, buf = '';
    for (const ch of m[1]) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(buf); buf = ''; continue; }
      buf += ch;
    }
    parts.push(buf);
    // Drop a leading direction argument (`to bottom`, `90deg`).
    const stops = parts
      .map((x) => x.trim().replace(/\s+/g, ' '))
      .filter(Boolean)
      .filter((x, i) => !(i === 0 && /^(to\s|[\d.-]+deg|[\d.-]+turn)/.test(x)));
    // A press split: every stop carries BOTH a start and an end position, so
    // adjacent stops butt against each other and no transition is rendered.
    const twoPos = /\s(?:[\d.-]+%?|var\([^)]*\))\s+(?:[\d.-]+%?|var\([^)]*\))$/;
    const meets = stops.length >= 2 && stops.every((x) => twoPos.test(x));
    if (!meets) {
      found.push({
        file: rel, line: text.slice(0, m.index).split('\n').length, col: 1,
        match: 'linear-gradient(…)',
        msg: 'Blended gradient. A press lays flat ink — a two-domain split must use hard stops that meet at one position (`A 0 46%, B 46% 100%`).',
        severity: 'error',
      });
    }
  }
  return found;
}

/**
 * Stock B: three inks maximum, and the stock colour is one of them.
 *
 * That constraint is what produced every quality worth copying from a printed
 * tag. Counted per face, because the face is the object a press ran.
 */
function checkInkLimit(text, rel) {
  const found = [];
  const face = /<[^>]*class="[^"]*\bpt-face\b[^"]*"[^>]*>/g;
  let m;
  while ((m = face.exec(text)) !== null) {
    // Take the subtree by div balance from this opening tag.
    let depth = 1, i = face.lastIndex;
    const step = /<div\b|<\/div>/g; step.lastIndex = i;
    let t;
    while (depth > 0 && (t = step.exec(text)) !== null) {
      depth += t[0].startsWith('</') ? -1 : 1;
      i = step.lastIndex;
    }
    const sub = text.slice(m.index, i);
    const inks = new Set();
    for (const k of sub.matchAll(/var\(--ink-([a-z]+)\)/g)) inks.add(k[1]);
    for (const k of sub.matchAll(/data-domain="([a-z]+)"/g)) inks.add(k[1]);
    for (const k of sub.matchAll(/#[0-9a-f]{6}\b/gi)) inks.add(k[0].toLowerCase());
    if (inks.size > 3) {
      found.push({
        file: rel, line: text.slice(0, m.index).split('\n').length, col: 1,
        match: [...inks].join(' '),
        msg: `Ink limit: ${inks.size} inks on one face. Stock B allows three, and the stock colour is one of them (docs/stocks.md).`,
        severity: 'error',
      });
    }
  }
  return found;
}

/** White type on a yellow field fails contrast, and the NYCTA system bans it outright. */
function checkOchre(text, rel) {
  const found = [];
  for (const m of text.matchAll(/data-domain="ochre"[^>]*>/g)) {
    const after = text.slice(m.index, m.index + 500);
    if (/--on-field:\s*var\(--stock-|color:\s*(#f|white|var\(--stock-cream)/i.test(after)) {
      found.push({ file: rel, line: text.slice(0, m.index).split('\n').length, col: 1,
        match: 'ochre + light type',
        msg: 'Light type on the ochre field. Dark ink only on yellow — the same rule the NYCTA trunk palette enforces.',
        severity: 'error' });
    }
  }
  return found;
}

/**
 * Validate the Stock B palette itself.
 *
 * Every `[data-domain]` rule declares a `--field` and the `--on-field` ink that
 * must survive it. Those are known hex values, so the pairing can be checked
 * rather than trusted — a palette that ships an unreadable pair has failed at
 * the only thing a tag does.
 */
function checkFieldContrast(text, rel) {
  const found = [];
  const vars = {};
  for (const m of text.matchAll(/--((?:ink|stock)-[a-z]+):\s*(#[0-9a-fA-F]{6})/g)) vars[m[1]] = m[2];
  if (!Object.keys(vars).length) return found;

  const lum = (hex) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };

  const rule = /\[data-domain="([a-z]+)"\][^{]*\{([^}]*)\}/g;
  let m;
  while ((m = rule.exec(text)) !== null) {
    const f = (m[2].match(/--field:\s*var\(--((?:ink|stock)-[a-z]+)\)/) || [])[1];
    const o = (m[2].match(/--on-field:\s*var\(--((?:ink|stock)-[a-z]+)\)/) || [])[1];
    if (!f || !o || !vars[f] || !vars[o]) continue;
    const r = ratio(vars[f], vars[o]);
    if (r < 3) {
      found.push({
        file: rel, line: text.slice(0, m.index).split('\n').length, col: 1,
        match: `${m[1]}: ${vars[o]} on ${vars[f]} = ${r.toFixed(2)}:1`,
        msg: 'Field/ink pair below 3:1. Large display type needs 3:1 minimum — a tag that cannot be read has failed at the only thing it does.',
        severity: 'error',
      });
    }
  }
  return found;
}

/**
 * The accumulation rule.
 *
 * Ephemera is evidence, not decoration. A stamp records that a station handled
 * the object; handwriting records that a human overrode the machine; a tear
 * records that a stub was claimed. So each mark declares the event it records.
 *
 * A mark with no event is manufactured wear — the thing wabi-sabi is not.
 */
const EVENT_MARKS = ['eph-stamp', 'eph-hand', 'eph-perf--torn', 'eph-fade', 'eph-stack'];

function checkEphemeraEvents(text, rel) {
  const found = [];
  for (const m of text.matchAll(/<[a-z]+[^>]*\bclass="([^"]*)"[^>]*>/gi)) {
    const cls = m[1];
    const mark = EVENT_MARKS.find((k) => new RegExp(`\\b${k}\\b`).test(cls));
    if (!mark) continue;
    if (/\bdata-event="[a-z-]+"/.test(m[0])) continue;
    found.push({
      file: rel, line: text.slice(0, m.index).split('\n').length, col: 1, match: mark,
      msg: `Ephemeral mark with no declared event. Add data-event="…" naming what happened, or remove the mark — evidence, not decoration (docs/ephemera.md).`,
      severity: 'error',
    });
  }
  return found;
}

async function collect(root) {
  const out = [];
  async function walk(dir) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (SKIP.some((re) => re.test(relative(root, p)))) continue;
      if (e.isDirectory()) await walk(p);
      else if (SCAN_EXT.some((x) => p.endsWith(x))) out.push(p);
    }
  }
  const s = await stat(root).catch(() => null);
  if (!s) return [];
  if (s.isFile()) return SCAN_EXT.some((x) => root.endsWith(x)) ? [root] : [];
  await walk(root);
  return out;
}

/**
 * Hierarchy is the one rule that needs the whole file, not one line:
 * the id must never outrank the destination. That is a domain error.
 */
function checkHierarchy(text, rel) {
  const found = [];
  const sizeOf = (token) => {
    const m = text.match(new RegExp(`--tag-size-${token}\\s*:\\s*([^;]+);`));
    if (!m) return null;
    const rem = m[1].match(/([\d.]+)rem/);
    const clampMax = m[1].match(/clamp\([^,]+,[^,]+,\s*([\d.]+)rem/);
    return clampMax ? parseFloat(clampMax[1]) : rem ? parseFloat(rem[1]) : null;
  };
  const dest = sizeOf('dest'), lpn = sizeOf('lpn');
  if (dest !== null && lpn !== null && lpn >= dest) {
    found.push({
      file: rel, line: 1, col: 1, match: `lpn ${lpn}rem >= dest ${dest}rem`,
      msg: 'Inverted hierarchy: the id is not smaller than the destination. Size is information — this says the machine key outranks where the bag goes.',
      severity: 'error',
    });
  }
  return found;
}

/** A coloured element with no declared domain fails size–domain coherence (e). */
function checkDomainColour(text, rel) {
  const found = [];
  const re = /var\(--tag-domain-(priority|crew|hazard)\)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const around = text.slice(Math.max(0, m.index - 400), m.index + 400);
    if (!/data-domain|\[data-domain|--tag-domain-mark/.test(around)) {
      found.push({
        file: rel, line: text.slice(0, m.index).split('\n').length, col: 1, match: m[0],
        msg: 'Domain colour with no data-domain nearby. Checklist (e): colour marks a domain that is in the record, never "energy".',
        severity: 'warn',
      });
    }
  }
  return found;
}

/**
 * MoMA Law II (the closed spacing scale) and Law VIII (one hairline), applied
 * to the structural layer only.
 *
 * The split the whole system rests on: the frame is modular and checkable; the
 * skin is not. A stamp rotated 6 degrees, a 2.5px stamp rule, a 1px press drift
 * — those record an event that happened, and snapping them to a grid would be
 * manufactured wear, which is the one thing wabi-sabi forbids. So the ephemera
 * layer is exempt by name, and the exemption is narrow enough to be a decision
 * rather than a loophole: it needs an `eph` marker on the line or the file.
 *
 * Reasoning: docs/moma.md.
 */
const MOMA_SCALE = new Set([0, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 120, 160]);
const SPACING_PROP = /(?:^|[;{\s])(margin|padding|gap|row-gap|column-gap|inset)(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?\s*:/i;
const LINE_PROP = /(?:^|[;{\s])(?:border(?:-(?:top|right|bottom|left|block|inline))?(?:-width)?|outline(?:-width)?)\s*:/i;
const SPACING_TOKEN = /--[\w-]*(?:space|pad|gap)[\w-]*\s*:/i;
const LINE_TOKEN = /--[\w-]*(?:rule|hairline|border)[\w-]*(?:-width)?\s*:/i;
const EPH_MARKER = /--eph-|\.eph-|\[data-eph|\[data-event|eph-/;

/* The face is the depicted object, and it has its own physical scale — a 50.8mm
 * printed face is not a 1280px page, and forcing the page's 4px base into it
 * would flatten the density that does the sorting work. MoMA's own precedent is
 * the same split: their laws govern the wall, not the painting hanging on it. */
const FACE_MARKER = /--tag-gutter|--tag-gap-|--tag-pad-zone|--tag-face-|--printed-(?!rule)|\.pt-face/;

/**
 * A border is one of two things and never something in between.
 *   0/1/2px  a LINE. 1 is the hairline; 2 is the object's own edge, Law VIII's
 *            "deliberate emphasis" carve-out and the only second weight allowed.
 *   >=4 on scale  a BAND — a colour block that happens to be declared as a
 *            border, like the domain rail. It is ink, not chrome.
 * 1.5, 2.5, 3, 5, 6 are neither: too thick to read as a rule, too thin to read
 * as a field. That band is where "a second design language" lives.
 */
const isLineWeight = (px) => px <= 2 ? Number.isInteger(px) : MOMA_SCALE.has(px) && px >= 4;

function checkMomaScale(text, rel) {
  if (/ephemera/.test(rel)) return [];
  const found = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = stripComments(raw);
    if (!line.trim() || EPH_MARKER.test(line) || FACE_MARKER.test(line)) return;
    if (/tag-audit-ignore|clamp\(|calc\(|cqi|vw|vh|%/.test(line)) return;

    const isSpace = SPACING_PROP.test(line) || SPACING_TOKEN.test(line);
    const isLine = LINE_PROP.test(line) || LINE_TOKEN.test(line);
    if (!isSpace && !isLine) return;

    const re = /(-?\d*\.?\d+)(px|rem)\b/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      const px = Math.abs(m[2] === 'rem' ? parseFloat(m[1]) * 16 : parseFloat(m[1]));
      const ok = isLine && !isSpace ? isLineWeight(px) : MOMA_SCALE.has(px);
      if (ok) continue;
      found.push({
        file: rel, line: i + 1, col: m.index + 1, match: m[0],
        msg: isLine && !isSpace
          ? `Border ${px}px is neither a line nor a band. MoMA Law VIII: 1px is the hairline, 2px is the object's own edge, and 4px or more on the scale is a colour band. In between is a second design language arguing with the first. docs/moma.md`
          : `Spacing ${px}px is off the closed scale (0 4 8 12 16 20 24 32 40 48 64 80 96 120 160). MoMA Law II: two elements align when their values come from the same small set, and cannot when the set is open. The ephemera layer is exempt; the frame is not. docs/moma.md`,
        severity: 'error',
      });
    }
  });
  return found;
}

async function scanFile(file, root) {
  const rel = relative(root, file).split(sep).join('/');
  const raw = await readFile(file, 'utf8');
  const ui = UI_EXT.some((x) => file.endsWith(x));
  const text = maskNoise(raw, ui);
  const out = [];

  text.split(/\r?\n/).forEach((raw, i) => {
    if (/tag-audit-ignore/.test(raw)) return;
    const line = stripComments(raw);
    for (const [cat, rules] of Object.entries(RULES)) {
      if (UI_ONLY.has(cat) && !ui) continue;
      for (const r of rules) {
        r.re.lastIndex = 0;
        let m;
        while ((m = r.re.exec(line)) !== null) {
          out.push({ file: rel, line: i + 1, col: m.index + 1, match: m[0].slice(0, 60),
                     msg: r.msg, severity: r.severity ?? 'error' });
        }
      }
    }
  });

  out.push(...checkHierarchy(text, rel), ...checkDomainColour(text, rel),
           ...checkGradients(text, rel), ...checkInkLimit(text, rel), ...checkOchre(text, rel),
           ...checkFieldContrast(text, rel), ...checkMomaScale(text, rel),
           ...(ui ? checkEphemeraEvents(text, rel) : []));
  return out;
}

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log(`tag-audit — the machine half of the PO Completeness gate.

  node tools/tag-audit.mjs [path] [--strict] [--json]

  --strict  exit 1 on errors (CI)
  --json    machine-readable

It decides what a computer can decide. Meaning, non-redundancy, and whether an
element earns its place remain human questions — docs/critique-checklist.md.`);
  process.exit(0);
}
const json = args.includes('--json');
const root = resolve(process.cwd(), args.find((a) => !a.startsWith('--')) ?? '.');
const files = await collect(root);
const findings = (await Promise.all(files.map((f) => scanFile(f, root)))).flat();
const errors = findings.filter((f) => f.severity === 'error').length;
const warnings = findings.length - errors;

if (json) {
  console.log(JSON.stringify({ root, files: files.length, errors, warnings, findings }, null, 2));
} else {
  console.log(`tag-audit  ${files.length} files scanned · ${errors} error(s) · ${warnings} warning(s)\n`);
  let last = '';
  for (const f of findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    if (f.file !== last) { console.log(`${f.file}`); last = f.file; }
    console.log(`  ${f.severity === 'error' ? '✗' : '!'} ${String(f.line).padStart(4)}:${String(f.col).padEnd(3)} ${f.msg}  \`${f.match}\``);
  }
  console.log(findings.length ? `\n${errors} error(s), ${warnings} warning(s).` : 'PO gate (machine half): clean.');
}
process.exit(errors > 0 ? 1 : 0);
