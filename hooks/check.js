#!/usr/bin/env node
// Slop detection over a transcript. inject.js calls it, Hermes runs it with
// --json, and readable-responses 0.6 loads lastTurn and prosify from it.
//
// Blocks nothing. A Stop hook can block and send the model back to rewrite, but
// the rewrite ships as a second message for one prompt. The lint runs at
// PostToolUse and UserPromptSubmit instead. Both write additionalContext, which
// steers the next words the model writes and costs no extra generation.
//
// Reports only the patterns.json sets named in hook_confidence. ambiguous_words
// stay out: "harness", "landscape" and "robust" are real technical words.

const fs = require('fs');
const path = require('path');

const P = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'patterns.json'), 'utf8')
);

// Model output uses curly quotes. Every apostrophe pattern in patterns.json is
// written with a straight quote, so "It’s not X, it’s Y" escaped the contrast
// set. The curly double quote also has to become straight before prosify strips
// quoted citations.
function normalize(text) {
  return text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
}

// Regex for a stem and its inflections. The lists hold stems, and a bare \b stem
// \b missed "leverages", "delving" and "fostered". Mirrors inflect() in
// tools/lint.py; tests/corpus.json holds both to the same answers.
function inflect(word) {
  if (word.endsWith('ic')) return `${word}(?:ally|s)?`;
  if (word.endsWith('e')) return `${word.slice(0, -1)}(?:e|es|ed|ing|ely)`;
  // A consonant before the y takes -ies: `tapestry`, `tapestries`.
  if (word.endsWith('y') && !'aeiou'.includes(word[word.length - 2])) {
    return `(?:${word}|${word.slice(0, -1)}ies)`;
  }
  return `${word}(?:s|es|ed|ing|ly)?`;
}

// Returns every assistant text in the last turn, the text and uuid of its final
// message, and the user prompt that opened the turn.
//
// One turn spans many assistant entries: Claude Code writes a new entry per text
// block, so prose written before a tool call sits several entries back. Reading
// only the final entry left most of a tool-using turn unchecked.
//
// With no text after the newest prompt, the walk goes on to the turn before it,
// which is what UserPromptSubmit reports. Mid-turn passes currentOnly, because
// that turn has already been reported.
//
// finished is false while the turn's newest assistant entry or tool result still
// leads to more work: a tool result, a tool call, thinking, or text that
// Claude Code marks stop_reason "tool_use".
function lastTurn(transcriptPath, { currentOnly = false } = {}) {
  const out = { assistant: null, final: null, uuid: null, user: null, opener: null, finished: null };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return out;

  const lines = readTail(transcriptPath).trim().split('\n');
  const texts = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    // Another session's message is meta and opens a turn; promptSource marks it.
    if (isToolResult(entry)) {
      out.finished ??= false;
      continue;
    }
    if (entry.isMeta && !entry.promptSource) continue;
    const text = textOf(entry);
    if (entry.type === 'assistant') {
      out.finished ??= Boolean(text) && entry.message?.stop_reason !== 'tool_use';
    }
    // A prompt newer than any text belongs to a later turn than the one returned.
    if (entry.type === 'user' && !texts.length) out.finished = null;
    // Ahead of the empty-text skip: an image-only prompt still opens a turn.
    if (entry.type === 'user' && (currentOnly || texts.length)) {
      out.user = text;
      out.opener = entry.uuid || null;
      break;
    }
    if (!text || entry.type !== 'assistant') continue;
    if (!out.uuid) out.uuid = entry.uuid || null;
    texts.unshift(text);
  }
  out.assistant = texts.join('\n\n') || null;
  out.final = texts[texts.length - 1] || null;
  return out;
}

// PostToolUse fires on every tool call, so a full read of a long transcript costs
// megabytes per call. One turn fits in the tail. The first line of the tail is cut
// mid-record; lastTurn drops it on the JSON.parse.
const TAIL_BYTES = 256 * 1024;

