import { Unavailable, buildPrompt, cleanName, httpPlayer, newGame, parseMove, randomPlayer, replay, standings, step, toPgn } from './core.js';
import { createAnalyst, grade, judge, quiz, review, winPercent } from './analysis.js';
import { describe, ENDINGS, explain, RATINGS, sayMove, tellMoment, tellMove, tellWhy } from './words.js';
import { Chess } from './vendor/chess.js';

const $ = (id) => document.getElementById(id);
const h = (tag, props = {}, ...kids) => {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids.filter((k) => k !== null));
  return el;
};
const svg = (tag, attrs) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
// Held in memory so redrawing the board never waits for the network.
const pieceImages = [...'wb'].flatMap((c) => [...'KQRBNP'].map((p) => Object.assign(new Image(), { src: `vendor/pieces/${c}${p}.svg` })));
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const PIECES = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };
const VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9 };
const GLYPHS = { best: '★', good: '', inaccuracy: '?!', mistake: '?', blunder: '??' };
const LABELS = { best: 'Best', good: 'Good', inaccuracy: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder' };
const FLAWED = new Set(['inaccuracy', 'mistake', 'blunder']);
const percent = (x) => `${x.toFixed(1)}%`;
const seconds = (ms) => (ms < 9950 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`);
const half = (n) => (n % 1 ? `${Math.floor(n) || ''}½` : String(n));

function toast(text) {
  $('toast').textContent = text;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { $('toast').textContent = ''; }, 3000);
}

// Filled in by build.js; not set when running locally.
const repo = document.querySelector('meta[name=repo]').content.match(/^https:.*/)?.[0];

/* ---------- Engine ---------- */

let engine = null; // started on first use
let engineError = false;

function startEngine() {
  const worker = new Worker('vendor/stockfish/stockfish-19-lite-single.js');
  const died = new Promise((_, reject) => { worker.onerror = () => reject(new Error('Stockfish failed to load')); });
  died.catch(() => {});
  const analyst = createAnalyst({
    send: (cmd) => worker.postMessage(cmd),
    listen: (fn) => { worker.onmessage = (e) => String(e.data).split('\n').forEach(fn); },
  });
  return { evaluate: (moves) => Promise.race([analyst.evaluate(moves), died]) };
}

const analysing = new WeakSet();
/** Fills in missing evaluations for the game on the board, one position at a time. */
async function analyseShown() {
  const { game } = view;
  if (analysing.has(game) || engineError) return;
  analysing.add(game);
  game.evals ??= [];
  game.best ??= [];
  try {
    while (view.game === game && game.moves.length && game.evals.length <= game.moves.length) {
      const r = await (engine ??= startEngine()).evaluate(game.moves.slice(0, game.evals.length));
      game.evals.push(r.cp);
      game.best.push(r.best);
      if (view.game === game) drawAnalysis();
    }
  } catch (e) {
    console.error(e);
    engineError = true;
    drawAnalysis();
  } finally {
    analysing.delete(game);
  }
}

/* ---------- Board and review ---------- */

const view = { game: newGame('White', 'Black'), kind: '', chess: new Chess(), positions: [], moves: [], ply: 0, flipped: false, timer: null };

const snapshot = (chess) => ({ fen: chess.fen(), pieces: chess.board().flat().filter(Boolean) });

function show(game, kind, ply = game.moves.length) {
  stopAuto();
  Object.assign(view, { game, kind, chess: new Chess(), moves: [], ply: 0 });
  view.positions = [snapshot(view.chess)];
  $('moves').replaceChildren();
  $('moments').replaceChildren();
  sync();
  go(ply, false);
  drawAnalysis();
  analyseShown();
}

/** Adds moves the game has gained since the last call. */
function sync() {
  const { game, chess } = view;
  while (view.moves.length < game.moves.length) {
    const i = view.moves.length, move = chess.move(uci(game.moves[i]));
    view.moves.push(move);
    view.positions.push(snapshot(chess));
    const button = h('button', { type: 'button', title: `Move ${Math.floor(i / 2) + 1}, written ${move.san} in chess notation` },
      h('img', { src: `vendor/pieces/${move.color}${move.piece.toUpperCase()}.svg`, alt: move.color === 'w' ? 'White' : 'Black' }),
      h('span', { textContent: sayMove(move) }));
    button.onclick = () => { stopAuto(); go(i + 1); };
    $('moves').append(h('li', {}, button));
    const moment = tellMoment(move);
    if (moment) {
      const [color, type] = move.san.endsWith('#') ? [move.color === 'w' ? 'b' : 'w', 'k'] : move.promotion ? [move.color, move.promotion] : [move.color === 'w' ? 'b' : 'w', move.captured];
      const jump = h('button', { type: 'button' }, h('img', { src: `vendor/pieces/${color}${type.toUpperCase()}.svg`, alt: '' }),
        h('span', { textContent: moment }), h('small', { textContent: `Move ${Math.floor(i / 2) + 1}` }));
      jump.dataset.ply = i + 1;
      jump.onclick = () => { stopAuto(); go(i + 1, false); };
      $('moments').append(h('li', {}, jump));
    }
  }
}
const moveButtons = () => $('moves').querySelectorAll('button');

function go(to, animate = true) {
  const from = view.ply;
  view.ply = Math.max(0, Math.min(to, view.moves.length));
  drawBoard(animate && Math.abs(view.ply - from) === 1 ? view.ply - from : 0);
  drawPly();
  drawYourTurn(); // the move form shows only on the live position
  drawTakeOver();
  scrollToMove();
}

function scrollToMove() {
  const moments = [...$('moments').querySelectorAll('button')];
  const moment = moments.findLast((b) => b.dataset.ply <= view.ply); // the latest one that has happened
  moments.forEach((b) => { b.ariaCurrent = b === moment ? 'step' : null; });
  for (const [list, button] of [[$('moves'), moveButtons()[view.ply - 1]], [$('moments'), moment]]) {
    const row = button?.parentElement;
    list.scrollTop = row ? row.offsetTop - (list.clientHeight - row.offsetHeight) / 2 : 0;
  }
}

const place = (el, square) => {
  let x = 'abcdefgh'.indexOf(square[0]), y = 8 - square[1];
  if (view.flipped) [x, y] = [7 - x, 7 - y];
  el.style.left = `${x * 12.5}%`;
  el.style.top = `${y * 12.5}%`;
  return el;
};

function drawBoard(direction = 0) {
  const { game, ply, positions, flipped } = view;
  const { pieces } = positions[ply];
  const last = game.moves[ply - 1];
  const label = judged()[ply - 1]?.label;
  const layers = [];
  if (last) {
    layers.push(place(h('div', { className: 'mark' }), last.slice(0, 2)));
    layers.push(place(h('div', { className: `mark ${label ?? ''}` }), last.slice(2, 4)));
  }
  for (let i = 0; i < 8; i++) {
    const file = h('span', { className: `coord${i % 2 ? '' : ' on-dark'}`, textContent: 'abcdefgh'[flipped ? 7 - i : i] });
    file.style.left = `${i * 12.5 + 10.6}%`;
    file.style.bottom = '.7%';
    const rank = h('span', { className: `coord${i % 2 ? ' on-dark' : ''}`, textContent: flipped ? i + 1 : 8 - i });
    rank.style.left = '.6%';
    rank.style.top = `${i * 12.5 + 0.8}%`;
    layers.push(file, rank);
  }
  const bySquare = {};
  for (const p of pieces) {
    const el = h('div', { className: 'pc' });
    el.style.backgroundImage = `url(vendor/pieces/${p.color}${p.type.toUpperCase()}.svg)`;
    layers.push(bySquare[p.square] = place(el, p.square));
  }
  if (canMove() && yourTurn.selected) {
    layers.push(place(h('div', { className: 'mark pick' }), yourTurn.selected));
    for (const m of yourTurn.chess.moves({ square: yourTurn.selected, verbose: true })) layers.push(place(h('div', { className: 'dot' }), m.to));
  }
  // The move that should have been played instead: the same one the text names.
  if (FLAWED.has(label)) layers.push(arrow(game.best[ply - 1]));
  if (last && GLYPHS[label]) {
    const badge = place(h('span', { className: `badge ${label}`, textContent: GLYPHS[label] }), last.slice(2, 4));
    badge.style.left = `${Math.min(parseFloat(badge.style.left) + 7.5, 92.5)}%`;
    badge.style.top = `${Math.max(parseFloat(badge.style.top), 2)}%`;
    layers.push(badge);
  }
  $('board').replaceChildren(...layers);

  const placed = pieces.map((p) => `${p.color === 'w' ? 'white' : 'black'} ${PIECES[p.type]} ${p.square}`);
  $('board').ariaLabel = `${ply ? `After ${sayMove(view.moves[ply - 1])}` : 'Starting position'}: ${placed.join(', ')}`;

  if (direction && !reducedMotion.matches) {
    const m = game.moves[direction > 0 ? ply - 1 : ply];
    const [from, to] = direction > 0 ? [m.slice(0, 2), m.slice(2, 4)] : [m.slice(2, 4), m.slice(0, 2)];
    const unit = flipped ? -100 : 100;
    const dx = (from.charCodeAt(0) - to.charCodeAt(0)) * unit, dy = (to[1] - from[1]) * unit;
    bySquare[to]?.animate([{ transform: `translate(${dx}%, ${dy}%)`, zIndex: 1 }, { transform: 'none', zIndex: 1 }], { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
}

function arrow(move) {
  const centre = (sq) => {
    const x = 'abcdefgh'.indexOf(sq[0]) + 0.5, y = 8.5 - sq[1];
    return view.flipped ? [8 - x, 8 - y] : [x, y];
  };
  const [x1, y1] = centre(move.slice(0, 2)), [x2, y2] = centre(move.slice(2, 4));
  const tip = Math.hypot(x2 - x1, y2 - y1) - 0.12, neck = tip - 0.36;
  const el = svg('svg', { viewBox: '0 0 8 8', 'aria-hidden': 'true' });
  el.append(svg('path', {
    d: `M.2 -.08H${neck}V-.22L${tip} 0L${neck} .22V.08H.2z`,
    transform: `translate(${x1} ${y1}) rotate(${(Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI})`,
  }));
  return el;
}

let judgedCache = {};
function judged() {
  const { game } = view, n = game.evals?.length ?? 0;
  if (judgedCache.game !== game || judgedCache.n !== n) judgedCache = { game, n, list: judge(game) };
  return judgedCache.list;
}

const isLive = () => live?.game === view.game && !live.game.result && !live.stopped;

function drawPlayers() {
  const { game, ply, positions, flipped } = view;
  const count = (color, type) => positions[ply].pieces.filter((p) => p.color === color && p.type === type).length;
  const material = (c) => Object.entries(VALUES).reduce((sum, [t, v]) => sum + v * count(c, t), 0);
  const summary = review(game);
  for (const [slot, side] of [['player-top', flipped ? 'w' : 'b'], ['player-bottom', flipped ? 'b' : 'w']]) {
    const foe = side === 'w' ? 'b' : 'w';
    const name = side === 'w' ? game.white : game.black;
    const taken = [...'qrbnp'].flatMap((t) => Array(Math.max({ q: 1, r: 2, b: 2, n: 2, p: 8 }[t] - count(foe, t), 0)).fill(t));
    const lead = material(side) - material(foe);
    const thinking = isLive() && (view.moves.length % 2 === 0) === (side === 'w');
    const stat = thinking
      ? h('span', { className: 'stat thinking', textContent: live.error ? 'Paused' : live.you[side] ? 'Your move' : `Thinking ${Math.floor((Date.now() - live.since) / 1000)}s` })
      : summary?.[side] ? h('span', { className: 'stat' }, h('small', { textContent: 'Accuracy ' }), percent(summary[side].accuracy)) : null;
    $(slot).replaceChildren(...[
      h('span', { className: `side ${side}` }),
      h('strong', { textContent: name, title: name }),
      h('span', { className: 'taken', role: 'img', ariaLabel: `Captured: ${taken.map((t) => PIECES[t]).join(', ') || 'nothing'}` },
        taken.length ? h('small', { textContent: 'Captured' }) : '',
        taken.length ? h('span', { className: 'tray' }, ...taken.map((t, i) => h('img', { src: `vendor/pieces/${foe}${t.toUpperCase()}.svg`, alt: '', className: i && taken[i - 1] !== t ? 'gap' : '' }))) : '',
        lead > 0 ? h('span', { className: 'lead', textContent: `+${lead}` }) : ''),
      stat,
    ].filter(Boolean));
  }
}

const whiteShare = (cp) => (Math.abs(cp) > 50_000 ? (cp > 0 ? 100 : 0) : winPercent(cp));

/** Everything that depends on which move is selected. */
function drawPly() {
  const { game, ply, moves } = view;
  drawPlayers();

  const cp = game.evals?.[ply] ?? game.evals?.at(-1); // hold the last value while a new move is analysed
  $('evalbar').firstChild.style.transform = `scaleX(${(cp === undefined ? 50 : whiteShare(cp)) / 100})`;
  $('verdict').textContent = cp === undefined ? '' : describe(cp);

  $('scrub').max = Math.max(moves.length, 1);
  $('scrub').value = ply;
  $('scrub').ariaValueText = ply ? `Move ${Math.ceil(ply / 2)}, ${sayMove(moves[ply - 1])}` : 'Start';
  $('graph').querySelector('.now').setAttribute('d', `M${ply} 0V100`);

  for (const [id, parts] of [['insight', insightParts()], ['story', storyParts()]]) {
    const next = h('div', {}, ...parts);
    // Replaced only when it changes, so screen readers are not told the same thing twice.
    if (next.innerHTML !== $(id).innerHTML) $(id).replaceChildren(...next.childNodes);
  }

  moveButtons().forEach((b, i) => { b.ariaCurrent = i === ply - 1 ? 'step' : null; });
  $('first').disabled = $('prev').disabled = ply === 0;
  $('next').disabled = $('last').disabled = ply === moves.length;
  $('auto').disabled = !moves.length;
}

/** The player's own reason for the move on the board, and what it said with it. */
function quotes() {
  const { game, ply } = view, name = ply % 2 ? game.white : game.black;
  return [[game.why, `Why ${name} played this: `], [game.talk, `${name} says: `]]
    .filter(([notes]) => notes?.[ply - 1])
    .map(([notes, textContent]) => h('p', { className: 'quote' }, h('b', { textContent }), notes[ply - 1]));
}

const uci = (m) => ({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
/** The engine's move in the position before ply `i + 1`, in full detail. */
const engineMove = (i) => view.game.best?.[i] && new Chess(view.positions[i].fen).move(uci(view.game.best[i]));

/** What just happened, for someone who has never played. */
function storyParts() {
  const { game, ply, moves } = view;
  const text = (title, ...rest) => h('div', {}, h('strong', { textContent: title }), ...rest);
  if (!ply) return [text(moves.length ? 'The game begins' : 'Waiting for the first move', h('p', { textContent: 'Each side tries to trap the other side\'s king. White goes first. Squares are named by column and row: e4 is column e, row 4.' }))];
  const move = moves[ply - 1], j = judged()[ply - 1];
  const why = j && tellWhy({ side: move.color, label: j.label, cp: game.evals[ply], reply: engineMove(ply) });
  return [
    h('img', { src: `vendor/pieces/${move.color}${move.piece.toUpperCase()}.svg`, alt: '' }),
    text(tellMove(move),
      j ? h('p', {}, h('b', { className: `t-${j.label}`, textContent: `${RATINGS[j.label]}. ` }), why) : h('p', { textContent: engineError ? 'The move checker could not load.' : 'Checking this move' }),
      j && FLAWED.has(j.label) ? h('p', { className: 'hint', textContent: 'The green arrow shows a better move.' }) : '', ...quotes()),
  ];
}

function insightParts() {
  const { game, ply, moves } = view;
  if (!ply) {
    return [h('p', {}, h('strong', { textContent: moves.length ? 'White moves first' : 'Waiting for the first move' }),
      'Goal: trap the other king. Squares are named by column and row, so e4 is column e, row 4.')];
  }
  const move = moves[ply - 1], side = move.color === 'w' ? 'White' : 'Black';
  const title = `${side}: ${sayMove(move)}`;
  const j = judged()[ply - 1];
  if (!j) return [h('p', {}, h('strong', { textContent: title }), engineError ? 'No analysis' : 'Checking this move')];
  const time = game.times?.[ply - 1];
  const why = explain({ side: move.color, label: j.label, cp: game.evals[ply], better: engineMove(ply - 1), reply: engineMove(ply) });
  return [
    h('span', { className: `badge ${j.label}`, textContent: GLYPHS[j.label] || '✓', ariaHidden: 'true' }),
    h('p', {}, h('strong', { textContent: title }), h('b', { className: `t-${j.label}`, textContent: `${LABELS[j.label]}. ` }), why),
    h('span', { className: 'state' }, `${Math.round(j.accuracy)}% accurate`, time === undefined ? '' : h('small', { textContent: `took ${seconds(time)}` })),
  ];
}

/** Everything that changes when an evaluation arrives. */
function drawAnalysis() {
  const { game, moves } = view;
  const list = judged(), evals = game.evals ?? [], n = Math.max(moves.length, 1);

  const chart = $('graph').querySelector('svg');
  chart.setAttribute('viewBox', `0 0 ${n} 100`);
  const points = evals.map((cp, i) => `${i} ${100 - whiteShare(cp)}`);
  chart.querySelector('.area').setAttribute('d', points.length > 1 ? `M0 100L${points.join('L')}V100z` : '');
  chart.querySelector('.mid').setAttribute('d', `M0 50H${n}`);
  $('heat').replaceChildren(...moves.map((_, i) => h('i', { className: list[i]?.label ?? '' })));
  $('progress').textContent = engineError ? 'Engine analysis could not load. Reload to try again.'
    : moves.length && evals.length <= moves.length && !isLive() ? `Analysing ${evals.length} of ${moves.length + 1}` : '';

  moveButtons().forEach((b, i) => {
    const j = list[i];
    if (!j || b.querySelector('b')) return;
    b.append(h('b', { className: `t-${j.label}`, textContent: LABELS[j.label] }), h('small', { textContent: `${Math.round(j.accuracy)}%` }));
  });
  drawReport();
  drawBoard();
  drawPly();
}

function drawReport() {
  const { game } = view, list = judged(), r = review(game);
  const line = (title, w, b, className = '') => h('tr', { className }, h('td', { textContent: w }), h('th', { scope: 'row', textContent: title }), h('td', { textContent: b }));
  const of = (side, f) => (r?.[side] ? f(r[side]) : '–');
  const counted = (label, title, meaning) => {
    const button = (side) => {
      const plies = list.flatMap((j, i) => (j.label === label && i >= (game.from ?? 0) && i % 2 === (side === 'w' ? 0 : 1) ? [i + 1] : []));
      const b = h('button', { type: 'button', textContent: plies.length, disabled: !plies.length, title: 'Show next on the board', ariaLabel: `${title} by ${side === 'w' ? 'White' : 'Black'}: ${plies.length}. Show next` });
      b.onclick = () => { stopAuto(); go(plies.find((p) => p > view.ply) ?? plies[0], false); };
      return h('td', {}, b);
    };
    return h('tr', {}, button('w'), h('th', { scope: 'row' }, h('span', {}, h('i', { className: `badge ${label}`, textContent: GLYPHS[label] || '✓' }), h('span', {}, title, h('small', { textContent: meaning })))), button('b'));
  };
  const time = (side) => {
    const mine = (game.times ?? []).filter((_, i) => i >= (game.from ?? 0) && i % 2 === (side === 'w' ? 0 : 1));
    return mine.length ? seconds(mine.reduce((a, b) => a + b) / mine.length) : '–';
  };
  const accuracy = (s) => percent(s.accuracy);
  $('tab-report').replaceChildren(h('table', { className: 'report' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col', textContent: game.white }), h('td'), h('th', { scope: 'col', textContent: game.black }))),
    h('tbody', {},
      line('Accuracy', of('w', accuracy), of('b', accuracy), 'accuracy'),
      counted('best', 'Best moves', 'What the computer would play'), counted('good', 'Good moves', 'Little or nothing lost'),
      counted('inaccuracy', 'Inaccuracies', 'Slightly weak'), counted('mistake', 'Mistakes', 'Clearly weak'), counted('blunder', 'Blunders', 'Badly hurt the position'),
      line('Average time per move', time('w'), time('b')),
      line('Illegal moves tried', game.illegal.w, game.illegal.b))));
}

function drawSummary() {
  const { game, kind } = view;
  const running = live?.game === game;
  const winner = { '1-0': game.white, '0-1': game.black }[game.result];
  const toMove = game.moves.length % 2 ? game.black : game.white;
  $('headline').textContent = game.result ? (winner ? `${winner} beat ${winner === game.white ? game.black : game.white}` : `${game.white} drew with ${game.black}`)
    : running && live.stopped ? 'Match stopped' : running && live.error ? 'Match paused' : `${game.white} vs ${game.black}`;
  const links = [];
  let text = 'No game loaded';
  if (game.result) {
    text = `${ENDINGS[game.reason] ?? game.reason}. ${kind} game, ${new Date(game.date).toLocaleDateString()}`;
    const pgn = toPgn(game);
    links.push(h('a', { href: `data:application/x-chess-pgn,${encodeURIComponent(pgn)}`, download: 'any-ai-chess.pgn', textContent: 'Download game' }));
    if (!running) {
      const copy = h('a', { href: `#watch/${game.id}`, textContent: 'Copy link' });
      copy.onclick = async (e) => {
        e.preventDefault();
        try {
          await navigator.clipboard.writeText(`${location.origin}${location.pathname}#watch/${game.id}/${view.ply}`);
          toast('Link to this position copied');
        } catch { toast('The browser blocked copying'); }
      };
      links.push(copy);
    } else if (repo && !live.casual) {
      links.push(h('a', { href: `${repo}/issues/new?template=game.yml&pgn=${encodeURIComponent(pgn)}`, target: '_blank', rel: 'noopener', textContent: 'Submit' }));
    }
  } else if (running) {
    text = live.stopped ? 'This game has no result.'
      : live.error ? live.error
        : game.strikes ? `${toMove} tried an illegal move (${game.strikes} of 3). Asking again.` : running && live.you[game.moves.length % 2 ? 'b' : 'w'] ? 'Live, your move' : `Live, ${toMove} to move`;
  }
  // What a live match has cost, for models with known prices.
  const bills = running ? [['w', game.white], ['b', game.black]].flatMap(([s, name]) => { const x = spent(live.players[s]); return x ? [`${name} ${money(x)}`] : []; }) : [];
  $('subline').textContent = bills.length ? `${text}. Spent so far: ${bills.join(', ')}` : text;
  $('share').replaceChildren(...links);
  $('live-actions').hidden = !running || Boolean(game.result) || live.stopped;
  $('live-retry').hidden = !live?.error;
  drawTakeOver();
}

