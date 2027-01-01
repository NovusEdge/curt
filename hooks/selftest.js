#!/usr/bin/env node
// node hooks/selftest.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { check, lastTurn } = require('./check.js');
const { ruleTargetFor, fileOpReason } = require('./inject.js');

const hit = (text, user) => check(text, user).length > 0;

// The shared corpus. tools/lint.py runs the same rows, so a divergence between
// the two implementations fails here instead of rotting silently.
{
  const corpus = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'tests', 'corpus.json'), 'utf8')
  );
  let ran = 0;
  for (const c of corpus.cases) {
    if (!c.tools.includes('hook')) continue;
    ran++;
    assert.strictEqual(
      hit(c.text),
      c.hit,
      `corpus: expected hit=${c.hit} (${c.why}) for ${JSON.stringify(c.text)}`
    );
  }
  console.log(`corpus ok (${ran} cases)`);
}

// The blocking sets fire.
assert.ok(hit('We leverage the cache.'), 'banned word missed');
assert.ok(hit("It's not a cache, it's a buffer."), 'contrast construction missed');
assert.ok(hit('This is load-bearing for the retry path.'), 'phrase missed');
assert.ok(hit('Three things matter here.'), 'counting missed');
assert.ok(hit('To be clear, the lock is held.'), 'meta-commentary missed');
assert.ok(
  hit('- **One** a\n- **Two** b\n- **Three** c'),
  'bold-every-bullet missed'
);
// One hand-edited plain bullet does not rescue the list.
assert.ok(
  hit('- **One** a\n- **Two** b\n- **Three** c\n- **Four** d\n- five e'),
  'bold-bullet ratio missed'
);
assert.ok(!hit('- one a\n- **Two** b\n- three c'), 'bold-bullet false positive');

assert.ok(hit("Say the word and I'll add the counter."), 'servile closer missed');
assert.ok(hit('Just let me know.'), 'servile closer missed');
assert.ok(hit('Happy to walk through the retry path.'), 'servile closer missed');
assert.ok(hit('Hope this helps.'), 'servile closer missed');
// A plain question is allowed.
assert.ok(!hit('Postgres or SQLite?'), 'plain question blocked');

assert.ok(hit("Point me at the failing case and I'll fix it."), 'staged trigger missed');
assert.ok(hit("Once you confirm the scope, I'll rewrite status.md."), 'staged trigger missed');
assert.ok(hit("Give me the go-ahead and the migration runs tonight."), 'staged trigger missed');
// The offer forms the trigger rule points at.
assert.ok(!hit('Would you like me to add metrics?'), 'offer as a question blocked');
assert.ok(!hit('I can add metrics if you want.'), 'offer as a capability blocked');

// The stacked-adjectives note and the triad note share these words.
assert.strictEqual(
  check('The summary is clear, concise, and compelling.').length,
  1,
  'one triad reported twice'
);

// Reflexive agreement. Needs both sides of the turn, so the hook alone runs it.
{
  const cap = (a, u) => check(a, u).some(v => /cited nothing/.test(v.match));
  const pushback = 'no, thats wrong, the mutex is needed';
  assert.ok(cap('You are right. I will fix it.', pushback), 'capitulation missed');
  assert.ok(cap('Yes. Done.', 'actually the timeout is 30s not 10s'), 'capitulation missed');
  // Evidence rescues the agreement. Checking the claim is the whole point.
  assert.ok(
    !cap('You are right. The write happens at `worker.go:88`.', pushback),
    'agreement with evidence blocked'
  );
  // A disagreement is what the rule wants to see.
  assert.ok(
    !cap('The mutex adds nothing. Only the reader thread touches it.', pushback),
    'disagreement blocked'
  );
  // No pushback means no capitulation, whatever the reply says.
  assert.ok(
    !cap('You are right. I will fix it.', 'can you add a retry to the fetch'),
    'fired without a pushback'
  );
}

// A soft finding reports and never blocks, so a corrective list survives.
{
  const soft = check('Use tabs, not spaces, in this file.');
  assert.ok(soft.length, 'corrective list not noted');
  assert.ok(soft.every(v => v.soft), 'corrective list must stay soft');
  const hard = check('Settings are enforced, not a suggestion.');
  assert.ok(hard.some(v => !v.soft), 'appositive contrast must block');
}

assert.ok(hit('Yes, I read it. The lock is held.'), 'narration missed');
assert.ok(hit("Here's the actual shape of the deploy."), 'preamble missed');
assert.ok(hit('One thing I found while reading matters more.'), 'buried finding missed');
assert.ok(!hit('The runner polls /health until the version matches.'), 'plain report blocked');