function readTail(file) {
  const size = fs.statSync(file).size;
  if (size <= TAIL_BYTES) return fs.readFileSync(file, 'utf8');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(TAIL_BYTES);
    fs.readSync(fd, buf, 0, TAIL_BYTES, size - TAIL_BYTES);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// A tool result is a user entry by transcript type only. It carries no prose and
// must not end the walk backwards through a turn.
function isToolResult(entry) {
  if (entry.toolUseResult !== undefined) return true;
  const content = entry.message?.content;
  return Array.isArray(content) && content.some(b => b.type === 'tool_result');
}

function textOf(entry) {
  const content = entry.message?.content;
  if (typeof content === 'string') return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n');
  return text.trim() || null;
}

// Code, quoted examples and blockquotes are not the writer's own prose. A
// double-quoted span is how you cite slop, and this plugin's own subject is
// banned words, so flagging the citation is its most common false positive.
// The span must stay on one line; a quote that spans lines is usually prose.
function prosify(text, codeSpan = '') {
  return normalize(text)
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`]*`/g, codeSpan)
    .replace(/"[^"\n]*"/g, '""')
    .split('\n')
    .filter(l => !l.trimStart().startsWith('>'))
    .join('\n');
}

function sentences(prose) {
  return prose
    // The lookbehind ends a heading at its own line break, blank line or not.
    .split(/\n{2,}|(?<=[.!?])\s+(?=[A-Z"'—])|\n(?=[-*|#])|(?<=(?:^|\n)#{1,6} [^\n]*)\n/)
    .map(s => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const TRIADS = Object.values(P.triad_words || {}).map(words => {
  const item = `(?:${words.join('|')})(?![\\w-])`;
  // The second lookbehind keeps the tail of a list of four or more from reading
  // as a triad. It asks for a listed word before the comma, so an introductory
  // phrase ("In practice, ...") does not hide a triad.
  return new RegExp(
    `(?<![\\w-])(?<!\\b(?:${words.join('|')}), ((a|an|the) )?)${item}, ((a|an|the) )?${item},? and ((a|an|the) )?${item}`,
    'i'
  );
});

const wordCount = s => s.split(/\s+/).filter(Boolean).length;

// A list item, heading, table row or rule carries its own visual break, so it
// never counts toward a paragraph or an unbroken block.
const isStructural = line => /^\s*([-*+]\s|\d+[.)]\s|#{1,6}\s|\||---)/.test(line);
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
// A short label followed by its value: one row of a table written as prose.
const LABELLED = /^[^:\n]{1,40}:\s+\S/;
// Openers that spend the first sentence on intent instead of the finding.
const PREAMBLE = /^(?:let(?:'s| me)\b|i'?ll\b|i will\b|i'?m going to\b|here'?s what\b|sure[,.!]|great[,.!]|first,|to start\b|looking at\b|based on\b)/i;

// Without the abbreviation lookbehind, "e.g. The" splits one long sentence into
// two short ones and it goes unreported. The closing and opening marks keep
// "**A bold lead.** Next" and ". `flag` does" from reading as one sentence.
// sentences() stays separate: the phrase patterns also need it to break at
// headings and bullets.
const SENTENCE_BREAK = /(?<=[.!?](?:\*\*|[*_)"])?)(?<!\b(?:e\.g|i\.e|etc|vs|cf|al|approx|Dr|Mr|Mrs|Ms|Prof|Fig)\.)\s+(?=[\p{Lu}\d"'(—`*[])/u;

const paragraphs = prose =>
  prose
    .split('\n')
    .map(l => (isStructural(l) ? '' : l))
    .join('\n')
    .split(/\n\s*\n/)
    .map(block => block.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

// Runs of consecutive lines that pass `belongs`.
function lineRuns(lines, belongs) {
  const runs = [[]];
  for (const line of lines) {
    if (belongs(line)) runs[runs.length - 1].push(line.trim());
    else runs.push([]);
  }
  return runs.filter(run => run.length);
}

// Whether a reply's first line, headings aside, is prose. Read from the raw text:
// prosify removes a leading fence or quote, which would promote a later line.
function opensInProse(raw) {
  const first = raw.split('\n').find(l => l.trim() && !/^\s*(#{1,6}\s|---)/.test(l));
  return Boolean(first) && !isStructural(first) && !/^\s*(```|~~~|>)/.test(first);
}

const TABLE_ROW = /^\s*\|.*\||^\s*\|?[ \t]*:?-+:?[ \t]*\|/m;

// Whether the reply names what the pick was chosen from. Without that the pick is
// a next step, and there is nothing to put in a table.
function choosesAmongOptions(pick, context) {
  // Case decides here: "over Postgres" compares, "over the file" does not.
  const overNamed = P.cased_choice_markers.some(p => new RegExp(p).test(pick));
  if (overNamed || anyMatch(P.choice_markers, pick)) return true;
  // Options seen only around the pick count when the pick chooses. Tables and
  // lists usually hold results or steps, and "I'd add a test" picks nothing.
  if (!anyMatch(P.choosing_markers, pick)) return false;
  const items = context.split('\n').filter(l => LIST_ITEM.test(l));
  return TABLE_ROW.test(context) || anyMatch(P.option_markers, context) || items.length >= 2;
}

// Models more often state the reason next to the pick than mark it with
// "because": as a clause of the same sentence, or as the sentence after it.
function statesReason(pick, laterInBlock, laterBlocks) {
  const marker = P.recommendation_markers
    .map(p => pick.match(new RegExp(p, 'i')))
    .find(Boolean);
  if (anyMatch(P.reason_clause_markers, pick.slice(marker.index + marker[0].length))) return true;
  const isProse = s => !/^\s*([-*+]\s|\d+[.)]\s|\||#)/.test(s);
  const nextBlock = laterBlocks.find(isProse);
  const following = [...laterInBlock, ...sentences(nextBlock || '').slice(0, 1)];
  return following.some(s => isProse(s) && !s.endsWith('?'));
}

// The first pick among named options that lacks a reason or a table, or null.
// "Near" is counted in blank-line blocks, headings aside: a reason marker may sit
// one block from its pick, and options and their table two, since a lead-in often
// separates them.
function unsupportedPick(prose) {
  const blocks = prose
    .split(/\n\s*\n/)
    .filter(b => b.trim() && !/^\s*#{1,6} [^\n]*$/.test(b));
  const near = (i, reach) => blocks.slice(Math.max(0, i - reach), i + reach + 1).join('\n\n');
  for (const [i, block] of blocks.entries()) {
    // A pick in a table cell already sits in its comparison.
    const outsideTables = block.split('\n').filter(l => !l.trimStart().startsWith('|'));
    const isPick = s =>
      !s.endsWith('?') &&
      anyMatch(P.recommendation_markers, s) &&
      !anyMatch(P.plan_markers, s) &&
      choosesAmongOptions(s, near(i, 2));
    // Each list item apart, or the next item reads as the reason for this one.
    const item = outsideTables
      .join('\n')
      .split(/\n(?=\s*(?:[-*+]|\d+[.)])\s)/)
      .map(sentences)
      .find(part => part.some(isPick));
    if (!item) continue;
    const at = item.findIndex(isPick);
    const pick = item[at];
    const hasReason =
      anyMatch(P.reason_markers, near(i, 1)) ||
      statesReason(pick, item.slice(at + 1), blocks.slice(i + 1));
    const missing = [
      !hasReason && 'no reason',
      !TABLE_ROW.test(near(i, 2)) && 'no comparison table',
    ].filter(Boolean);
    if (missing.length) return { sentence: pick, missing: missing.join(' and ') };
  }
  return null;
}

// Paragraph, sentence and block length. `closing` is the turn's last message: a
// progress line before a tool call may open with what it is about to do.
function shape(prose, closing, closingRaw) {
  const limits = P.shape_limits;
  const found = new Map();
  const add = (rule, detail, text) => {
    const sentence = clip(text);
    found.set(`${rule}:${sentence}`, { kind: 'shape', soft: true, match: `${rule}: ${detail}`, sentence });
  };
  const longSentences = text => {
    for (const sentence of text.split(SENTENCE_BREAK)) {
      const count = wordCount(sentence);
      if (count > limits.sentenceWords) {
        add('long sentence', `${count} words (over ${limits.sentenceWords})`, sentence.trim());
      }
    }
  };

  const opening = paragraphs(closing)[0]?.split(SENTENCE_BREAK)[0];
  if (opening && opensInProse(closingRaw) && PREAMBLE.test(opening)) {
    add('buried lead', 'opens with an intent or setup phrase', opening);
  }

  // Ahead of the layout findings, so maxReported never drops it. Only the closing
  // message: "I'd start with the config" before a tool call is a plan.
  const pick = unsupportedPick(closing);
  if (pick) add('bare recommendation', `pick with ${pick.missing}`, pick.sentence);

  const lines = prose.split('\n');
  for (const line of lines) {
    const item = line.match(LIST_ITEM)?.[1].replace(/\s+/g, ' ').trim();
    if (!item) continue;
    const count = wordCount(item);
    if (count > limits.paragraphWords) {
      add('long list item', `${count} words in one list item (over ${limits.paragraphWords})`, item);
    }
    longSentences(item);
  }

  const isLabelled = line => !isStructural(line) && LABELLED.test(line.trim());
  for (const run of lineRuns(lines, isLabelled)) {
    if (run.length >= 3) {
      add('prose table', `${run.length} labelled lines in a row (a table may read better)`, run[0]);
    }
  }

  for (const paragraph of paragraphs(prose)) {
    const count = wordCount(paragraph);
    if (count > limits.paragraphWords) {
      add('wall of text', `${count} words in one paragraph (over ${limits.paragraphWords})`, paragraph);
    }
    longSentences(paragraph);
  }

  for (const run of lineRuns(lines, line => line.trim() && !isStructural(line))) {
    if (run.length > limits.blockLines) {
      add('unbroken block', `${run.length} prose lines with no break (over ${limits.blockLines})`, run[0]);
    }
  }

  return [...found.values()].slice(0, limits.maxReported);
}

function check(assistantText, userText, finalText) {
  const prose = prosify(assistantText);
  // A word the user just used is theirs. Echoing it back is not slop.
  const userProse = normalize(userText || '').toLowerCase();
  const violations = [];
  const seen = new Set();

  const add = (kind, match, sentence, soft) => {
    const key = `${kind}:${match}:${sentence}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ kind, match, sentence: clip(sentence), ...(soft && { soft }) });
  };

  const sets = P.hook_confidence || ['banned_words', 'banned_phrases'];

  for (const sentence of sentences(prose)) {
    if (sets.includes('banned_words')) {
      for (const word of P.banned_words) {
        const stem = new RegExp(`\\b${inflect(word)}\\b`, 'i');
        // The user's own vocabulary counts in any form they wrote it.
        if (stem.test(userProse)) continue;
        if (stem.test(sentence)) add('word', word, sentence);
      }
    }
    const isTriad =
      sets.includes('ambiguous_phrases') && TRIADS.some(t => t.test(sentence));
    for (const [set, spec] of Object.entries(P._phrase_sets || {})) {
      if (!sets.includes(set) || !spec.tools.includes('hook')) continue;
      for (const entry of P[set] || []) {
        const [pattern, desc] = Array.isArray(entry) ? entry : [entry, null];
        // Three stacked adjectives are one finding, reported as the triad.
        if (isTriad && desc?.startsWith('stacked adjectives')) continue;
        const m = sentence.match(new RegExp(pattern, 'i'));
        if (m) add(spec.kind, desc || m[0].trim(), sentence, spec.soft);
      }
    }
    if (isTriad) {
      add('ambiguous', 'group of three; keep it only if exactly three things exist', sentence, true);
    }
    if (sets.includes('structural')) {
      for (const [pattern, desc] of P.structural || []) {
        if (new RegExp(pattern, 'iu').test(sentence)) add('structure', desc, sentence);
      }
    }
  }

  violations.push(...bulletBolding(prose));
  violations.push(...tooLong(prose));
  violations.push(...capitulation(prose, assistantText, userText));
  if (sets.includes('shape')) {
    // Each code span counts as one word here. The word checks delete them, which
    // would empty a list item that is only a path and join the sentences around one.
    const readable = text => prosify(text, '`…`');
    const closing = finalText || assistantText;
    violations.push(...shape(readable(assistantText), readable(closing), closing));
  }
  return violations;
}

const anyMatch = (patterns, text) =>
  (patterns || []).some(p => new RegExp(p, 'i').test(text));

// Reflexive agreement: the user pushed back, the reply opens by agreeing, and
// the reply cites nothing. A regex over one sentence cannot see this, because
// the same sentence is correct when the writer checked the claim first.
//
// The evidence scan runs over the raw text. prosify strips code spans and
// fences, which are most of what counts as evidence.
function capitulation(prose, raw, userText) {
  if (!userText) return [];
  if (!anyMatch(P.pushback_markers, normalize(userText))) return [];

  const opening = sentences(prose).slice(0, 2).join(' ');
  if (!opening) return [];
  const agreed = (P.agreement_markers || [])
    .map(p => opening.match(new RegExp(p, 'i')))
    .find(Boolean);
  if (!agreed) return [];
  if (anyMatch(P.evidence_markers, normalize(raw))) return [];

  return [
    {
      kind: 'sycophancy',
      match: `agreed with a correction and cited nothing (${agreed[0].trim()})`,
      sentence: clip(opening),
    },
  ];
}

// A long reply is sometimes the right reply, so this reports and never blocks.
// Code and quoted output are already stripped, so the count is prose only.
//
// A reply with a heading or a table is a report somebody asked for; the shape
// checks judge it. This reads the stripped text, so a `#` comment in a code
// fence does not pass as a heading.
function tooLong(prose) {
  const limit = P.length_warning_words || 400;
  const words = wordCount(prose);
  if (words <= limit || /^\s{0,3}#{1,6}\s|^\s*\|.*\|/m.test(prose)) return [];
  return [
    {
      kind: 'verbosity',
      soft: true,
      match: `${words} words of prose (over ${limit})`,
      sentence: 'Lead with the finding. Cut recap, narration and restatement.',
    },
  ];
}

// Three or more bullets that open with a bold phrase is the LinkedIn list. The
// threshold is a ratio, not all-or-nothing: one hand-edited plain bullet is how
// the pattern usually survives review.
function bulletBolding(prose) {
  const bullets = prose.split('\n').filter(l => /^\s*[-*]\s/.test(l));
  if (bullets.length < 3) return [];
  const bolded = bullets.filter(l => /^\s*[-*]\s+\*\*/.test(l));
  if (bolded.length < 3 || bolded.length / bullets.length < 0.8) return [];
  return [
    {
      kind: 'structure',
      match: 'bold phrase opening every bullet',
      sentence: clip(bullets[0]),
    },
  ];
}

function clip(s) {
  return s.length > 100 ? s.slice(0, 97) + '...' : s;
}

module.exports = { check, lastTurn, sentences, prosify };

// Hermes runs this file directly: {"assistant", "user"} on stdin, the check()
// result as one JSON line on stdout. Hermes hands over message text, not a
// transcript, so lastTurn does not apply.
if (require.main === module && process.argv.includes('--json')) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    input += chunk;
  });
  process.stdin.on('end', () => {
    let data;
    try {
      data = JSON.parse(input || '{}');
    } catch {
      process.exitCode = 2;
      return;
    }
    const assistant = String((data && data.assistant) || '');
    const user = String((data && data.user) || '');
    const final = String((data && data.final) || '');
    process.stdout.write(JSON.stringify(assistant.trim() ? check(assistant, user, final) : []) + '\n');
  });
}