function stopAuto() {
  clearInterval(view.timer);
  view.timer = null;
  $('auto').lastChild.textContent = 'Play';
  $('insight').ariaLive = $('story').ariaLive = 'polite';
  $('auto').querySelector('use').setAttribute('href', '#i-play');
}
function startAuto() {
  if (view.ply === view.moves.length) go(0, false);
  view.timer = setInterval(() => { go(view.ply + 1); if (view.ply === view.moves.length) stopAuto(); }, 1500);
  $('auto').lastChild.textContent = 'Pause';
  $('insight').ariaLive = $('story').ariaLive = 'off'; // a playing game would flood screen readers
  $('auto').querySelector('use').setAttribute('href', '#i-pause');
}

const controls = {
  first: () => go(0, false),
  prev: () => go(view.ply - 1),
  next: () => go(view.ply + 1),
  last: () => go(view.moves.length, false),
};
for (const [id, act] of Object.entries(controls)) $(id).onclick = () => { stopAuto(); act(); };
$('auto').onclick = () => (view.timer ? stopAuto() : startAuto());
$('flip').onclick = () => { view.flipped = !view.flipped; go(view.ply, false); };
$('scrub').oninput = () => { stopAuto(); go(Number($('scrub').value)); };
for (const b of document.querySelectorAll('[data-tab]')) {
  b.onclick = () => {
    $('arena').dataset.view = b.dataset.tab;
    for (const o of document.querySelectorAll('[data-tab]')) {
      o.ariaPressed = String(o === b);
      $(`tab-${o.dataset.tab}`).hidden = o !== b;
    }
    scrollToMove(); // the list can only scroll once it is visible
  };
}
addEventListener('keydown', (e) => {
  if ($('arena').hidden || e.target.closest('input, select') || e.ctrlKey || e.metaKey || e.altKey) return;
  const id = { ArrowLeft: 'prev', ArrowRight: 'next', Home: 'first', End: 'last', p: 'auto', f: 'flip' }[e.key];
  if (!id) return;
  e.preventDefault();
  $(id).click();
});

