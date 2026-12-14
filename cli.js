#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Unavailable, fromPgn, httpPlayer, newGame, randomPlayer, record, replay, step, toPgn } from './site/core.js';
import { createAnalyst } from './site/analysis.js';

// Keys are bound to these URLs here, so editing models.json can never send a key elsewhere.
const PROVIDERS = {
  groq: { baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY' },
};

const file = (p) => new URL(p, import.meta.url);
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
// One entry per line keeps git diffs small.
const writeList = (p, list) => writeFileSync(p, list.length ? `[\n${list.map((x) => JSON.stringify(x)).join(',\n')}\n]\n` : '[]\n');
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
}

/** Terminal agent: prompt on stdin, reply on stdout. The command comes only from the person running this CLI. */
export function commandPlayer(cmd, timeout = 290_000) {
  const cwd = mkdtempSync(join(tmpdir(), 'chess-arena-'));
  return {
    ask: (prompt, { signal } = {}) => new Promise((resolve, reject) => {
      const child = spawn(cmd, { shell: true, cwd, detached: process.platform !== 'win32', windowsHide: true });
      let out = '', err = '', failure = null;
      const stop = (why) => { if (!failure) { failure = new Unavailable(why); killTree(child); } };
      const timer = setTimeout(() => stop('Agent timed out'), timeout);
      const onAbort = () => stop('Cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.setEncoding('utf8').on('data', (d) => { out += d; if (out.length > 1e6) stop('Agent printed too much'); });
      child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-500); });
      child.stdin.on('error', () => {}); // agent exited without reading the prompt
      child.on('error', (e) => { failure = new Unavailable(e.message); });
      child.on('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (failure || code) reject(failure ?? new Unavailable(`Agent exited with code ${code}: ${err.trim() || out.trim().slice(-500)}`));
        else resolve(out);
      });
      child.stdin.end(prompt);
    }),
  };
}

/** Evaluates every position of a game with the bundled Stockfish. Returns { evals, best }. */
export async function analyse(moves) {
  const child = spawn(process.execPath, [fileURLToPath(file('site/vendor/stockfish/stockfish-19-lite-single.js'))], { stdio: ['pipe', 'pipe', 'ignore'] });
  const died = new Promise((_, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`Stockfish stopped (code ${code})`)));
  });
  died.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  const analyst = createAnalyst({ send: (cmd) => child.stdin.write(`${cmd}\n`), listen: (fn) => lines.on('line', fn) });
  const evals = [], best = [];
  try {
    for (let i = 0; i <= moves.length; i++) {
      const r = await Promise.race([analyst.evaluate(moves.slice(0, i)), died]);
      evals.push(r.cp);
      best.push(r.best);
    }
  } finally {
    child.kill();
  }
  return { evals, best };
}

/** Player for a models.json entry, or null when its API key is not set. */
function officialPlayer(m) {
  if (m.provider === 'random') return randomPlayer();
  if (!m.provider) return httpPlayer({ baseUrl: m.baseUrl, model: m.model, params: m.params }); // keyless public server
  const p = PROVIDERS[m.provider];
  if (!p) throw new Error(`Unknown provider "${m.provider}" for ${m.name}`);
  const key = process.env[p.keyEnv];
  return key ? httpPlayer({ baseUrl: p.baseUrl, key, model: m.model, params: m.params }) : null;
}

/** One step, waiting out short rate limits. Throws Unavailable when the model is out for now. */
async function patientStep(game, players, deadline = Infinity) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step(game, players);
    } catch (e) {
      const wait = e.retryAfter ?? 15 * attempt;
      if (!(e instanceof Unavailable) || attempt > 3 || wait > 90 || Date.now() + wait * 1000 > deadline) throw e;
      console.log(`  waiting ${Math.ceil(wait)}s: ${e.message.slice(0, 160)}`);
      await sleep(wait + 1);
    }
  }
}

/** Least-played pairing among available models that are not already mid-game together. */
export function nextPairing(names, finished, active) {
  const same = (g, a, b) => (g.white === a && g.black === b) || (g.white === b && g.black === a);
  const load = (n) => finished.filter((g) => g.white === n || g.black === n).length;
  let best = null;
  names.forEach((a, i) => names.slice(i + 1).forEach((b) => {
    if (active.some((g) => same(g, a, b))) return;
    const met = finished.filter((g) => same(g, a, b));
    const rank = met.length * 1e6 + load(a) + load(b) + Math.random();
    if (best && best.rank <= rank) return;
    const lead = met.filter((g) => g.white === a).length * 2 - met.length;
    best = { rank, pair: lead > 0 || (lead === 0 && Math.random() < 0.5) ? [b, a] : [a, b] };
  }));
  return best?.pair ?? null;
}

