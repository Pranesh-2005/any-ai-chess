import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Unavailable, buildPrompt, fromPgn, httpPlayer, newGame, outcome, parseMove, parseNote, randomPlayer, replay, standings, step, toPgn } from './site/core.js';
import { Chess } from './site/vendor/chess.js';
import { formatEval, grade, judge, quiz, review, winPercent } from './site/analysis.js';
import { describe, explain, sayMove, tellMoment, tellMove, tellWhy } from './site/words.js';
import { build, gamePage } from './build.js';
import { analyse, bridgeServer, commandPlayer, nextPairing, run, submission } from './cli.js';

const says = (...replies) => ({ ask: async () => { const r = replies.shift(); if (r instanceof Error) throw r; return r; } });
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}/v1`)));
async function finish(game, players) { while (!game.result) await step(game, players); return game; }
const MATE = ['f2f3', 'e7e5', 'g2g4', 'd8h4'];
const mate = () => finish(newGame('A', 'B'), { w: says('f2f3', 'g2g4'), b: says('e7e5', 'd8h4') });

test('parseMove reads common reply styles and rejects illegal moves', () => {
  const c = new Chess();
  for (const r of ['e2e4', 'MOVE: e2e4', '**Move:** `E2E4`', 'MOVE: e2e4 because it stops d7d5', '<think>d2d4</think>e2e4', 'e4', 'MOVE: e4'])
    assert.equal(parseMove(r, c), 'e2e4', r);
  for (const r of ['', null, 'e2e5', 'I resign', '<think>e2e4']) assert.equal(parseMove(r, c), null, String(r));
  const promo = new Chess('8/P6k/8/8/8/8/8/K7 w - - 0 1');
  assert.equal(parseMove('a7a8q', promo), 'a7a8q');
  assert.equal(parseMove('a7a8', promo), null);
});

test('checkmate, and prompt contents', async () => {
  const g = await mate();
  assert.deepEqual([g.result, g.reason, g.moves], ['0-1', 'checkmate', MATE]);
  assert.match(buildPrompt(new Chess(), 'e2e5'), /e2e4[\s\S]*not a legal move: "e2e5"/);
});

test('styles and remarks: kept apart from the move and from the other model', async () => {
  const c = new Chess();
  assert.doesNotMatch(buildPrompt(c, null), /SAY|attacker/);
  assert.match(buildPrompt(c, null, { style: 'attacker', talk: true }), /attacker[\s\S]*SAY: </);
  const reply = 'MOVE: e2e4\n**SAY:** "Your move d7d5 is doomed"';
  assert.equal(parseMove(reply, c), 'e2e4');
  assert.equal(parseNote(reply, 'say'), 'Your move d7d5 is doomed');
  assert.equal(parseNote('<think>SAY: secret</think>MOVE: e2e4', 'say'), null);
  const prompts = [], g = newGame('A', 'B');
  await step(g, { w: { talk: true, ask: async () => reply } });
  await step(g, { b: { ask: async (p) => { prompts.push(p); return 'MOVE: e7e5\nSAY: not asked'; } } });
  assert.deepEqual(g.talk, { 0: 'Your move d7d5 is doomed' });
  assert.doesNotMatch(prompts[0], /doomed/);
});

test('reasons: asked for only when wanted, kept apart from the move and from the other model', async () => {
  assert.doesNotMatch(buildPrompt(new Chess(), null), /WHY/);
  const g = newGame('A', 'B'), prompts = [];
  const why = (reply) => ({ why: true, ask: async (p) => { prompts.push(p); return reply; } });
  await step(g, { w: why('MOVE: e2e5\nWHY: It grabs space in the middle of the board for my other pieces to use later on') });
  assert.equal(g.lastBad, 'MOVE: e2e5'); // the reason must not push out the move
  await step(g, { w: why('MOVE: e2e4\n**Why:** It stops d7d5') });
  await step(g, { b: why('MOVE: e7e5') });
  assert.match(prompts[0], /WHY: </);
  assert.deepEqual([g.moves, g.why], [['e2e4', 'e7e5'], { 0: 'It stops d7d5' }]);
  assert.doesNotMatch(prompts[2], /It stops/);
});

test('temperature test: undecided positions, scored like game moves', () => {
  const examples = JSON.parse(readFileSync(new URL('site/data/examples.json', import.meta.url)));
  const positions = quiz(examples, 15);
  assert.equal(new Set(positions.map((p) => p.moves.join())).size, 15);
  for (const p of positions) {
    assert.ok(Math.abs(p.evals.at(-1)) < 300 && p.evals.length === p.moves.length + 1);
    assert.equal(grade(p, p.best.at(-1), p.evals.at(-1)), 100);
    const lost = p.moves.length % 2 ? 900 : -900;
    assert.ok(grade(p, 'a1a1', lost) < 50);
  }
  assert.deepEqual(quiz([], 5), []);
});

test('a taken-over game only counts moves made after it', () => {
  const g = { moves: ['a2a3', 'e7e5', 'b2b3'], evals: [0, -500, -500, -500], best: ['e2e4', 'e7e5', 'd2d4', null], from: 2 };
  assert.deepEqual([review(g).w.blunder, review(g).w.good, review(g).b], [0, 1, null]);
});

test('three illegal replies forfeit; a legal move clears strikes', async () => {
  const g = await finish(newGame('A', 'B'), { w: says('x', 'x', 'e2e4', 'x', 'x', 'x'), b: says('e7e5') });
  assert.deepEqual([g.result, g.reason, g.illegal.w, g.moves.length], ['0-1', 'forfeit: illegal moves', 5, 2]);
});

test('draws and the move limit', () => {
  const shuffle = ['g1f3', 'g8f6', 'f3g1', 'f6g8'];
  assert.equal(outcome(replay([...shuffle, ...shuffle]), 8).reason, 'threefold repetition');
  assert.equal(outcome(new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'), 9).reason, 'stalemate');
  const rook = new Chess('7k/8/8/8/8/8/8/K6R w - - 0 1');
  assert.equal(outcome(rook, 119), null);
  assert.equal(outcome(rook, 120).result, '1-0');
  assert.equal(outcome(new Chess('7k/p7/8/8/8/8/8/K7 w - - 0 1'), 120).result, '1/2-1/2');
});

test('outage pauses the game and a later run resumes it', async () => {
  const finished = [], active = [], log = () => {};
  const down = new Unavailable('HTTP 429', 9999);
  // Whoever is White plays f2f3; Black's f2f3 is one illegal reply, then Black's model goes down.
  const flaky = () => says('f2f3', down);
  await run({ minutes: 1, players: new Map([['A', flaky()], ['B', flaky()]]), finished, active, save() {}, log });
  assert.equal(finished.length, 0);
  assert.equal(active.length, 1);
  assert.deepEqual([active[0].moves, active[0].strikes, active[0].result], [['f2f3'], 1, null]);

  const paused = JSON.parse(JSON.stringify(active));
  let asked = 0;
  const random = { ask: async (p, ctx) => { if (finished.length) throw down; asked++; return randomPlayer().ask(p, ctx); } };
  await run({ minutes: 1, players: new Map([['A', random], ['B', random]]), finished, active: paused, save() {}, log });
  assert.equal(finished.length, 1);
  assert.equal(finished[0].moves.length, 1 + asked);
});

test('pairing prefers unplayed pairs, skips active ones and alternates colours', () => {
  const ab = { white: 'A', black: 'B' };
  assert.ok(nextPairing(['A', 'B', 'C'], [ab], []).includes('C'));
  assert.deepEqual(nextPairing(['A', 'B'], [ab], []), ['B', 'A']);
  assert.equal(nextPairing(['A', 'B'], [], [ab]), null);
});

test('accuracy: win chances, move labels and game summary', () => {
  assert.equal(winPercent(0), 50);
  assert.ok(Math.abs(winPercent(100) - 59.1) < 0.1);
  assert.deepEqual([120, -35, 99_997, -99_998, 0].map(formatEval), ['+1.2', '-0.3', 'M3', '-M2', '0.0']);
  // White blunders from equal to -5; Black then plays the engine move; White plays on without loss.
  const g = { moves: ['a2a3', 'e7e5', 'b2b3'], evals: [0, -500, -500, -500], best: ['e2e4', 'e7e5', 'd2d4', null] };
  const j = judge(g);
  assert.deepEqual(j.map((x) => x.label), ['blunder', 'best', 'good']);
  assert.ok(j[0].accuracy < 25 && j[1].accuracy === 100 && j[2].accuracy === 100);
  const r = review(g);
  assert.ok(r.w.accuracy > 20 && r.w.accuracy < 70 && r.b.accuracy === 100);
  assert.deepEqual([r.w.blunder, r.w.loss, r.b.best], [1, 250, 1]);
  assert.equal(review({ ...g, evals: [0, 1] }), null);
});

test('Stockfish finds the mate and blames the losing move', async () => {
  const { evals, best } = await analyse(MATE);
  assert.deepEqual([best[3], formatEval(evals[3]), formatEval(evals[4]), best[4]], ['d8h4', '-M1', '#', null]);
  assert.ok(evals[4] < 0);
  assert.deepEqual(judge({ moves: MATE, evals, best }).slice(2).map((x) => x.label), ['blunder', 'best']);
});

test('a draw by repetition is even, so the move that saves the game is not a blunder', async () => {
  // White has given up the queen, then both sides shuffle until the position has come up three times.
  const moves = ['e2e4', 'e7e5', 'd1h5', 'g8f6', 'h5f7', 'e8f7', ...Array(2).fill(['g1f3', 'b8c6', 'f3g1', 'c6b8']).flat()];
  assert.equal(outcome(replay(moves), moves.length).reason, 'threefold repetition');
  const { evals, best } = await analyse(moves);
  assert.deepEqual([evals.at(-1), best.at(-1)], [0, null]);
  assert.ok(evals[6] < -300);
});

test('moves and reasons in plain English', () => {
  const play = (fen, move) => new Chess(fen).move(move);
  const start = new Chess().fen();
  assert.equal(sayMove(play(start, 'Nf3')), 'Knight to f3');
  assert.equal(sayMove(play('4k3/8/8/8/8/8/8/4K2R w K - 0 1', 'O-O')), 'King castles behind the rook');
  assert.equal(sayMove(play('3r3k/4P3/8/8/8/8/8/K7 w - - 0 1', 'exd8=Q+')), 'Pawn takes rook on d8, becomes a queen, check');
  assert.equal(sayMove(replay(MATE).history({ verbose: true }).at(-1)), 'Queen to h4, checkmate');
  assert.deepEqual([0, 100, -300, 900, -99_998, -100_000].map(describe), ['About even', 'White slightly ahead', 'Black ahead', 'White winning', 'Black can force a win', 'Black won']);
  const better = play(start, 'e4');
  assert.equal(explain({ side: 'w', label: 'blunder', cp: -800, better, reply: { captured: 'q' } }), 'Black can now take the queen. Better was pawn to e4.');
  assert.equal(explain({ side: 'w', label: 'blunder', cp: -99_999, better, reply: {} }), 'Black can now force checkmate. Better was pawn to e4.');
});

test('the story view uses no chess terms', () => {
  const play = (fen, move) => new Chess(fen).move(move);
  const last = replay(MATE).history({ verbose: true }).at(-1);
  assert.equal(tellMove(play(new Chess().fen(), 'Nf3')), 'White moved a knight to f3');
  assert.equal(tellMove(play('4k3/8/8/8/8/8/8/4K2R w K - 0 1', 'O-O')), 'White moved the king to a safer place');
  const promotion = play('3r3k/4P3/8/8/8/8/8/K7 w - - 0 1', 'exd8=Q+');
  assert.equal(tellMove(promotion), "White's pawn captured Black's rook on d8 and became a queen, threatening the king");
  assert.equal(tellMove(last), 'Black moved the queen to h4, trapping the king');
  assert.equal(tellMove(play('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', 'exd6')), "White's pawn captured Black's pawn on d5");
  assert.equal(tellMoment(last), "Black trapped White's king and won");
  assert.equal(tellMoment(promotion), "White's pawn became a queen");
  assert.equal(tellMoment(play(new Chess().fen(), 'e4')), null);
  assert.equal(tellWhy({ side: 'b', label: 'blunder', cp: 300, reply: { captured: 'n' } }), "White can now capture Black's knight.");
  assert.equal(tellWhy({ side: 'b', label: 'blunder', cp: 99_998, reply: {} }), 'White can now trap the king and win.');
  assert.equal(tellWhy({ side: 'w', label: 'best', cp: 20 }), '');
});

test('build: readable game pages, with names from strangers escaped', () => {
  const out = mkdtempSync(join(tmpdir(), 'arena-'));
  const n = build({ site: 'https://example.com', repo: 'https://github.com/a/b', out });
  assert.ok(n >= 2);
  const page = readFileSync(join(out, 'game/example-1.html'), 'utf8');
  assert.match(page, /<link rel="canonical" href="https:\/\/example\.com\/game\/example-1">/);
  assert.match(page, /White moved a pawn to e4/);
  assert.match(readFileSync(join(out, 'sitemap.xml'), 'utf8'), /\/game\/example-1</);
  assert.doesNotMatch(readFileSync(join(out, 'index.html'), 'utf8') + readFileSync(join(out, 'about.html'), 'utf8'), /__SITE__|__REPO__/);
  assert.throws(() => build({ site: '', out }), /SITE_URL/);
  rmSync(out, { recursive: true });
  const game = { ...JSON.parse(readFileSync(new URL('site/data/examples.json', import.meta.url)))[0], white: '<script>x</script>' };
  assert.doesNotMatch(gamePage(game, 'Community', 'https://example.com'), /<script>x/);
});

test('standings: points, Elo and head-to-head', async () => {
  const [b, a] = standings([await mate()]);
  assert.deepEqual([b.name, b.points, b.elo, b.w, a.elo, a.l], ['B', 1, 1016, 1, 984, 1]);
  assert.deepEqual(b.versus.get('A'), { points: 1, games: 1 });
});

test('PGN round trip, and forged PGN is rejected', async () => {
  for (const g of [await mate(), await finish(newGame('A "x"', 'B'), { w: says('e2e4', '', '', ''), b: says('e7e5') })]) {
    const back = fromPgn(toPgn(g));
    for (const k of ['white', 'black', 'moves', 'result', 'reason', 'illegal']) assert.deepEqual(back[k], g[k], k);
  }
  const pgn = toPgn(await mate());
  assert.throws(() => fromPgn(pgn.replaceAll('0-1', '1-0')), /Result should be/);
  assert.throws(() => fromPgn(pgn.replace('g4', 'g5')), /rejected/);
  assert.throws(() => fromPgn('[White "A"]\n[Black "B"]\n[Result "1-0"]\n\n1. e4 1-0'), /not finished/);
});

test('issue submission: accepted once, duplicates refused', async () => {
  const body = `### PGN\r\n\r\n\`\`\`text\r\n${toPgn(await mate()).replace(/\n/g, '\r\n')}\r\n\`\`\``;
  const list = submission({ number: 7, body }, []);
  assert.equal(list[0].id, 'issue-7');
  assert.equal(submission({ number: 7, body }, list).length, 1);
  assert.throws(() => submission({ number: 8, body }, list), /already/);
});

