// Chess in plain English, for people who don't read notation like "Nf4+".
import { winPercent } from './analysis.js';

const NAMES = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };
const MATE = 100_000; // see analysis.js
export const RATINGS = { best: 'Best move', good: 'Good move', inaccuracy: 'Slightly weak move', mistake: 'Weak move', blunder: 'Bad move' };
export const ENDINGS = {
  checkmate: 'Checkmate: the king was trapped', stalemate: 'Stalemate: no legal move left', 'insufficient material': 'Too few pieces left for anyone to win',
  'threefold repetition': 'Same position came up three times', 'fifty-move rule': '50 moves without progress', 'move limit': 'Neither side was clearly ahead at the 60-move limit',
  'material at move limit': 'Won with more pieces left at the 60-move limit', 'forfeit: illegal moves': 'Opponent tried 3 illegal moves in a row',
};
const capital = (s) => s[0].toUpperCase() + s.slice(1);

/** "Knight takes pawn on e5, check". Takes a verbose chess.js move. */
export function sayMove(m) {
  let text = `${capital(NAMES[m.piece])} to ${m.to}`;
  if (m.captured) text = `${capital(NAMES[m.piece])} takes ${NAMES[m.captured]} on ${m.to}`;
  if (m.flags.includes('e')) text = `Pawn takes pawn, landing on ${m.to}`;
  if (/[kq]/.test(m.flags)) text = 'King castles behind the rook';
  if (m.promotion) text += `, becomes a ${NAMES[m.promotion]}`;
  return text + (m.san.endsWith('#') ? ', checkmate' : m.san.endsWith('+') ? ', check' : '');
}

/** Who is winning, in words. */
export function describe(cp) {
  const side = cp > 0 ? 'White' : 'Black', edge = Math.abs(winPercent(cp) - 50);
  if (Math.abs(cp) === MATE) return `${side} won`;
  if (Math.abs(cp) > MATE / 2) return `${side} can force a win`;
  return edge < 5 ? 'About even' : `${side} ${edge < 15 ? 'slightly ahead' : edge < 30 ? 'ahead' : 'winning'}`;
}

/** Why a move was good or bad. `better` is the engine's move instead, `reply` the opponent's best answer. */
export function explain({ side, label, cp, better, reply }) {
  const foe = side === 'w' ? 'Black' : 'White';
  if (Math.abs(cp) === MATE) return `The ${foe.toLowerCase()} king is under attack and can't escape.`;
  if (label === 'best') return 'The computer would have played this too.';
  if (label === 'good') return 'A reasonable move.';
  const foeMates = Math.abs(cp) > MATE / 2 && cp > 0 === (foe === 'White');
  const why = foeMates ? `${foe} can now force checkmate. ` : reply?.captured ? `${foe} can now take the ${NAMES[reply.captured]}. ` : '';
  const alternative = sayMove(better);
  return `${why}Better was ${alternative[0].toLowerCase()}${alternative.slice(1)}.`;
}

/* ---------- The story view: for people who have never played. Square names, but no chess terms. ---------- */

const SIDES = { w: 'White', b: 'Black' };
const other = (c) => (c === 'w' ? 'b' : 'w');

/** "Black's queen captured White's knight on e5, threatening the king". */
export function tellMove(m) {
  const side = SIDES[m.color], piece = NAMES[m.piece];
  let text = `${side} moved ${/[kq]/.test(m.piece) ? 'the' : 'a'} ${piece} to ${m.to}`;
  if (/[kq]/.test(m.flags)) text = `${side} moved the king to a safer place`;
  if (m.captured) text = `${side}'s ${piece} captured ${SIDES[other(m.color)]}'s ${NAMES[m.captured]} on ${m.flags.includes('e') ? m.to[0] + m.from[1] : m.to}`;
  if (m.promotion) text += `${m.captured ? ' and' : ', which'} became a ${NAMES[m.promotion]}`;
  return text + (m.san.endsWith('#') ? ', trapping the king' : m.san.endsWith('+') ? ', threatening the king' : '');
}

/** What a weak move led to. Nothing to add for good moves. */
export function tellWhy({ side, label, cp, reply }) {
  const us = SIDES[side], foe = SIDES[other(side)];
  if (Math.abs(cp) === MATE) return `${us} wins the game.`;
  if (label === 'best' || label === 'good') return '';
  if (Math.abs(cp) > MATE / 2 && cp > 0 === (side === 'b')) return `${foe} can now trap the king and win.`;
  return reply?.captured ? `${foe} can now capture ${us}'s ${NAMES[reply.captured]}.` : `It helped ${foe}.`;
}

/** One line for the moves that matter, or null: valuable captures, new queens, the end. */
export function tellMoment(m) {
  const side = SIDES[m.color], foe = SIDES[other(m.color)];
  if (m.san.endsWith('#')) return `${side} trapped ${foe}'s king and won`;
  if (m.promotion) return `${side}'s pawn became a ${NAMES[m.promotion]}`;
  if (m.captured && m.captured !== 'p') return `${foe} lost a ${NAMES[m.captured]}`.replace('a queen', 'the queen, the strongest piece');
  return null;
}