export async function run({ minutes, players, finished, active, save, analyse = async () => ({}), log = console.log }) {
  const deadline = Date.now() + minutes * 60_000;
  const out = new Set(); // unavailable for the rest of this run
  while (Date.now() < deadline) {
    const ready = [...players.keys()].filter((n) => !out.has(n));
    let game = active.filter((g) => ready.includes(g.white) && ready.includes(g.black))
      .sort((a, b) => b.moves.length - a.moves.length)[0];
    if (!game) {
      const pair = nextPairing(ready, finished, active);
      if (!pair) break;
      game = newGame(...pair);
      active.push(game);
    }
    log(`${game.white} vs ${game.black} (ply ${game.moves.length})`);
    const seats = { w: players.get(game.white), b: players.get(game.black) };
    while (!game.result && Date.now() < deadline) {
      try {
        await patientStep(game, seats, deadline);
      } catch (e) {
        if (!(e instanceof Unavailable)) throw e;
        const name = game.moves.length % 2 ? game.black : game.white;
        log(`  ${name} unavailable: ${e.message}`);
        out.add(name);
        break;
      } finally {
        save();
      }
    }
    if (game.result) {
      active.splice(active.indexOf(game), 1);
      const entry = record(game);
      finished.push(entry);
      save(); // the result is safe even if the analysis fails
      log(`  ${game.result} ${game.reason}`);
      try {
        Object.assign(entry, await analyse(game.moves));
        save();
      } catch (e) {
        log(`  analysis failed: ${e.message}`); // the site analyses it in the browser instead
      }
    }
  }
}

async function runCommand({ minutes = '50' }) {
  const gamesPath = file('site/data/games.json'), activePath = file('data/active.json');
  const finished = readJson(gamesPath);
  const players = new Map();
  const models = readJson(file('models.json'));
  for (const m of models) {
    const p = officialPlayer(m);
    if (p) players.set(m.name, p);
    else console.log(`Skipping ${m.name}: no API key`);
  }
  if (players.size < 2) throw new Error('Need at least two models. Set GROQ_API_KEY or OPENROUTER_API_KEY.');
  // Drop paused games whose model was removed from models.json.
  const active = readJson(activePath).filter((g) => [g.white, g.black].every((n) => models.some((m) => m.name === n)));
  const save = () => { writeList(gamesPath, finished); writeList(activePath, active); };
  await run({ minutes: Number(minutes), players, finished, active, save, analyse });
}

function localPlayer(spec, side) {
  if (!spec) throw new Error(`Missing --${side}`);
  if (spec === 'random') return { name: 'Random mover', ...randomPlayer() };
  if (spec.startsWith('cmd:')) return { name: spec.slice(4), ...commandPlayer(spec.slice(4)) };
  if (/^https?:\/\//.test(spec)) {
    const cut = spec.indexOf('#');
    if (cut < 0) throw new Error('Use "<base url>#<model>", e.g. "http://localhost:11434/v1#llama3"');
    const model = spec.slice(cut + 1);
    return { name: model, ...httpPlayer({ baseUrl: spec.slice(0, cut), model, key: process.env[`ARENA_KEY_${side.toUpperCase()}`] }) };
  }
  const m = readJson(file('models.json')).find((x) => x.name === spec);
  if (!m) throw new Error(`"${spec}" is not random, cmd:..., a URL, or a name in models.json`);
  const p = officialPlayer(m);
  if (!p) throw new Error(`${spec} needs ${PROVIDERS[m.provider].keyEnv} to be set`);
  return { name: m.name, ...p };
}

async function play(o) {
  const w = localPlayer(o.white, 'white'), b = localPlayer(o.black, 'black');
  const whiteName = o['white-name'] ?? w.name;
  const blackName = o['black-name'] ?? (b.name === whiteName ? `${b.name} (2)` : b.name);
  const game = o.resume ? readJson(o.resume) : newGame(whiteName, blackName);
  console.log(`${game.white} (White) vs ${game.black} (Black)`);
  mkdirSync('games', { recursive: true });
  const path = join('games', game.id);
  while (!game.result) {
    const before = game.moves.length;
    try {
      await patientStep(game, { w, b });
    } catch (e) {
      writeFileSync(`${path}.json`, JSON.stringify(game));
      throw new Error(`${e.message}\nGame paused. Run the same command with --resume "${path}.json" to continue.`);
    }
    if (game.moves.length > before) {
      console.log(`${Math.floor(before / 2) + 1}${before % 2 ? '...' : '.'} ${replay(game.moves).history().pop()}`);
    } else console.log(`  illegal reply ${game.strikes}/3: ${JSON.stringify(game.lastBad)}`);
  }
  writeFileSync(`${path}.pgn`, toPgn(game));
  console.log(`\n${game.result} (${game.reason})\nSaved ${path}.pgn`);
}