// The length finding is soft: it reports and never blocks.
{
  const long = check('word '.repeat(500));
  const lengthFinding = long.find(v => /words of prose/.test(v.match));
  assert.ok(lengthFinding, 'length finding missed');
  assert.strictEqual(lengthFinding.soft, true, 'length finding must be soft');
  assert.ok(!check('The registry holds one lock.').some(v => v.soft), 'short reply flagged');
  // A `#` comment in a fence is not a heading, so the reply stays unstructured.
  const fenced = `${'The queue drains. '.repeat(90)}\n\n\`\`\`sh\n# restart\nmake up\n\`\`\``;
  assert.ok(check(fenced).some(v => /words of prose/.test(v.match)), 'fence comment counted as a heading');
  const tabled = `${'The queue drains. '.repeat(90)}\n\n| job | state |\n|---|---|\n| sync | done |`;
  assert.ok(!check(tabled).some(v => /words of prose/.test(v.match)), 'a table did not count as structure');
}

// Shape checks. Each limit is pinned on both sides against the text it counts.
{
  const rules = (text, final) =>
    check(text, '', final).filter(v => v.kind === 'shape').map(v => v.match.split(':')[0]);
  // n words as one sentence.
  const sentence = n => `The ${'retry '.repeat(n - 2)}path.`;

  assert.deepStrictEqual(rules(sentence(35)), []);
  assert.deepStrictEqual(rules(sentence(36)), ['long sentence']);
  const seventy = `${sentence(35)} ${sentence(35)}`;
  assert.deepStrictEqual(rules(seventy), []);
  assert.deepStrictEqual(rules(`${seventy} Done.`), ['wall of text']);
  const lines = n => Array.from({ length: n }, (_, i) => `The worker ${i} holds one lock.`).join('\n');
  assert.deepStrictEqual(rules(lines(6)), []);
  assert.deepStrictEqual(rules(lines(7)), ['unbroken block']);

  // Headings, list items, table rows and fences break a block and stay out of
  // the paragraph count.
  const report = [
    '## Retry path', lines(6), '- one item', lines(6), '| job | state |', lines(6),
    '```', lines(20), '```', lines(6),
  ].join('\n');
  assert.ok(!rules(report).includes('unbroken block'), 'structure did not break the block');

  const item = `- ${sentence(30)} ${sentence(30)} ${sentence(11)}`;
  assert.deepStrictEqual(rules(item), ['long list item']);
  assert.deepStrictEqual(rules('Cause: a stale lock\nFix: release it\nRisk: none'), ['prose table']);
  assert.deepStrictEqual(rules('- Cause: a stale lock\n- Fix: release it\n- Risk: none'), []);

  const forty = `${sentence(20)} ${sentence(20)}`;
  for (const between of ['- one item', '## Next', '| job | state |']) {
    assert.deepStrictEqual(rules(`${forty}\n${between}\n${forty}`), [], `paragraph ran past ${between}`);
  }
  // Three 20-word Finnish sentences, then three that open with a digit.
  const finnish = `Ääni ${'sana '.repeat(18)}loppuu.`;
  const digit = `3 ${'retries '.repeat(18)}ran.`;
  for (const s of [finnish, digit]) {
    assert.deepStrictEqual(rules(`${s} ${s} ${s}`), [], `sentences merged before ${s[0]}`);
  }

  const twenty = 'the worker waits on the queue until the lease expires and then it takes the next job from the list';
  assert.deepStrictEqual(rules(`It covers slow paths, e.g. The case where ${twenty} while ${twenty}.`), ['long sentence']);
  for (const next of ['**The page** is', '`drain()` is', '(The page) is']) {
    const text = `**Start with ${twenty}.** ${next} where ${twenty}.`;
    assert.deepStrictEqual(rules(text), [], `sentences merged before ${next}`);
  }

  assert.deepStrictEqual(rules('Let me explain the retry path.'), ['buried lead']);
  // A progress line before a tool call is not how the reply opens.
  assert.deepStrictEqual(rules("I'll read the config.\n\nThe port is 8080.", 'The port is 8080.'), []);

  // The lead is whatever the reply opens with, prose or not.
  for (const opener of ['- The timeout is 30 s.', '| timeout | 30 s |', '```sh\nmake up\n```', '> timeout: 30 s']) {
    assert.deepStrictEqual(rules(`${opener}\n\nLet me explain the retry path.`), [], `later paragraph read as the lead after ${opener}`);
  }
  assert.deepStrictEqual(rules('## Retry\n\nLet me explain the retry path.'), ['buried lead']);

  const many = Array.from({ length: 6 }, (_, i) => `Case ${i} ${sentence(36)}`).join('\n\n');
  assert.strictEqual(rules(many).length, 4, 'per-reply cap ignored');
  assert.strictEqual(rules(`${many}\n\nI'd use SQLite over Redis.`)[0], 'bare recommendation', 'cap dropped the pick');

  const notes = text =>
    check(text).filter(v => v.match.startsWith('bare recommendation')).map(v => v.match.split(': ')[1]);
  const noReason = ['pick with no reason'];
  const noTable = ['pick with no comparison table'];
  const neither = ['pick with no reason and no comparison table'];
  const table = '| store | setup |\n|---|---|\n| SQLite | none |';
  const filler = 'The queue drains.';
  const pick = "I'd use SQLite over Postgres, because one process writes.";
  const short = "I'd use SQLite over Postgres.";
  assert.deepStrictEqual(notes(short), neither);
  assert.deepStrictEqual(notes(pick), noTable);
  assert.deepStrictEqual(notes(`${short}\n\n${table}`), noReason);
  assert.deepStrictEqual(notes(`${pick}\n\n${table}`), []);
  // A single next step has nothing to compare.
  for (const step of [
    "I'd do the handoff anyway.",
    "Yes, I'd merge it.",
    'Opus recommends SQLite.',
    "I'd leave it over the weekend.",
    "I'd cut it over the next release.",
    "Changed:\n\n- the lock\n- the retry\n\nI'd merge it.",
    "- The lock is fixed.\n- I'd add a test for the retry.",
    "I'd run it over SSH.",
    "I'd do a pass over the whole file.",
    'The CLI takes three options.\n\nI\'d add a test for the retry.',
    "Set `FOO` or `BAR` in the env.\n\nI'd merge it.",
    `${table}\n\nI'd merge it.`,
    '| store | note |\n|---|---|\n| SQLite | My pick over Postgres |',
    'I recommend holding the merge until CI passes rather than now.',
    "~~~\nI recommend SQLite over Postgres.\n~~~",
  ]) {
    assert.deepStrictEqual(notes(step), [], `a next step read as a choice: ${step}`);
  }
  // Each way a reply names what it chose from.
  for (const choice of [
    "I'd use SQLite rather than Postgres.",
    "I'd use SQLite instead.",
    'Opus recommends SQLite vs Postgres.',
    "I'd pick the second.",
    "I'd go with option B.",
    'There are two options here. I recommend SQLite.',
    "Either SQLite or Postgres works. I'd use SQLite.",
    "(a) keeps history, (d) drops it.\n\nI'd do D.",
    "- SQLite\n- Postgres\n\nI'd pick SQLite.",
    '1. **Swap at save points** (my recommendation).\n2. Swap anywhere.',
  ]) {
    assert.deepStrictEqual(notes(choice), neither, `a choice missed: ${choice}`);
  }
  assert.deepStrictEqual(notes('Do you want me to recommend one option?'), [], 'an offer flagged');
  assert.deepStrictEqual(notes("I'd merge it once CI passes rather than now."), [], 'a conditional plan read as a pick');
  // A table counts two blocks away on either side, and no further.
  assert.deepStrictEqual(notes(`${table}\n\n## Pick\n\n${filler}\n\n${pick}`), []);
  assert.deepStrictEqual(notes(`${table}\n\n${filler}\n\n${filler}\n\n${pick}`), noTable);
  // A reason can be unmarked: a clause of the pick, or what follows it.
  for (const reasoned of [
    "I'd use SQLite over Postgres: one process writes.",
    "I'd use SQLite over Postgres (one writer).",
    "I'd use SQLite over Postgres, which needs no server.",
    "I'd use SQLite over Postgres, as only one process writes.",
    `${short} Only one process writes.`,
    `${short}\n\nSQLite needs no server.`,
  ]) {
    assert.deepStrictEqual(notes(reasoned), noTable, `reason missed: ${reasoned}`);
  }
  assert.deepStrictEqual(notes(`${table}\n\n${short}\n\nWant that?`), noReason, 'a question read as a reason');
  assert.deepStrictEqual(notes(`${table}\n\nMy pick over Postgres so far.`), noReason, '"so far" read as a reason');
  // A plan stated before a tool call is not the reply's recommendation.
  assert.deepStrictEqual(rules("I'd start with the config.\n\nThe port is 8080.", 'The port is 8080.'), []);
}