test('HTTP errors become Unavailable with retry-after', async (t) => {
  const server = createServer((_q, res) => res.writeHead(429, { 'retry-after': '7' }).end('slow down'));
  t.after(() => server.close());
  await assert.rejects(httpPlayer({ baseUrl: await listen(server), model: 'm' }).ask('hi'), (e) => e instanceof Unavailable && e.retryAfter === 7);
});

test('a reply cut off by a token limit is Unavailable, not an illegal move', async (t) => {
  const server = createServer((_q, res) => res.end(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '' } }] })));
  t.after(() => server.close());
  await assert.rejects(httpPlayer({ baseUrl: await listen(server), model: 'm' }).ask('hi'), Unavailable);
});

test('httpPlayer adds up token use, and the cost when the provider reports it', async (t) => {
  const reply = { choices: [{ message: { content: 'MOVE: e2e4' } }], usage: { prompt_tokens: 400, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 20 }, cost: 0.001 } };
  const server = createServer((_q, res) => res.end(JSON.stringify(reply)));
  t.after(() => server.close());
  const p = httpPlayer({ baseUrl: await listen(server), model: 'm' });
  await p.ask('a'); await p.ask('b');
  assert.deepEqual(p.used, { calls: 2, input: 800, output: 60, thinking: 40, cost: 0.002 });
});

test('bridge runs the agent, and refuses a bad token or origin', async (t) => {
  const agent = commandPlayer(`node -e "process.stdin.on('data',d=>console.log('MOVE: '+(/e2e4/.test(d)?'e2e4':'none')))"`);
  const server = bridgeServer({ player: agent, token: 'good', origin: 'https://arena.test' });
  t.after(() => server.close());
  const baseUrl = await listen(server);
  const g = await step(newGame('A', 'B'), { w: httpPlayer({ baseUrl, model: 'agent', key: 'good' }) });
  assert.deepEqual(g.moves, ['e2e4']);
  const status = async (headers) => (await fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: '{}' })).status;
  assert.equal(await status({ authorization: 'Bearer nope' }), 401);
  assert.equal(await status({ authorization: 'Bearer good', origin: 'https://evil.test' }), 403);
});

test('a failing or hanging agent is Unavailable, not a loss', async () => {
  await assert.rejects(commandPlayer('node -e "process.exit(3)"').ask('x'), Unavailable);
  await assert.rejects(commandPlayer('node -e "setInterval(()=>{},1000)"', 500).ask('x'), /timed out/);
});
