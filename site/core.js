// Referee, players and scoring. Shared by the browser (app.js) and Node (cli.js).
import { Chess } from './vendor/chess.js';
import { review } from './analysis.js';

export const MAX_PLIES = 120; // 60 full moves
export const MAX_STRIKES = 3;
const VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** The model could not be reached (quota, timeout, server error). Never counts as a loss. */
export class Unavailable extends Error {
  constructor(message, retryAfter = null) {
    super(message);
    this.retryAfter = retryAfter; // seconds, or null when unknown
  }
}

export const cleanName = (s) =>
  String(s ?? '').replace(/[\p{C}"\\[\]{}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);

export function newGame(white, black) {
  return {
    id: crypto.randomUUID(),
    date: new Date().toISOString(),
    white: cleanName(white),
    black: cleanName(black),
    moves: [],
    times: [], // milliseconds per move, retries included
    spent: 0,
    illegal: { w: 0, b: 0 },
    strikes: 0,
    lastBad: null,
    result: null,
    reason: null,
  };
}

export function replay(moves) {
  const chess = new Chess();
  for (const m of moves) chess.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
  return chess;
}

const legalMoves = (chess) => chess.moves({ verbose: true }).map((m) => m.lan);

/** Ways a model can be told to play. */
export const STYLES = {
  attacker: 'Play as a fearless attacker: go after the enemy king and accept risks.',
  defender: 'Play as a patient defender: keep your king safe, protect your pieces and avoid risks.',
  trickster: 'Play as a trickster: set traps and choose surprising moves that are hard to answer.',
};

export function buildPrompt(chess, lastBad, { style, why, talk } = {}) {
  const side = chess.turn() === 'w' ? 'White' : 'Black';
  const recent = chess.history({ verbose: true }).slice(-10).map((m) => m.lan).join(' ');
  return [
    `You are playing chess as ${side}. ${STYLES[style] ?? 'Choose the strongest move.'}`,
    `Position (FEN): ${chess.fen()}`,
    `Board:\n${chess.ascii()}`,
    `Recent moves: ${recent || 'none'}`,
    `Legal moves (UCI): ${legalMoves(chess).join(' ')}`,
    lastBad === null ? '' : `Your previous reply was not a legal move: ${JSON.stringify(lastBad)}`,
    'Do not use any tools. Reply with one move from the legal list, in exactly this form:\nMOVE: <uci>'
      + (why ? '\nThen add one more line: why you chose it, in plain words for someone who does not play chess, 20 words at most:\nWHY: <reason>' : '')
      + (talk ? '\nThen add one more line: a short, witty, friendly remark to your opponent, 15 words at most:\nSAY: <remark>' : ''),
  ].filter(Boolean).join('\n\n');
}

const withoutThinking = (reply) => String(reply ?? '').replace(/<think>[\s\S]*?(<\/think>|$)/gi, '');
const NOTES = /^[\s*_]*(say|why)[\s*_]*:(.*)$/gim;

/** The text after "SAY:" or "WHY:", or null. Shown to people, never to the other model. */
export const parseNote = (reply, tag) =>
  [...withoutThinking(reply).matchAll(NOTES)].filter((m) => m[1].toLowerCase() === tag).pop()?.[2].replace(/[\p{C}*_"“”<>]/gu, '').trim().slice(0, 200) || null;

/** Returns a legal UCI move, or null. */
export function parseMove(reply, chess) {
  const text = withoutThinking(reply).replace(NOTES, ''); // a note may name moves too
  const tagged = [...text.matchAll(/move\W{1,6}([a-h][1-8][a-h][1-8][qrbn]?)\b/gi)].pop()?.[1];
  const move = (tagged ?? text.match(/\b[a-h][1-8][a-h][1-8][qrbn]?\b/gi)?.pop())?.toLowerCase();
  if (move) return legalMoves(chess).includes(move) ? move : null;
  // Tolerate a bare SAN reply such as "Nf3" or "MOVE: Nf3".
  const san = text.replace(/^\s*move\s*:/i, '').trim();
  return chess.moves({ verbose: true }).find((m) => m.san === san)?.lan ?? null;
}

/** Returns { result, reason } when the position ends the game, otherwise null. */
export function outcome(chess, plies) {
  if (chess.isCheckmate()) return { result: chess.turn() === 'w' ? '0-1' : '1-0', reason: 'checkmate' };
  const draw = (reason) => ({ result: '1/2-1/2', reason });
  if (chess.isStalemate()) return draw('stalemate');
  if (chess.isInsufficientMaterial()) return draw('insufficient material');
  if (chess.isThreefoldRepetition()) return draw('threefold repetition');
  if (chess.isDrawByFiftyMoves()) return draw('fifty-move rule');
  if (plies < MAX_PLIES) return null;
  let lead = 0;
  for (const p of chess.board().flat()) if (p) lead += (p.color === 'w' ? 1 : -1) * VALUES[p.type];
  if (Math.abs(lead) < 3) return draw('move limit');
  return { result: lead > 0 ? '1-0' : '0-1', reason: 'material at move limit' };
}

/** Asks the side to move for one reply and applies it. Throws Unavailable without changing the game. */
export async function step(game, players, signal) {
  const chess = replay(game.moves);
  const side = chess.turn();
  const started = Date.now();
  const reply = await players[side].ask(buildPrompt(chess, game.lastBad, players[side]), { chess, signal });
  game.spent += Date.now() - started;
  const move = parseMove(reply, chess);
  if (!move) {
    game.illegal[side]++;
    game.strikes++;
    game.lastBad = String(reply ?? '').replace(NOTES, '').trim().slice(-80);
    if (game.strikes >= MAX_STRIKES) {
      Object.assign(game, { result: side === 'w' ? '0-1' : '1-0', reason: 'forfeit: illegal moves' });
    }
    return game;
  }
  chess.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion: move[4] });
  for (const [key, tag] of [['talk', 'say'], ['why', 'why']]) {
    const note = players[side][key] && parseNote(reply, tag);
    if (note) (game[key] ??= {})[game.moves.length] = note; // by index of the move
  }
  game.moves.push(move);
  game.times.push(game.spent);
  game.spent = 0;
  game.strikes = 0;
  game.lastBad = null;
  return Object.assign(game, outcome(chess, game.moves.length));
}

export const randomPlayer = () => ({
  ask: async (_prompt, { chess }) => {
    const moves = legalMoves(chess);
    return moves[Math.floor(Math.random() * moves.length)];
  },
});

/** Any OpenAI-compatible endpoint: Groq, OpenRouter, Ollama, LM Studio, vLLM, the local bridge... */
export const httpPlayer = ({ baseUrl, model, key, params = {}, timeout = 300_000 }) => ({
  /** Token use so far, from each reply's usage. `cost` only when the provider reports it, as OpenRouter does. */
  used: { calls: 0, input: 0, output: 0, thinking: 0, cost: 0 },
  async ask(prompt, { signal } = {}) {
    const signals = [AbortSignal.timeout(timeout), signal].filter(Boolean);
    let res, body;
    try {
      res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(key && { Authorization: `Bearer ${key}` }) },
        body: JSON.stringify({ ...params, model, messages: [{ role: 'user', content: prompt }] }),
        signal: AbortSignal.any(signals),
      });
      body = await res.text();
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new Unavailable(e.name === 'TimeoutError' ? 'Timed out waiting for a reply' : `Could not reach ${baseUrl} (${e.message})`);
    }
    if (!res.ok) {
      const wait = parseFloat(res.headers.get('retry-after'));
      throw new Unavailable(`HTTP ${res.status}: ${body.slice(0, 300)}`, Number.isFinite(wait) ? wait : null);
    }
    let choice, usage;
    try { ({ choices: [choice] = [], usage } = JSON.parse(body)); } catch { /* handled below */ }
    if (usage) {
      const u = this.used;
      u.calls++;
      u.input += usage.prompt_tokens ?? 0;
      u.output += usage.completion_tokens ?? 0;
      u.thinking += usage.completion_tokens_details?.reasoning_tokens ?? 0;
      u.cost += Number(usage.cost) || 0;
    }
    if (!choice?.message) throw new Unavailable(`Unexpected response: ${body.slice(0, 300)}`);
    // Cut off while still thinking: a limit on the server, not a bad move.
    if (choice.finish_reason === 'length' && !choice.message.content?.trim()) throw new Unavailable('The reply was cut off by a token limit before the model chose a move');
    return choice.message.content ?? '';
  },
});