/** Lets the web page play against a terminal agent on this machine. */
export function bridgeServer({ player, token, origin }) {
  const expected = Buffer.from(`Bearer ${token}`);
  return createServer((req, res) => {
    const send = (code, body) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    const fail = (code, message) => send(code, { error: { message } });
    if (req.headers.origin && req.headers.origin !== origin) return fail(403, 'Origin not allowed');
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      return res.writeHead(204, {
        'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'authorization, content-type',
        'Access-Control-Allow-Private-Network': 'true',
      }).end();
    }
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return fail(401, 'Bad token');
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return fail(404, 'Not found');
    let raw = '';
    req.setEncoding('utf8').on('data', (d) => { raw += d; if (raw.length > 64_000) req.destroy(); });
    req.on('end', async () => {
      let prompt;
      try { prompt = JSON.parse(raw).messages.map((m) => String(m.content)).join('\n\n'); } catch { return fail(400, 'Bad request'); }
      const gone = new AbortController();
      res.on('close', () => gone.abort());
      try {
        const content = await player.ask(prompt, { signal: gone.signal });
        send(200, { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });
      } catch (e) {
        if (!res.destroyed) fail(502, e.message);
      }
    });
  });
}

function bridge({ cmd, port = '8765', origin = 'http://localhost:8000' }) {
  if (!cmd) throw new Error('Missing --cmd, e.g. --cmd "claude -p"');
  const token = randomBytes(24).toString('hex');
  const server = bridgeServer({ player: commandPlayer(cmd), token, origin });
  server.on('error', (e) => { console.error(e.message); process.exit(1); });
  server.listen(Number(port), '127.0.0.1', () => console.log(
    `Bridge running "${cmd}" for ${origin}\n\n  Base URL  http://127.0.0.1:${port}/v1\n  Model     agent\n  API key   ${token}\n\nPaste these into "Add a model" on the site. Ctrl+C to stop.`));
}

/** Runs in GitHub Actions on an approved issue. Everything in the issue is untrusted. */
export function submission(issue, existing) {
  const body = String(issue.body ?? '').replace(/\r/g, '');
  const pgn = body.match(/```[^\n]*\n([\s\S]*?)```/)?.[1] ?? body;
  const game = { ...record(fromPgn(pgn.trim())), id: `issue-${issue.number}` };
  if (existing.some((g) => g.id !== game.id && g.white === game.white && g.black === game.black && g.moves.join() === game.moves.join())) {
    throw new Error('This game was already submitted');
  }
  return [...existing.filter((g) => g.id !== game.id), game];
}

async function submit() {
  const path = file('site/data/community.json');
  const list = submission(readJson(process.env.GITHUB_EVENT_PATH).issue, readJson(path));
  const game = list.at(-1);
  Object.assign(game, await analyse(game.moves));
  writeList(path, list);
  console.log('Game accepted.');
}

const HELP = `Usage:
  node cli.js play --white <player> --black <player> [--white-name X] [--black-name Y] [--resume file]
  node cli.js bridge --cmd "<command>" [--origin https://your-site.pages.dev] [--port 8765]
  node cli.js run [--minutes 50]      official games from models.json
  node cli.js submit                  used by GitHub Actions

Players:
  random                              picks any legal move
  "cmd:claude -p"                     terminal agent: prompt on stdin, reply on stdout
  "http://localhost:11434/v1#llama3"  any OpenAI-compatible server
  "GPT-OSS 120B"                      a name from models.json
API keys for URL players: ARENA_KEY_WHITE and ARENA_KEY_BLACK environment variables.`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = { run: runCommand, play, bridge, submit }[process.argv[2]];
  try {
    if (!command) {
      console.log(HELP);
      process.exitCode = process.argv[2] ? 1 : 0;
    } else {
      const names = ['white', 'black', 'white-name', 'black-name', 'resume', 'cmd', 'origin', 'port', 'minutes'];
      const options = Object.fromEntries(names.map((n) => [n, { type: 'string' }]));
      await command(parseArgs({ args: process.argv.slice(3), options }).values);
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