/* ---------- Games and standings ---------- */

const games = { official: [], community: [], example: [] };
const KINDS = { official: 'Official', community: 'Community', example: 'Example' };
let loadError = false;
let which = 'official';
const allGames = () => Object.entries(games).flatMap(([k, list]) => list.map((game) => ({ game, kind: KINDS[k] })))
  .sort((a, b) => b.game.date.localeCompare(a.game.date));
const empty = (title, text, href, link) => h('div', { className: 'empty' }, h('h2', { textContent: title }), h('p', { textContent: text }), h('a', { className: 'cta', href, textContent: link }));

function drawGames() {
  const all = allGames();
  const names = [...new Set(all.flatMap(({ game }) => [game.white, game.black]))].sort();
  const wanted = $('filter-model').value, kind = $('filter-kind').value;
  $('filter-model').replaceChildren(h('option', { value: '', textContent: 'All' }), ...names.map((n) => h('option', { value: n, textContent: n })));
  const model = $('filter-model').value = names.includes(wanted) ? wanted : '';
  const list = all.filter(({ game, kind: k }) => (!kind || k === kind) && (!model || [game.white, game.black].includes(model)));
  if (!list.length) {
    $('games').replaceChildren(loadError ? empty('Games could not be loaded', 'Check your connection and reload the page.', '#play', 'Start a match')
      : empty('No games here yet', 'Official games are played automatically a few times a day. You can also run one yourself.', '#play', 'Start a match'));
    return;
  }
  // ponytail: newest 200 only; add paging when people ask for older games
  $('games').replaceChildren(h('div', { className: 'rows' }, ...list.slice(0, 200).map(({ game: g, kind: k }) => {
    const r = review(g);
    const who = (side) => h('span', { className: `who ${side}` }, side === 'w' ? g.white : g.black,
      h('small', { textContent: r?.[side] ? `${percent(r[side].accuracy)} accuracy, ${r[side].blunder} ${r[side].blunder === 1 ? 'blunder' : 'blunders'}` : 'Not analysed yet' }));
    return h('a', { className: 'row', href: `#watch/${g.id}/0` },
      who('w'), h('span', { className: 'score', textContent: g.result === '1/2-1/2' ? '½–½' : g.result.replace('-', '–') }), who('b'),
      h('span', { className: 'meta', textContent: `${ENDINGS[g.reason] ?? g.reason}` }),
      h('span', { className: 'meta', textContent: `${k}, ${new Date(g.date).toLocaleDateString()}` }));
  })));
}