// The closing message reaches the buried-lead check through the hook, and shape
// findings wait for the end of the turn.
{
  const { execFileSync } = require('child_process');
  const file = path.join(os.tmpdir(), 'anti-slop-selftest-shape.jsonl');
  const session = 'selftest-shape';
  const state = path.join(os.tmpdir(), `anti-slop-${session}.json`);
  const line = (type, text) =>
    JSON.stringify({ type, uuid: `u-${text}`, message: { content: [{ type: 'text', text }] } });
  const run = (event, ...lines) => {
    fs.writeFileSync(file, lines.join('\n'));
    return execFileSync(process.execPath, [path.join(__dirname, 'inject.js')], {
      input: JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: file, tool_name: 'Write' }),
      encoding: 'utf8',
    });
  };
  const prompt = line('user', 'which port');
  const long = `The ${'retry '.repeat(40)}path.`;

  try {
    try { fs.unlinkSync(state); } catch { /* never written */ }
    assert.strictEqual(run('PostToolUse', prompt, line('assistant', long)), '', 'shape finding reported mid-turn');
    assert.match(run('UserPromptSubmit', prompt, line('assistant', long)), /^Readability: [\s\S]*long sentence: 42 words/);
    const progress = [prompt, line('assistant', "I'll read the config."), line('assistant', 'The port is 8080.')];
    assert.ok(!/buried lead/.test(run('UserPromptSubmit', ...progress)), 'progress line read as the lead');

    // A prompt queued mid-turn reports before the turn has a final reply.
    const reply = (text, stop_reason) =>
      JSON.stringify({ type: 'assistant', uuid: `u-${text}`, message: { content: [{ type: 'text', text }], stop_reason } });
    const call = JSON.stringify({ type: 'assistant', uuid: 'u-call', message: { content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] } });
    const result = JSON.stringify({ type: 'user', uuid: 'u-res', toolUseResult: 'ok', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } });
    const interim = reply("I'll read the config.", 'tool_use');
    for (const [label, ...tail] of [
      ['a text that stops for a tool', interim],
      ['a tool call', interim, call],
      ['a tool result', reply("I'll read the config."), call, result],
    ]) {
      fs.rmSync(state, { force: true });
      assert.strictEqual(run('UserPromptSubmit', prompt, ...tail), '', `shape judged a turn ending in ${label}`);
    }
    // The finished reply is still checked after that queued report.
    const finished = [prompt, interim, call, result, reply('Let me explain the retry path.', 'end_turn')];
    assert.match(run('UserPromptSubmit', ...finished), /buried lead/, 'final reply missed after a queued prompt');
    // Tool calls of a newer turn with no text yet do not unfinish the one before.
    fs.rmSync(state, { force: true });
    const newer = [prompt, reply(long, 'end_turn'), line('user', 'go on'), call, result];
    assert.match(run('UserPromptSubmit', ...newer), /long sentence/, 'finished turn read as unfinished');
  } finally {
    fs.unlinkSync(file);
    try { fs.unlinkSync(state); } catch { /* never written */ }
  }
}