/** Points table, best first. Games must be in the order they finished (Elo depends on it). */
export function standings(games) {
  const rows = new Map();
  const row = (name) => {
    if (!rows.has(name)) rows.set(name, { name, points: 0, w: 0, d: 0, l: 0, elo: 1000, illegal: 0, replies: 0, accuracies: [], blunders: 0, versus: new Map() });
    return rows.get(name);
  };
  for (const g of games) {
    const a = row(g.white), b = row(g.black);
    const s = { '1-0': 1, '0-1': 0, '1/2-1/2': 0.5 }[g.result];
    const quality = review(g);
    const change = 32 * (s - 1 / (1 + 10 ** ((b.elo - a.elo) / 400)));
    a.elo += change;
    b.elo -= change;
    for (const [me, foe, score, side] of [[a, b, s, 'w'], [b, a, 1 - s, 'b']]) {
      me.points += score;
      me[score === 1 ? 'w' : score === 0 ? 'l' : 'd']++;
      const v = me.versus.get(foe.name) ?? { points: 0, games: 0 };
      me.versus.set(foe.name, { points: v.points + score, games: v.games + 1 });
      if (quality?.[side]) {
        me.accuracies.push(quality[side].accuracy);
        me.blunders += quality[side].blunder;
      }
      const moves = side === 'w' ? Math.ceil(g.moves.length / 2) : Math.floor(g.moves.length / 2);
      me.illegal += g.illegal[side];
      me.replies += moves + g.illegal[side];
    }
  }
  return [...rows.values()].sort((x, y) => y.points - x.points || y.elo - x.elo);
}