function drawStandings() {
  for (const b of document.querySelectorAll('[data-board]')) b.ariaPressed = String(b.dataset.board === which);
  $('board-note').textContent = which === 'official'
    ? 'Played automatically by the arena, a few games every day.'
    : 'Played on people\'s own machines and sent in. Every move is checked, but which model made it is self-reported.';
  const rows = standings(games[which]);
  if (!rows.length) {
    $('standings').replaceChildren(loadError ? empty('Results could not be loaded', 'Check your connection and reload the page.', '#play', 'Start a match')
      : which === 'official' ? empty('No official games yet', 'The table fills in after the first scheduled run. Until then, see how a finished game looks.', '#watch', 'Watch an example game')
        : empty('No community games yet', 'Run a match with your own model, then submit it to be first on this table.', '#play', 'Start a match'));
    return;
  }
  const th = (text, props = {}) => h('th', { scope: 'col', textContent: text, ...props });
  const table = (label, head, body) => h('div', { className: 'scroll', tabIndex: 0, role: 'region', ariaLabel: label }, h('table', {}, h('thead', {}, h('tr', {}, ...head)), h('tbody', {}, ...body)));
  const name = (r) => {
    const a = h('a', { href: '#games', textContent: r.name });
    a.onclick = () => { $('filter-kind').value = KINDS[which]; drawGames(); $('filter-model').value = r.name; };
    return h('th', { scope: 'row', className: 'l' }, a);
  };
  $('standings').replaceChildren(
    table('Standings', [th('#', { className: 'l' }), th('Model', { className: 'l' }), th('Points'), th('Rating (Elo)'), th('Accuracy'), th('Wins, draws, losses'), th('Blunders per game'), th('Illegal moves')],
      rows.map((r, i) => {
        const bar = h('i', { ariaHidden: 'true' }, ...['w', 'd', 'l'].map((k) => { const b = h('b'); b.style.flex = r[k]; return b; }));
        const n = r.accuracies.length;
        return h('tr', {},
          h('td', { className: 'l', textContent: i + 1 }), name(r),
          h('td', { className: 'pts', textContent: half(r.points) }),
          h('td', { textContent: Math.round(r.elo) }),
          h('td', { textContent: n ? percent(r.accuracies.reduce((a, b) => a + b) / n) : '–' }),
          h('td', {}, h('span', { className: 'wdl' }, `${r.w}–${r.d}–${r.l}`, bar)),
          h('td', { textContent: n ? (r.blunders / n).toFixed(1) : '–' }),
          h('td', { textContent: percent((100 * r.illegal) / (r.replies || 1)) }));
      })),
    h('h2', { textContent: 'Head to head' }),
    table('Head to head', [th('#', { className: 'l' }), th('Model', { className: 'l' }), ...rows.map((r, i) => th(String(i + 1), { title: r.name, ariaLabel: `Points against ${r.name}` }))],
      rows.map((r, i) => h('tr', {}, h('td', { className: 'l', textContent: i + 1 }), h('th', { scope: 'row', className: 'l', textContent: r.name }),
        ...rows.map((o) => {
          const v = r.versus.get(o.name);
          return h('td', { className: o === r ? 'self' : '', textContent: v ? `${half(v.points)} of ${v.games}` : '' });
        })))));
}
for (const b of document.querySelectorAll('[data-board]')) b.onclick = () => { which = b.dataset.board; drawStandings(); };
$('filter-model').onchange = $('filter-kind').onchange = drawGames;

/* ---------- Models ---------- */