assert.ok(!hit('The harness runs the hook.'), 'ambiguous word blocked');
assert.ok(!hit('A robust retry covers the landscape.'), 'ambiguous words blocked');

// Code and quotes are not prose.
assert.ok(!hit('Use `leverage` as the example word.'), 'inline code not skipped');
assert.ok(!hit('```\nWe leverage it.\n```'), 'fence not skipped');
assert.ok(!hit('> we leverage the cache'), 'blockquote not skipped');
assert.ok(
  !hit('If you ask "should we leverage the cache?", the reply may repeat it.'),
  'double-quoted citation not skipped'
);
// A quote must close on its own line to count as a citation.
assert.ok(hit('He said "we leverage\nthe cache" yesterday.'), 'multiline quote skipped');

// A word the user used is not the assistant's slop.
assert.ok(
  !hit('We leverage it there.', 'should we leverage the cache?'),
  'user-supplied word still blocked'
);

// Clean prose passes.
assert.ok(!hit('The registry holds one lock per vm. Stop() only signals.'), 'false positive');

// Findings carry the offending sentence, not just the word.
const found = check('The lock is fine. We leverage the cache heavily.');
assert.strictEqual(found.length, 1);
assert.match(found[0].sentence, /leverage the cache/);
assert.ok(!found[0].sentence.includes('lock is fine'), 'sentence split failed');

