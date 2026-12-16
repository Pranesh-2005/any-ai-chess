// Engine analysis: evaluations, per-move accuracy and move quality. Shared by the browser and Node.
// Formulas follow Lichess (AccuracyPercent.scala, Advice.scala, WinPercent.scala).

import { Chess } from './vendor/chess.js';

const DEPTH = 14;
const MATE = 100_000; // evaluations are centipawns for White; mate in n is MATE - n

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** White's winning chances, 0 to 100. */
export const winPercent = (cp) => 100 / (1 + Math.exp(-0.00368208 * clamp(cp, -1000, 1000)));

export function formatEval(cp) {
  if (Math.abs(cp) === MATE) return '#';
  if (Math.abs(cp) > MATE / 2) return `${cp < 0 ? '-' : ''}M${MATE - Math.abs(cp)}`;
  return `${cp > 0 ? '+' : ''}${(cp / 100).toFixed(1)}`;
}

/**
 * Wraps a UCI engine. `send` takes a command, `listen` registers a line callback.
 * evaluate(moves) resolves to { cp, best } for the position after those moves.
 */
export function createAnalyst({ send, listen }) {
  let score = 0, finish = null, queue = Promise.resolve();
  listen((line) => {
    const s = /^info .*\bscore (cp|mate) (-?\d+)(?! (?:upper|lower)bound)/.exec(line);
    if (s) {
      const n = Number(s[2]);
      score = s[1] === 'cp' ? n : n > 0 ? MATE - n : -MATE - n;
    }
    const b = /^bestmove (\S+)/.exec(line);
    if (b) finish?.(b[1]);
  });
  send('uci');
  // The engine scores a repeated position as if play went on, so finished draws are settled here.
  const drawn = (moves) => {
    const chess = new Chess();
    for (const m of moves) chess.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
    return chess.isDraw();
  };
  const evaluate = (moves) => new Promise((resolve) => {
    if (drawn(moves)) return resolve({ cp: 0, best: null });
    score = 0;
    finish = (best) => resolve({ cp: (moves.length % 2 ? -score : score) || 0, best: best === '(none)' ? null : best });
    send(`position startpos${moves.length ? ` moves ${moves.join(' ')}` : ''}`);
    send(`go depth ${DEPTH}`);
  });
  return { evaluate: (moves) => (queue = queue.then(() => evaluate(moves))) };
}

/** Quality of each move: { accuracy, label, loss }. Only covers moves whose before and after are evaluated. */
export function judge({ moves, evals = [], best = [] }) {
  return moves.slice(0, Math.max(evals.length - 1, 0)).map((move, i) => {
    const sign = i % 2 ? -1 : 1;
    const before = winPercent(sign * evals[i]), after = winPercent(sign * evals[i + 1]);
    const drop = Math.max(before - after, 0);
    const accuracy = drop === 0 ? 100 : clamp(103.1668100711649 * Math.exp(-0.04354415386753951 * drop) - 3.166924740191411 + 1, 0, 100);
    const label = move === best[i] ? 'best' : drop >= 15 ? 'blunder' : drop >= 10 ? 'mistake' : drop >= 5 ? 'inaccuracy' : 'good';
    const loss = Math.max(sign * (clamp(evals[i], -1000, 1000) - clamp(evals[i + 1], -1000, 1000)), 0);
    return { accuracy: label === 'best' ? 100 : accuracy, label, loss };
  });
}

/** Whole-game summary per side, or null until every position is evaluated. Moves before `game.from` don't count. */
export function review(game) {
  const { moves, evals } = game;
  if (!moves.length || evals?.length !== moves.length + 1) return null;
  const judged = judge(game);
  const wins = evals.map(winPercent);
  // Moves in swingy parts of the game weigh more.
  const size = clamp(Math.floor(moves.length / 10), 2, 8);
  const weights = moves.map((_, i) => {
    const from = Math.max(i - (size - 2), 0);
    const part = wins.slice(from, from + size), m = mean(part);
    return clamp(Math.sqrt(mean(part.map((x) => (x - m) ** 2))), 0.5, 12);
  });
  const side = (odd) => {
    const mine = judged.map((j, i) => ({ ...j, weight: weights[i] })).filter((_, i) => i % 2 === odd && i >= (game.from ?? 0));
    if (!mine.length) return null;
    const weighted = mine.reduce((a, j) => a + j.accuracy * j.weight, 0) / mine.reduce((a, j) => a + j.weight, 0);
    const harmonic = mine.length / mine.reduce((a, j) => a + 1 / Math.max(j.accuracy, 1), 0);
    const count = (label) => mine.filter((j) => j.label === label).length;
    return {
      accuracy: (weighted + harmonic) / 2,
      loss: mean(mine.map((j) => j.loss)),
      best: count('best'), good: count('good'), inaccuracy: count('inaccuracy'), mistake: count('mistake'), blunder: count('blunder'),
    };
  };
  return { w: side(0), b: side(1) };
}

/** Evenly spread, still undecided positions from analysed games: the questions of a temperature test. */
export function quiz(games, count) {
  const all = games.flatMap(({ moves, evals = [], best = [] }) => moves.flatMap((_, i) =>
    (i >= 6 && Math.abs(evals[i]) < 300 ? [{ moves: moves.slice(0, i), evals: evals.slice(0, i + 1), best: best.slice(0, i + 1) }] : [])));
  return Array.from({ length: Math.min(count, all.length) }, (_, k) => all[Math.floor(((k + 0.5) * all.length) / Math.min(count, all.length))]);
}

/** Accuracy, 0 to 100, of answering a quiz position with `move`, given the evaluation after it. */
export const grade = (position, move, after) =>
  judge({ moves: [...position.moves, move], evals: [...position.evals, after], best: position.best }).at(-1).accuracy;