const link = (text, href) => h('a', { href, target: '_blank', rel: 'noopener', textContent: text });
const code = (text) => h('code', { textContent: text });
const bold = (text) => h('b', { textContent: text });
/* open: lists its models without a key. local: the address can change. fixed: one model, nothing to list. */
const PRESETS = {
  OpenRouter: { about: 'Easiest. One key, hundreds of models, some free.', url: 'https://openrouter.ai/api/v1', open: true, first: ['z-ai/glm-5.3:free', 'google/gemma-4-31b-it:free'],
    guide: [['Open ', link('openrouter.ai/keys', 'https://openrouter.ai/keys'), ' and sign in.'], ['Create a key and copy it.'], ['Paste it below.']] },
  Groq: { about: 'Very fast, with a free plan.', url: 'https://api.groq.com/openai/v1', first: ['openai/gpt-oss-120b'],
    guide: [['Open ', link('console.groq.com/keys', 'https://console.groq.com/keys'), ' and sign in.'], ['Create a key and copy it.'], ['Paste it below.']] },
  OpenAI: { about: 'GPT models. Paid.', url: 'https://api.openai.com/v1',
    guide: [['Open ', link('platform.openai.com/api-keys', 'https://platform.openai.com/api-keys'), ' and sign in. The account needs credit.'], ['Create a key and copy it.'], ['Paste it below.']] },
  Ollama: { about: 'On this computer. Free, no key.', url: 'http://localhost:11434/v1', local: true,
    guide: [['Install ', link('Ollama', 'https://ollama.com/download'), ', then download a model, for example ', code('ollama pull llama3'), '.'], ['Let this site in: set the environment variable ', code(`OLLAMA_ORIGINS=${location.origin}`), '.'], ['Restart Ollama.']] },
  'LM Studio': { about: 'On this computer. Free, no key.', url: 'http://localhost:1234/v1', local: true,
    guide: [['Load a model in ', link('LM Studio', 'https://lmstudio.ai'), '.'], ['Turn on CORS in its server settings.'], ['Start the server.']] },
  'Terminal agent': { about: 'Claude Code, Codex and others. For developers.', url: 'http://127.0.0.1:8765/v1', local: true, key: true, fixed: true, model: 'agent',
    guide: [['Download ', repo ? link('this project', repo) : 'this project', '. It needs Node 20.3 or newer.'], ['In its folder, run ', code(`node cli.js bridge --cmd "claude -p" --origin ${location.origin}`)], ['Paste the key it prints.']] },
  Other: { about: 'Any OpenAI-compatible address, such as vLLM.', url: '', local: true, key: true,
    guide: [['Enter the server address, up to and including ', code('/v1'), '.'], ['Add a key if the server needs one.']] },
};
const TYPE_ID = '\u0000type';
const fields = $('model-form').elements;
let preset = 'OpenRouter';
let listed = []; // { id, name, inPrice, outPrice, noTemp } from the provider
let listing = 0; // only the latest request may fill the list

function pickPreset(name) {
  const p = PRESETS[preset = name];
  for (const b of $('presets').children) b.ariaPressed = String(b.dataset.name === name);
  fields.baseUrl.value = p.url;
  fields.key.value = sessionStorage.getItem(`typed:${name}`) ?? '';
  fields.model.value = p.model ?? '';
  fields.name.value = fields.inPrice.value = fields.outPrice.value = '';
  $('preset-help').replaceChildren(...p.guide.map((line) => h('li', {}, ...line)));
  $('url-row').hidden = !p.local;
  $('key-row').hidden = $('key-note').hidden = Boolean(p.local && !p.key);
  fields.key.required = Boolean(!p.local || p.fixed);
  $('key-note').textContent = `Sent only to ${p.local ? 'the address above' : name}, and forgotten when you close this tab.`;
  listing++;
  showList([]);
  $('load-row').hidden = Boolean(p.fixed);
  $('list-note').textContent = '';
  if (p.open || (!p.local && fields.key.value)) loadList();
  else if (!p.local) $('list-note').textContent = 'Paste your key and the models appear here.';
}
$('presets').append(...Object.entries(PRESETS).map(([name, p]) => {
  const b = h('button', { type: 'button', onclick: () => pickPreset(name) }, h('strong', { textContent: name }), h('small', { textContent: p.about }));
  b.dataset.name = name;
  return b;
}));