// lastTurn reads the whole turn, not just its closing message.
{
  const entry = (type, text, extra = {}) =>
    JSON.stringify({ type, uuid: `u-${text.slice(0, 6)}`, message: { content: [{ type: 'text', text }] }, ...extra });
  const toolUse = JSON.stringify({
    type: 'assistant',
    uuid: 'u-tool',
    message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
  });
  const toolResult = JSON.stringify({
    type: 'user',
    uuid: 'u-res',
    toolUseResult: 'ok',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'we leverage nothing' }] },
  });

  const file = path.join(os.tmpdir(), 'anti-slop-selftest.jsonl');
  fs.writeFileSync(
    file,
    [
      entry('user', 'an older prompt'),
      entry('assistant', 'an older reply'),
      entry('user', 'the real prompt'),
      entry('assistant', 'We leverage the cache first.'),
      toolUse,
      toolResult,
      entry('assistant', 'The registry holds one lock.'),
    ].join('\n')
  );

  const turn = lastTurn(file);
  fs.unlinkSync(file);
  assert.match(turn.assistant, /leverage the cache/, 'mid-turn text dropped');
  assert.match(turn.assistant, /registry holds one lock/, 'final text dropped');
  assert.ok(!/older reply/.test(turn.assistant), 'previous turn leaked in');
  assert.strictEqual(turn.user, 'the real prompt');
  assert.strictEqual(turn.uuid, 'u-The re', 'uuid must be the final assistant message');
  assert.strictEqual(check(turn.assistant, turn.user).length, 1, 'mid-turn slop missed');
}

// The PostToolUse path speaks once per finding per turn. A repeat at every tool
// call is what makes an injected reminder get ignored.
{
  const { execFileSync } = require('child_process');
  const file = path.join(os.tmpdir(), 'anti-slop-selftest-mid.jsonl');
  const session = 'selftest-mid';
  const state = path.join(os.tmpdir(), `anti-slop-${session}.json`);
  const line = (type, text) =>
    JSON.stringify({ type, uuid: `u-${text.slice(0, 6)}`, message: { content: [{ type: 'text', text }] } });
  fs.writeFileSync(
    file,
    [line('user', 'fix the parser'), line('assistant', 'We leverage the cache first.')].join('\n')
  );
  const run = (event, tool = 'Write') =>
    execFileSync(process.execPath, [path.join(__dirname, 'inject.js')], {
      input: JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: file, tool_name: tool }),
      encoding: 'utf8',
    });

  try { fs.unlinkSync(state); } catch { /* never written */ }
  try {
    assert.strictEqual(run('PostToolUse', 'Read'), '', 'a read ran the prose lint');
    assert.strictEqual(run('PostToolUse', 'Bash'), '', 'a shell call ran the prose lint');
    const first = JSON.parse(run('PostToolUse'));
    assert.strictEqual(first.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.match(first.hookSpecificOutput.additionalContext, /leverage/, 'mid-turn finding missed');
    assert.match(first.hookSpecificOutput.additionalContext, /possible editorial issues/i, 'style matches must be advisory');
    assert.ok(!/breaks the rules|hard rules|VIOLATED/.test(first.hookSpecificOutput.additionalContext), 'style matches must not be presented as violations');
    assert.strictEqual(run('PostToolUse'), '', 'mid-turn finding repeated');
    // The same finding must not arrive twice through two different hooks.
    assert.ok(!/leverage/.test(run('UserPromptSubmit')), 'finding reported twice');
  } finally {
    fs.unlinkSync(file);
    try { fs.unlinkSync(state); } catch { /* never written */ }
  }
}