export function toPgn(game) {
  const chess = replay(game.moves);
  const headers = {
    Event: 'Any AI Chess', Site: '?', Date: game.date.slice(0, 10).replaceAll('-', '.'), Round: '?',
    White: game.white, Black: game.black, Result: game.result ?? '*', Termination: game.reason ?? 'unterminated',
    WhiteIllegal: String(game.illegal.w), BlackIllegal: String(game.illegal.b),
  };
  for (const [k, v] of Object.entries(headers)) chess.setHeader(k, v);
  return chess.pgn();
}

/** Rebuilds a finished game from untrusted PGN. Throws when a move or the claimed result does not hold up. */
export function fromPgn(pgn) {
  if (pgn.length > 20_000) throw new Error('PGN is too long');
  const chess = new Chess();
  try { chess.loadPgn(pgn); } catch (e) { throw new Error(`PGN rejected: ${e.message}`); }
  const h = chess.getHeaders();
  if (h.FEN || h.SetUp) throw new Error('Games must start from the normal position');
  const game = newGame(h.White, h.Black);
  if (!game.white || !game.black || game.white === '?' || game.black === '?') throw new Error('White and Black names are required');
  if (game.white === game.black) throw new Error('White and Black need different names');
  const moves = chess.history({ verbose: true }).map((m) => m.lan);
  if (moves.length > MAX_PLIES) throw new Error(`Games stop after ${MAX_PLIES / 2} moves`);
  for (let i = 1; i < moves.length; i++) {
    if (outcome(replay(moves.slice(0, i)), i)) throw new Error(`Game was already over after ply ${i}`);
  }
  const count = (v) => Math.min(Math.max(parseInt(v, 10) || 0, 0), 400);
  game.illegal = { w: count(h.WhiteIllegal), b: count(h.BlackIllegal) };
  let end = outcome(replay(moves), moves.length);
  if (!end && h.Termination === 'forfeit: illegal moves') {
    // Only the side to move can forfeit.
    const side = moves.length % 2 ? 'b' : 'w';
    end = { result: side === 'b' ? '1-0' : '0-1', reason: h.Termination };
    game.illegal[side] = Math.max(game.illegal[side], MAX_STRIKES);
  }
  if (!end) throw new Error('Game is not finished');
  if (h.Result !== end.result) throw new Error(`Result should be ${end.result}, PGN says ${h.Result}`);
  return Object.assign(game, { moves, times: [] }, end);
}

/** What gets published: no referee bookkeeping. */
export const record = ({ id, date, white, black, moves, times, illegal, result, reason }) =>
  ({ id, date, white, black, moves, times, illegal, result, reason });