/** Asks the provider which models it has, so nobody has to type an ID. */
async function loadList() {
  const mine = ++listing, p = PRESETS[preset], note = $('list-note'), key = $('key-row').hidden ? '' : fields.key.value.trim();
  if (!fields.baseUrl.value) { note.textContent = 'Enter the address first.'; return; }
  note.textContent = 'Loading models';
  try {
    const res = await fetch(`${fields.baseUrl.value.trim().replace(/\/+$/, '')}/models`, { headers: key && !p.open ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { data } = await res.json();
    if (mine !== listing) return;
    const perMillion = (x) => (x !== undefined && Number(x) >= 0 ? Number((x * 1e6).toFixed(4)) : undefined);
    showList(data.filter((m) => typeof m.id === 'string' && !m.id.startsWith('~') && (m.architecture?.output_modalities ?? ['text']).join() === 'text'
      && !/whisper|tts|embed|guard|moderation|image|audio|realtime|transcribe|dall-e|sora|toolcall/i.test(m.id))
      .map((m) => ({
        id: m.id, name: cleanName(m.name ?? m.id).replace(/\s*\(free\)$/i, ''), inPrice: perMillion(m.pricing?.prompt), outPrice: perMillion(m.pricing?.completion),
        noTemp: Boolean(m.supported_parameters && !m.supported_parameters.includes('temperature')),
      })));
    note.textContent = listed.length ? '' : 'The server lists no models. Type the ID instead.';
  } catch (e) {
    if (mine !== listing) return;
    showList([]);
    note.textContent = /^HTTP 40[13]/.test(e.message) ? 'The key was not accepted. Check that you copied all of it.'
      : p.local ? 'Could not reach the server. Check that it is running and lets this site in, or type the model ID.' : 'The list could not be loaded. Type the model ID instead.';
  }
}

function showList(list) {
  listed = list.sort((a, b) => a.name.localeCompare(b.name));
  $('list-row').hidden = !list.length;
  $('id-row').hidden = list.length > 0 || Boolean(PRESETS[preset].fixed);
  if (!list.length) return;
  const free = listed.filter((m) => m.inPrice === 0 && m.outPrice === 0), rest = listed.filter((m) => !free.includes(m));
  const options = (ms) => ms.map((m) => h('option', { value: m.id, textContent: m.inPrice === undefined || free.includes(m) ? m.name : `${m.name} ($${m.inPrice} in, $${m.outPrice} out)` }));
  $('model-list').replaceChildren(
    ...(free.length ? [h('optgroup', { label: 'Free' }, ...options(free)), h('optgroup', { label: 'Paid, price per million tokens' }, ...options(rest))] : options(rest)),
    h('option', { value: TYPE_ID, textContent: 'Another model: type its ID' }));
  $('model-list').value = PRESETS[preset].first?.find((id) => listed.some((m) => m.id === id)) ?? (free[0] ?? rest[0]).id;
  $('model-list').onchange();
}
$('model-list').onchange = () => {
  const m = listed.find((x) => x.id === $('model-list').value);
  $('id-row').hidden = Boolean(m);
  fields.model.value = m?.id ?? '';
  fields.inPrice.value = m?.inPrice ?? '';
  fields.outPrice.value = m?.outPrice ?? '';
  if (!m) fields.model.focus();
};
$('load-models').onclick = loadList;
fields.key.onchange = () => {
  sessionStorage.setItem(`typed:${preset}`, fields.key.value.trim());
  const p = PRESETS[preset];
  if (fields.key.value && !p.open && !p.fixed && fields.baseUrl.value) loadList();
};

const refusesTemp = (text) => /^HTTP 400/.test(text) && /temperature/i.test(text);
/** Remembers that a model has no temperature setting, so the site stops offering it. */
function learn(m, text) {
  if (!m || m.noTemp || !refusesTemp(text)) return;
  m.noTemp = true;
  drawModels();
}

/** Turns the usual provider errors into something a person can act on. */
function friendly(text) {
  if (refusesTemp(text)) return 'This model only works at its own temperature, so the setting is now hidden for it. Start a new match to play without it.';
  const status = Number(/^HTTP (\d+)/.exec(text)?.[1]);
  const plain = {
    401: 'The API key is missing or wrong. Press Test under AI players to enter it again.', 402: 'The account is out of credit.', 403: 'The provider refused this key or model.',
    404: 'The provider does not have this model.', 429: 'The rate limit or free limit is used up. Wait a little, then try again.',
  }[status];
  if (plain) return `${plain} (${text.slice(0, 120)})`;
  return text.startsWith('Could not reach') ? `${text}. If the server is running, it may be blocking web pages. See the steps under AI players.` : text;
}

// Keys live in sessionStorage only: gone when the tab closes.
const models = JSON.parse(localStorage.getItem('models') ?? '[]');
const keyOf = (name) => `key:${name}`;
const playerFor = (m, params = {}) => Object.assign(httpPlayer({ ...m, params, key: sessionStorage.getItem(keyOf(m.name)) }), { price: m });
const money = (x) => (x === 0 ? '$0' : x < 0.01 ? 'under $0.01' : `$${x.toFixed(2)}`);
const priced = (m) => Number.isFinite(m?.inPrice) && Number.isFinite(m?.outPrice);
/** Dollars spent so far, or null when the price is unknown. */
function spent(player) {
  const u = player?.used;
  if (!u?.calls) return null;
  if (u.cost) return u.cost;
  return priced(player.price) ? (u.input * player.price.inPrice + u.output * player.price.outPrice) / 1e6 : null;
}

/** What one test move cost, scaled to a game: a model makes at most 60 moves. */
function estimate(player) {
  const u = player.used, one = spent(player);
  if (!u.calls) return 'The server did not report token use, so the cost is unknown.';
  const tokens = `This move used ${u.input} tokens in and ${u.output} out.`;
  if (one === 0) return `${tokens} This model is free.`;
  if (one === null) return `${tokens} Add its prices to see a cost estimate. On your own server, the cost is the time it runs.`;
  // An opening move is the cheapest. Thinking models spent up to about 30 times more on hard positions in our
  // tests, and providers don't always report thinking, so the upper end always shows.
  return `${tokens} A full game: about ${money(one * 60)} if every move is like this one, up to ${money(one * 60 * 30)} if it thinks longer on hard positions.`;
}

async function testModel(m, output, button) {
  button.disabled = true;
  output.className = '';
  output.textContent = 'Asking for an opening move. A sleeping server can take a few minutes.';
  const started = Date.now(), chess = new Chess();
  try {
    const player = playerFor(m), reply = await player.ask(buildPrompt(chess, null));
    const move = parseMove(reply, chess);
    output.className = move ? 'ok' : 'bad';
    output.textContent = move ? `Works. It played ${chess.move(move).san} in ${seconds(Date.now() - started)}. ${estimate(player)}`
      : `It answered, but not with a legal move: "${reply.trim().slice(0, 120) || 'empty reply'}"`;
  } catch (e) {
    if (/^HTTP 401/.test(e.message)) { // swap the buttons for a field to enter the key again
      m.needsKey = true;
      sessionStorage.removeItem(keyOf(m.name));
      drawModels();
      toast('The provider did not accept the key');
      return;
    }
    output.className = 'bad';
    output.textContent = friendly(e.message);
  }
  button.disabled = false;
}

const isAi = (value) => models.some((m) => m.name === value);

function drawModels() {
  localStorage.setItem('models', JSON.stringify(models));
  for (const id of ['pick-w', 'pick-b']) {
    const was = $(id).value;
    const option = (value, textContent) => h('option', { value, textContent });
    $(id).replaceChildren(option(YOU, 'You'),
      ...(models.length ? [h('optgroup', { label: 'Your AI players' }, ...models.map((m) => option(m.name, m.name)))] : []),
      h('optgroup', { label: 'Built in, no key needed' }, option(EASY, 'Computer (easy)'), option(STRONG, 'Computer (strong)'), option('', 'Random mover')));
    $(id).value = was;
    if ($(id).selectedIndex < 0) $(id).value = EASY;
  }
  drawSeats();
  $('saved').replaceChildren(...models.map((m, i) => {
    const output = h('output'), lab = h('div', { className: 'lab' });
    const button = (text, onclick, className = '') => h('button', { type: 'button', textContent: text, ariaLabel: `${text}: ${m.name}`, onclick, className });
    const test = button('Test', () => testModel(m, output, test));
    test.dataset.test = m.name;
    const again = h('form', { className: 'again' }, h('label', {}, 'Enter this player\'s API key. Keys are forgotten when the tab closes, or when the provider rejects them.', h('input', { type: 'password', required: true, autocomplete: 'off' })), h('button', { textContent: 'Use key' }));
    again.onsubmit = (e) => {
      e.preventDefault();
      // One key usually covers every model at the same address.
      for (const o of models) if (o.baseUrl === m.baseUrl && !sessionStorage.getItem(keyOf(o.name))) sessionStorage.setItem(keyOf(o.name), again.querySelector('input').value.trim());
      drawModels();
    };
    const price = !priced(m) ? '' : m.inPrice || m.outPrice ? `, $${m.inPrice} in and $${m.outPrice} out per million tokens` : ', free';
    const remove = button('Remove', () => { models.splice(i, 1); sessionStorage.removeItem(keyOf(m.name)); drawModels(); });
    const play = button('Play against it', () => { seat('w', YOU); seat('b', m.name); location.hash = '#play'; }, 'primary');
    return h('li', {},
      h('div', {}, h('strong', { textContent: m.name }), h('small', { textContent: `${m.model} at ${m.baseUrl}${price}` })),
      ...(m.needsKey && !sessionStorage.getItem(keyOf(m.name)) ? [again, h('div', { className: 'actions' }, remove)]
        : [h('div', { className: 'actions' }, play, test, m.noTemp ? null : button('Find best temperature', () => openLab(m, lab)), remove)]),
      output, lab);
  }));
  if (!models.length) {
    $('saved').append(h('li', {}, h('p', { className: 'note', textContent: 'None yet. The ones you add are remembered in this browser.' }),
      h('div', { className: 'actions' }, h('a', { className: 'cta', href: '#play', textContent: 'Play the built-in computer' }))));
  }
}

$('model-form').onsubmit = (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const from = listed.find((m) => m.id === f.model);
  const name = cleanName(f.name) || cleanName(from?.name.replace(/^[^:]+: /, '') || f.model.trim().split('/').pop());
  if (!name) return;
  const old = models.findIndex((m) => m.name === name), key = $('key-row').hidden ? '' : f.key.trim();
  models.splice(old < 0 ? models.length : old, old < 0 ? 0 : 1, {
    name, baseUrl: f.baseUrl.trim(), model: f.model.trim(), needsKey: Boolean(key), noTemp: Boolean(from?.noTemp || PRESETS[preset].fixed),
    ...(f.inPrice !== '' && f.outPrice !== '' && { inPrice: Number(f.inPrice), outPrice: Number(f.outPrice) }),
  });
  if (key) sessionStorage.setItem(keyOf(name), key);
  else sessionStorage.removeItem(keyOf(name));
  drawModels();
  fields.name.value = '';
  // New models take Black first, then White, so a match is one click away.
  if (old < 0) seat(isAi($('pick-b').value) && !isAi($('pick-w').value) ? 'w' : 'b', name);
  toast(`${name} added`);
  const test = [...document.querySelectorAll('[data-test]')].find((b) => b.dataset.test === name);
  test.closest('li').scrollIntoView({ block: 'nearest', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  test.click();
};

/* ---------- Temperature test ---------- */

const LAB_TEMPS = [0, 0.5, 1];
/** The same positions at each temperature, one request each, scored by Stockfish. */
function openLab(m, box) {
  if (box.firstChild) { box.abort?.abort(); box.replaceChildren(); return; }
  const size = h('select', {}, h('option', { value: 5, textContent: 'Quick: 15 requests' }), h('option', { value: 15, textContent: 'Better: 45 requests' }));
  const run = h('button', { type: 'button', className: 'primary', textContent: 'Start test' });
  const status = h('p', { className: 'note', role: 'status' }), chart = h('div', { className: 'bars' });
  box.append(h('p', { textContent: `${m.name} gets the same chess positions at temperatures ${LAB_TEMPS.join(', ')}. Stockfish scores each answer.` }),
    h('div', { className: 'actions' }, h('label', {}, 'Size', size), run), chart, status);
  run.onclick = async () => {
    if (box.abort) { box.abort.abort(); return; }
    const { signal } = box.abort = new AbortController();
    const positions = quiz(games.example, Number(size.value));
    const players = LAB_TEMPS.map((temperature) => playerFor(m, { temperature }));
    const scores = LAB_TEMPS.map(() => []), illegal = LAB_TEMPS.map(() => 0);
    const average = (xs) => (xs.length ? xs.reduce((a, b) => a + b) / xs.length : 0);
    const draw = () => chart.replaceChildren(...LAB_TEMPS.map((t, i) => {
      const bar = h('i');
      bar.style.width = `${average(scores[i])}%`;
      return h('div', {}, h('span', { textContent: `Temperature ${t}` }), h('span', { className: 'track', ariaHidden: 'true' }, bar),
        h('b', { textContent: scores[i].length ? percent(average(scores[i])) : '–' }), h('small', { textContent: illegal[i] ? `${illegal[i]} not a legal move` : '' }));
    }));
    run.textContent = 'Stop test';
    size.disabled = true;
    draw();
    let problem = '', done = 0;
    try {
      if (!positions.length) throw new Error('The test positions could not be loaded. Reload the page.');
      for (const position of positions) {
        const chess = replay(position.moves), round = [];
        for (const player of players) {
          status.textContent = `Question ${done * LAB_TEMPS.length + round.length + 1} of ${positions.length * LAB_TEMPS.length}`;
          const move = parseMove(await patientAsk(player, buildPrompt(chess, null), signal), chess);
          round.push(move ? grade(position, move, (await (engine ??= startEngine()).evaluate([...position.moves, move])).cp) : null);
          signal.throwIfAborted();
        }
        // Counted only when every temperature has answered, so the comparison stays fair.
        round.forEach((score, i) => { scores[i].push(score ?? 0); illegal[i] += score === null; });
        done++;
        draw();
      }
    } catch (e) {
      if (!signal.aborted && refusesTemp(e.message)) { learn(m, e.message); toast('This model has no temperature setting'); return; } // its card was redrawn without this test
      problem = signal.aborted ? 'Stopped.' : friendly(e.message);
    }
    const means = scores.map(average), top = means.indexOf(Math.max(...means)), gap = means[top] - Math.max(...means.filter((_, i) => i !== top));
    const bills = players.map(spent).filter((x) => x !== null);
    status.textContent = [
      problem,
      done ? `${gap < 5 ? 'No clear difference' : `Temperature ${LAB_TEMPS[top]} did best`} over ${done} ${done === 1 ? 'position' : 'positions'}. An illegal move scores 0%. A small test like this is a hint, not proof.` : '',
      bills.length ? `Cost: ${money(bills.reduce((a, b) => a + b))}.` : '',
    ].filter(Boolean).join(' ');
    run.textContent = 'Test again';
    size.disabled = false;
    box.abort = null;
  };
}

/** Waits out short rate limits, which free plans hit quickly. */
async function patientAsk(player, prompt, signal) {
  for (let tries = 0; ; tries++) {
    try { return await player.ask(prompt, { signal }); } catch (e) {
      const wait = e.retryAfter ?? 15;
      if (tries >= 2 || wait > 60 || !/^HTTP 429/.test(e.message)) throw e;
      await new Promise((resolve) => { setTimeout(resolve, wait * 1000); signal.addEventListener('abort', resolve); });
      signal.throwIfAborted();
    }
  }
}

/* ---------- Live match ---------- */

let live = null; // { game, players, abort, error, stopped, since }

const YOU = '\u0000you', EASY = '\u0000easy', STRONG = '\u0000strong'; // values no model name can have
let fork = null; // a position to continue from: { moves, evals, best }

/** Stockfish as an opponent. ponytail: "easy" is strong play mixed with random moves; use UCI_Elo if people want real levels. */
const enginePlayer = (slips) => ({
  ask: async (prompt, { chess, signal }) => {
    if (Math.random() < slips) return randomPlayer().ask(prompt, { chess });
    const { best } = await (engine ??= startEngine()).evaluate(chess.history({ verbose: true }).map((m) => m.lan));
    signal?.throwIfAborted();
    return best;
  },
});

/** casual: not a match between models, so it can't be submitted. */
function pick(side) {
  const value = $(`pick-${side}`).value, m = models.find((x) => x.name === value);
  if (value === YOU) return { name: 'You', player: youPlayer(), you: true, casual: true };
  if (value === EASY) return { name: 'Computer (easy)', player: enginePlayer(0.4), casual: true };
  if (value === STRONG) return { name: 'Computer (strong)', player: enginePlayer(0), casual: true };
  if (!m) return { name: 'Random mover', player: randomPlayer() };
  const temp = m.noTemp ? '' : $(`temp-${side}`).value, style = $(`style-${side}`).value;
  // The settings are part of the name, so results say what was tested.
  const extra = [temp && `temp ${temp}`, style].filter(Boolean).join(', ');
  return {
    name: extra ? `${m.name.slice(0, 57 - extra.length)} (${extra})` : m.name,
    player: Object.assign(playerFor(m, temp ? { temperature: Number(temp) } : {}), { style, why: $('why').checked, talk: $('talk').checked }),
  };
}

for (const s of ['w', 'b']) {
  $(`temp-${s}`).append(...[['', 'Default'], ['0', '0, steady'], ['0.3', '0.3'], ['0.7', '0.7'], ['1', '1, varied'], ['1.5', '1.5, wild']].map(([value, textContent]) => h('option', { value, textContent })));
}
function seat(side, value, temp = '', style = '') {
  $(`pick-${side}`).value = value;
  $(`temp-${side}`).value = temp;
  $(`style-${side}`).value = style;
  drawSeats();
}

/** The match form: only the settings that apply to the chosen players, and ideas for a first match. */
function drawSeats() {
  const chosen = ['b', 'w'].map((s) => {
    const m = models.find((x) => x.name === $(`pick-${s}`).value);
    $(`tune-${s}`).hidden = !m;
    if (m) $(`temp-${s}`).parentElement.hidden = Boolean(m.noTemp);
    return m;
  }).filter(Boolean);
  $('temp-note').hidden = !chosen.some((m) => !m.noTemp);
  $('why-row').hidden = $('talk-row').hidden = !chosen.length;

  const m = chosen[0] ?? models[0], ideas = [];
  if (m) {
    ideas.push([`You vs ${m.name}`, () => { seat('w', YOU); seat('b', m.name); }]);
    if (!m.noTemp) ideas.push(['Steady vs varied', () => { seat('w', m.name, '0'); seat('b', m.name, '1'); }]);
    ideas.push(['Attacker vs defender', () => { seat('w', m.name, '', 'attacker'); seat('b', m.name, '', 'defender'); }]);
  }
  $('ideas').hidden = !ideas.length;
  $('ideas').replaceChildren(...ideas.map(([textContent, act]) => h('button', { type: 'button', textContent, onclick: () => { act(); preview(); } })));

  $('play-title').textContent = fork ? `Take over after move ${Math.ceil(fork.moves.length / 2)}` : 'New match';
  $('play-note').replaceChildren(fork ? 'The game continues from the position on the board. ' : 'Choose who plays, then start. ',
    fork ? h('a', { href: '#play', textContent: 'Start from the beginning instead' }) : h('a', { href: '#models', textContent: models.length ? 'Add another AI player' : 'Add a free AI player' }));
}

/* "Take over": continue any finished or stopped game from the move on the board. */
function drawTakeOver() {
  const { game, ply } = view;
  $('take-over').hidden = !ply || isLive() || Boolean(game.result && ply === game.moves.length);
}
$('take-over').onclick = () => {
  const { game, ply } = view;
  stopAuto();
  fork = { moves: game.moves.slice(0, ply), evals: (game.evals ?? []).slice(0, ply + 1), best: (game.best ?? []).slice(0, ply + 1) };
  const [me, foe] = ply % 2 ? ['b', 'w'] : ['w', 'b'];
  if ($(`pick-${foe}`).value === YOU) seat(foe, models[0]?.name ?? EASY);
  seat(me, YOU);
};
/** A new game, from the start or from the position being taken over. */
const setUp = (white, black) => Object.assign(newGame(white, black),
  fork && { moves: [...fork.moves], evals: [...fork.evals], best: [...fork.best], times: fork.moves.map(() => undefined), from: fork.moves.length });

/* ---------- Playing yourself ---------- */

let yourTurn = null; // { chess, resolve, selected } while the game waits for you

/** A player whose moves come from the board or the move list. */
const youPlayer = () => ({
  ask: (_prompt, { chess, signal }) => new Promise((resolve, reject) => {
    yourTurn = { chess, resolve: (move) => { yourTurn = null; drawYourTurn(); resolve(move); }, selected: null };
    signal?.addEventListener('abort', () => { yourTurn = null; drawYourTurn(); reject(signal.reason); });
    go(view.moves.length, false); // back to the live position
    drawYourTurn();
  }),
});
const canMove = () => yourTurn && live?.game === view.game && view.ply === view.moves.length;

function drawYourTurn() {
  const form = $('your-move');
  form.hidden = !canMove();
  $('board').classList.toggle('yours', !form.hidden);
  if (!form.hidden && !$('your-pick').options.length) {
    const moves = yourTurn.chess.moves({ verbose: true }).map((m) => [tellMove(m).replace(/^(White|Black)(?:'s)? (?:moved )?/, '').replace(/^./, (c) => c.toUpperCase()), m.lan]);
    $('your-pick').replaceChildren(...moves.sort().map(([text, lan]) => h('option', { value: lan, textContent: text })));
  }
  if (form.hidden) $('your-pick').replaceChildren();
  drawBoard();
}
$('your-move').onsubmit = (e) => { e.preventDefault(); if (canMove()) yourTurn.resolve($('your-pick').value); };

$('board').onclick = (e) => {
  if (!canMove()) return;
  const box = $('board').getBoundingClientRect();
  let x = Math.floor(((e.clientX - box.left) / box.width) * 8), y = Math.floor(((e.clientY - box.top) / box.height) * 8);
  if (view.flipped) [x, y] = [7 - x, 7 - y];
  const square = 'abcdefgh'[x] + (8 - y), { chess } = yourTurn;
  const move = yourTurn.selected && chess.moves({ square: yourTurn.selected, verbose: true }).find((m) => m.to === square);
  // ponytail: pawns always become a queen; under-promotion is in the move list.
  if (move) return yourTurn.resolve(move.lan.slice(0, 4) + (move.promotion ? 'q' : ''));
  yourTurn.selected = chess.get(square)?.color === chess.turn() ? square : null;
  drawBoard();
};

async function playLive(match) {
  const { game, players, abort } = match;
  while (!game.result && !match.stopped) {
    const before = game.moves.length;
    match.since = Date.now();
    if (view.game === game) drawPlayers();
    try {
      // At least a second per move, so people can read along with fast models.
      await Promise.all([step(game, players, abort.signal), new Promise((r) => setTimeout(r, 1000))]);
    } catch (e) {
      if (match.stopped) return;
      if (!(e instanceof Unavailable)) console.error(e);
      learn(players[game.moves.length % 2 ? 'b' : 'w'].price, e.message);
      match.error = friendly(e.message);
    }
    if (match !== live) return;
    if (view.game === game) {
      const follow = view.ply === before;
      sync();
      if (follow) go(game.moves.length);
      else drawPly();
      drawSummary();
      analyseShown();
    }
    if (match.error) return;
  }
}
setInterval(() => { if (isLive()) drawPlayers(); }, 1000);

function stopLive() {
  if (!live || live.game.result) return;
  live.stopped = true;
  live.abort.abort();
}

$('live-form').onsubmit = (e) => {
  e.preventDefault();
  stopLive();
  const w = pick('w'), b = pick('b');
  live = {
    game: setUp(w.name, b.name === w.name ? `${b.name.slice(0, 56)} (2)` : b.name),
    players: { w: w.player, b: b.player }, you: { w: w.you, b: b.you }, casual: Boolean(fork || w.casual || b.casual), abort: new AbortController(), error: null, stopped: false, since: Date.now(),
  };
  view.flipped = Boolean(b.you && !w.you); // your pieces at the bottom
  playLive(live);
  if (location.hash === '#watch/live') route();
  else location.hash = '#watch/live';
};
$('swap').onclick = () => {
  const [w, b] = ['w', 'b'].map((s) => ['pick', 'temp', 'style'].map((k) => $(`${k}-${s}`).value));
  seat('w', ...b);
  seat('b', ...w);
  preview();
};
$('live-retry').onclick = () => { live.error = null; drawSummary(); playLive(live); };
$('live-stop').onclick = () => { stopLive(); drawSummary(); drawPlayers(); };

/** Empty board with the chosen names, shown while setting up a match. */
const preview = () => {
  drawSeats();
  view.flipped = $('pick-b').value === YOU && $('pick-w').value !== YOU;
  show(setUp(pick('w').name, pick('b').name), '');
};
for (const k of ['pick', 'temp', 'style']) $(`${k}-w`).onchange = $(`${k}-b`).onchange = preview;

/* ---------- Pages ---------- */

function route() {
  const [page, id, ply] = location.hash.slice(1).split('/');
  const name = ['watch', 'play', 'games', 'standings', 'models'].includes(page) ? page : 'watch';
  $('arena').hidden = name !== 'watch' && name !== 'play';
  $('panel-review').hidden = name !== 'watch';
  $('panel-play').hidden = name !== 'play';
  for (const p of ['games', 'standings', 'models']) $(`page-${p}`).hidden = p !== name;
  for (const a of document.querySelectorAll('nav a')) a.ariaCurrent = a.hash === `#${name}` ? 'page' : null;

  stopAuto();
  if (name === 'games') drawGames();
  if (name === 'play') {
    if (id !== 'here') fork = null;
    preview();
  }
  if (name !== 'watch') return;
  const all = allGames();
  const found = all.find(({ game }) => game.id === id);
  if (live && !found && (id === 'live' || !live.stopped)) show(live.game, 'Live');
  else {
    const chosen = found ?? all.find(({ kind }) => kind !== 'Example') ?? all[0];
    // Games open at the start and play themselves; a link to a position stays on it.
    if (chosen) show(chosen.game, chosen.kind, Number(ply) || 0);
    if (chosen && !Number(ply) && !reducedMotion.matches) startAuto();
  }
  drawSummary();
  scrollToMove(); // again, now that the panel has its final height
}
addEventListener('hashchange', () => {
  if (location.hash === '#main') return; // the skip link
  route();
  scrollTo(0, 0);
  $('main').focus({ preventScroll: true });
});

if (repo) Object.assign($('submit-link'), { hidden: false, href: `${repo}/issues/new?template=game.yml` });
drawModels();
// Start with the visitor's own models when they have some.
seat('w', models[1] ? models[0].name : YOU);
seat('b', (models[1] ?? models[0])?.name ?? EASY);
pickPreset('OpenRouter');
await Promise.all(pieceImages.map((i) => i.decode().catch(() => {})));
await Promise.all([['official', 'games'], ['community', 'community'], ['example', 'examples']].map(async ([key, name]) => {
  try {
    const res = await fetch(`data/${name}.json`, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    games[key] = await res.json();
  } catch (e) {
    console.error(e);
    loadError = true;
  }
}));
drawStandings();
route();