// Mid-turn lint over a turn boundary. Both cases shipped: the previous reply's
// finding came back after the next prompt, and came back again on each tool call
// once the transcript tail no longer reached the prompt that keyed it.
{
  const { execFileSync } = require('child_process');
  const file = path.join(os.tmpdir(), 'anti-slop-selftest-turn.jsonl');
  const session = 'selftest-turn';
  const state = path.join(os.tmpdir(), `anti-slop-${session}.json`);
  let entries = 0;
  const line = (type, content, extra = {}) =>
    JSON.stringify({ type, uuid: `u-${entries++}`, message: { content }, ...extra });
  const say = text => line('assistant', [{ type: 'text', text }]);
  const toolUse = line('assistant', [{ type: 'tool_use', id: 't1', name: 'Write', input: {} }]);
  const toolResult = size =>
    line('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(size) }], { toolUseResult: 'ok' });
  const run = (event, extra = {}) =>
    execFileSync(process.execPath, [path.join(__dirname, 'inject.js')], {
      input: JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: file, tool_name: 'Write', ...extra }),
      encoding: 'utf8',
    });
  const write = lines => fs.writeFileSync(file, lines.join('\n'));
  const reset = () => { try { fs.unlinkSync(state); } catch { /* never written */ } };

  try {
    const previous = [
      line('user', 'compare the two stores'),
      say('- **Speed** a\n- **Cost** b\n- **Risk** c'),
    ];
    reset();
    write(previous);
    assert.match(run('UserPromptSubmit'), /bold phrase/, 'previous reply not reported');
    write([...previous, line('user', 'go ahead'), toolUse, toolResult(2)]);
    assert.strictEqual(run('PostToolUse'), '', 'previous turn linted mid-turn');
    write([...previous, line('user', [{ type: 'image' }]), toolUse, toolResult(2)]);
    assert.strictEqual(run('PostToolUse'), '', 'an image-only prompt did not end the turn');

    // The opening prompt sits further back than the 256KB tail.
    reset();
    write([line('user', 'fix the parser'), toolResult(300 * 1024), say('We leverage the cache.'), toolUse, toolResult(2)]);
    assert.match(run('PostToolUse'), /leverage/, 'finding missed in a long turn');
    assert.strictEqual(run('PostToolUse'), '', 'finding repeated in a long turn');
    assert.ok(!/leverage/.test(run('UserPromptSubmit')), 'long-turn finding reported twice');

    // "Once per turn": the next turn may report the same words again.
    write([line('user', 'again'), say('We leverage the cache.'), toolUse, toolResult(2)]);
    assert.match(run('PostToolUse'), /leverage/, 'the next turn stayed muted');

    // Another session's message is a meta entry and still opens a turn. A skill
    // body is a meta entry that does not.
    const slop = [line('user', 'one'), say('We leverage the cache.')];
    const meta = extra => line('user', 'Another Claude session sent a message: go', { isMeta: true, ...extra });
    reset();
    write(slop);
    run('UserPromptSubmit');
    write([...slop, meta({ promptSource: 'system' }), toolUse, toolResult(2)]);
    assert.strictEqual(run('PostToolUse'), '', 'previous turn linted after a peer message');
    reset();
    write([...slop, meta({}), toolUse, toolResult(2)]);
    assert.match(run('PostToolUse'), /leverage/, 'a skill body ended the turn');

    // A prompt queued mid-turn fires UserPromptSubmit and leaves the turn open.
    const queued = JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command' } });
    const open = [...slop, toolUse, toolResult(2)];
    reset();
    write(open);
    assert.match(run('PostToolUse'), /leverage/);
    write([...open, queued]);
    run('UserPromptSubmit');
    write([...open, queued, toolUse, toolResult(2)]);
    assert.strictEqual(run('PostToolUse'), '', 'a queued prompt brought the finding back');
    reset();
    write([...slop, queued]);
    assert.match(run('UserPromptSubmit'), /leverage/);
    write([...slop, queued, toolUse, toolResult(2)]);
    assert.strictEqual(run('PostToolUse'), '', 'reported at the queued prompt, then mid-turn');
    write([...slop, queued, say('Done.')]);
    assert.ok(!/leverage/.test(run('UserPromptSubmit')), 'reported at the queued prompt, then at the next');

    // A subagent's payload carries the main session's transcript.
    reset();
    write(open);
    assert.strictEqual(run('PostToolUse', { agent_id: 'a1' }), '', 'a subagent got the main finding');
    assert.match(run('PostToolUse'), /leverage/, 'the subagent used up the main finding');

    reset();
    write(slop);
    run('UserPromptSubmit');
    write([...slop, line('user', [{ type: 'image' }]), say('Done.')]);
    assert.strictEqual(run('UserPromptSubmit'), '', 'turns joined across an image-only prompt');
  } finally {
    fs.unlinkSync(file);
    reset();
  }
}

// ruleTargetFor maps a tool call to one rule file. Unit-tested directly, so a
// new extension is one assertion away.
{
  const t = (tool, input) => ruleTargetFor({ tool_name: tool, tool_input: input });

  for (const f of ['a.py', 'b.js', 'c.ts', 'd.tsx', 'e.go', 'f.rs', 'g.rb', 'h.sh', 'i.sql', 'j.c', 'k.cpp', 'l.ipynb']) {
    const target = f.endsWith('.ipynb') ? t('NotebookEdit', { notebook_path: `/x/${f}` }) : t('Edit', { file_path: `/x/${f}` });
    assert.strictEqual(target, 'code', `${f} should route code`);
  }
  for (const f of ['R.md', 'n.mdx', 'd.rst', 'p.txt', 'a.adoc']) {
    assert.strictEqual(t('Write', { file_path: `/x/${f}` }), 'prose', `${f} should route prose`);
  }
  assert.strictEqual(t('MultiEdit', { file_path: '/x/m.go' }), 'code', 'MultiEdit on source routes code');

  for (const cmd of ['git commit -m "x"', 'cd repo && git commit --amend', 'git -c user.name=x commit -m y']) {
    assert.strictEqual(t('Bash', { command: cmd }), 'commit', `"${cmd}" should route commit`);
  }
  assert.strictEqual(t('Write', { file_path: '/r/.git/COMMIT_EDITMSG' }), 'commit', 'a commit message file routes commit');

  for (const [tool, input] of [
    ['Bash', { command: 'git status' }],
    ['Bash', { command: 'git log --oneline' }],
    ['Read', { file_path: '/x/a.py' }],
    ['Edit', { file_path: '/x/data.json' }],
    ['Edit', { file_path: '/x/config.yaml' }],
    ['Edit', { file_path: '/x/logo.png' }],
    ['Edit', { file_path: '/x/Makefile' }],
  ]) {
    assert.strictEqual(t(tool, input), null, `${tool} ${JSON.stringify(input)} should route nothing`);
  }
}

// The deterministic router injects one rule file per target, once per session.
{
  const { execFileSync } = require('child_process');
  const session = 'selftest-router';
  const state = path.join(os.tmpdir(), `anti-slop-${session}.json`);
  try { fs.unlinkSync(state); } catch { /* never written */ }
  const run = (tool, input) =>
    execFileSync(process.execPath, [path.join(__dirname, 'inject.js')], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: session,
        transcript_path: '/nonexistent',
        tool_name: tool,
        tool_input: input,
      }),
      encoding: 'utf8',
    });

  try {
    assert.match(run('Edit', { file_path: '/tmp/x.py' }), /ANTI-SLOP CODE DIRECTIVE/, 'code rules not routed for a .py edit');
    assert.strictEqual(run('Edit', { file_path: '/tmp/y.py' }), '', 'code rules routed twice in one session');
    assert.match(run('Write', { file_path: '/tmp/README.md' }), /ANTI-SLOP PROSE DIRECTIVE/, 'prose rules not routed for a .md edit');
    assert.match(run('Bash', { command: 'git commit -m "fix"' }), /ANTI-SLOP COMMIT DIRECTIVE/, 'commit rules not routed for git commit');
    assert.strictEqual(run('Read', { file_path: '/tmp/x.py' }), '', 'a read must route nothing');
    assert.strictEqual(run('Bash', { command: 'git status' }), '', 'a non-commit git call must route nothing');
  } finally {
    try { fs.unlinkSync(state); } catch { /* never written */ }
  }
}

// The Bash guard flags file ops that belong to Write/Edit/Read, and passes the rest.
{
  const r = fileOpReason;
  assert.ok(r('sed -i s/a/b/ notes.txt'), 'sed -i not flagged');
  assert.ok(r('perl -pi -e s/a/b/ app.py'), 'perl -i not flagged');
  assert.ok(r('echo "x" > config.py'), 'redirect to source not flagged');
  assert.ok(r('cat <<EOF > server.js\nx\nEOF'), 'heredoc redirect not flagged');
  assert.ok(r('printf "%s" done >> README.md'), 'append to docs not flagged');
  assert.ok(r('tee out.md'), 'tee to a file not flagged');
  assert.ok(r('cat README.md'), 'cat of a doc not flagged');
  assert.ok(r('head -n 5 main.go'), 'head of source not flagged');

  assert.strictEqual(r('npm test'), null, 'plain command flagged');
  assert.strictEqual(r('echo hi > /dev/null'), null, 'a no-extension redirect flagged');
  assert.strictEqual(r('cat foo.log'), null, 'a log read flagged');
  assert.strictEqual(r('grep foo bar.py'), null, 'grep flagged');
  assert.strictEqual(r('git commit -m "fix"'), null, 'commit flagged');
  assert.strictEqual(r('rm -rf build'), null, 'rm flagged');
}

// The guard posture comes from ANTI_SLOP_TOOL_GUARD: ask by default, deny, or off.
{
  const { execFileSync } = require('child_process');
  const run = (command, env) =>
    execFileSync(process.execPath, [path.join(__dirname, 'inject.js')], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });

  const ask = JSON.parse(run('echo x > app.py', { ANTI_SLOP_TOOL_GUARD: 'ask' }));
  assert.strictEqual(ask.hookSpecificOutput.permissionDecision, 'ask', 'default posture must ask');
  assert.match(ask.hookSpecificOutput.permissionDecisionReason, /Write or Edit/, 'reason must name the tool');

  const deny = JSON.parse(run('sed -i s/a/b/ app.py', { ANTI_SLOP_TOOL_GUARD: 'deny' }));
  assert.strictEqual(deny.hookSpecificOutput.permissionDecision, 'deny', 'deny posture must deny');

  assert.strictEqual(run('echo x > app.py', { ANTI_SLOP_TOOL_GUARD: 'off' }), '', 'off posture must stay silent');
  assert.strictEqual(run('npm test', { ANTI_SLOP_TOOL_GUARD: 'deny' }), '', 'a plain command must pass');
}

// The auto permission mode turns the guard off and drops the tool-choice rule.
{
  const { execFileSync } = require('child_process');
  const run = payload =>
    execFileSync(process.execPath, [path.join(__dirname, 'inject.js')], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
  const guard = mode =>
    run({ hook_event_name: 'PreToolUse', permission_mode: mode, tool_name: 'Bash', tool_input: { command: 'sed -i s/a/b/ app.py' } });

  assert.strictEqual(guard('auto'), '', 'the guard must stay silent in auto mode');
  assert.ok(guard('acceptEdits'), 'the guard must still fire in acceptEdits mode');
  assert.ok(guard(undefined), 'the guard must still fire when the mode is absent');

  const rules = mode => run({ hook_event_name: 'SessionStart', permission_mode: mode });
  assert.ok(!/Reach for the dedicated tool/.test(rules('auto')), 'auto mode must not carry the tool-choice rule');
  assert.match(rules('default'), /Reach for the dedicated tool/, 'every other mode keeps the tool-choice rule');
  assert.ok(!/not-in-auto/.test(rules('default')), 'the marker must not reach the model');
}

// Hermes runs check.js as a subprocess with --json. It must return exactly what
// the in-process check() returns, on every hook row of the corpus.
{
  const { execFileSync } = require('child_process');
  const corpus = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'tests', 'corpus.json'), 'utf8')
  );
  const cli = payload =>
    execFileSync('node', [path.join(__dirname, 'check.js'), '--json'], {
      input: payload,
      encoding: 'utf8',
    });
  let ran = 0;
  for (const c of corpus.cases) {
    if (!c.tools.includes('hook')) continue;
    ran++;
    assert.deepStrictEqual(
      JSON.parse(cli(JSON.stringify({ assistant: c.text, user: '' }))),
      check(c.text, ''),
      `--json diverged from check() for ${JSON.stringify(c.text)}`
    );
  }
  assert.deepStrictEqual(
    JSON.parse(cli(JSON.stringify({ assistant: 'We leverage the cache.', user: 'can we leverage the cache?' }))),
    [],
    '--json must pass the user text through for the vocabulary exemption'
  );
  assert.deepStrictEqual(JSON.parse(cli('')), [], '--json on empty stdin returns no findings');
  let status = 0;
  try {
    cli('not json {{{');
  } catch (error) {
    status = error.status;
  }
  assert.strictEqual(status, 2, '--json on malformed stdin must exit 2');
  console.log(`--json ok (${ran} cases)`);
}

// The Hermes plugin ports fileOpReason to Python. Both run this list.
{
  const KIND = {
    'use the Edit tool for an in-place change instead of sed -i.': 'in_place',
    'use the Write or Edit tool to change a file instead of a shell redirect.': 'redirect',
    'use the Write tool to create a file instead of tee.': 'tee',
    'use the Read tool to read a file instead of cat, head, or tail.': 'read',
  };
  const list = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'tests', 'fileops.json'), 'utf8')
  );
  for (const c of list.cases) {
    const reason = fileOpReason(c.command);
    assert.strictEqual(reason === null ? null : KIND[reason], c.kind, `fileops: ${c.command}`);
  }
  console.log(`fileops ok (${list.cases.length} cases)`);
}

console.log('selftest ok');
