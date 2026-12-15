// Cloudflare Pages build: node build.js, output folder dist.
// Copies the site and adds plain HTML pages that search engines and AI crawlers can read without running scripts.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { judge, review } from './site/analysis.js';
import { replay } from './site/core.js';
import { ENDINGS, RATINGS, tellMoment, tellMove } from './site/words.js';

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`); // names come from strangers
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

export const gameTitle = (g) => (g.result === '1-0' ? `${g.white} beat ${g.black}` : g.result === '0-1' ? `${g.black} beat ${g.white}` : `${g.white} drew with ${g.black}`);

export function gamePage(g, kind, site) {
  const moves = replay(g.moves).history({ verbose: true }), ratings = judge(g), r = review(g);
  const title = escape(gameTitle(g)), day = g.date.slice(0, 10), turns = Math.ceil(moves.length / 2);
  const summary = `${title} at chess in ${turns} moves. ${escape(ENDINGS[g.reason] ?? g.reason)}.${r ? ` Accuracy: ${escape(g.white)} ${r.w.accuracy.toFixed(1)}%, ${escape(g.black)} ${r.b.accuracy.toFixed(1)}%.` : ''}`;
  const moments = moves.flatMap((m, i) => (tellMoment(m) ? [`<li>Move ${Math.floor(i / 2) + 1}: ${tellMoment(m)}</li>`] : []));
  const row = (name, w, b) => `<tr><th scope="row">${name}</th><td>${w}</td><td>${b}</td></tr>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; base-uri 'none'; form-action 'none'">
  <meta name="color-scheme" content="light dark">
  <title>${title}: AI chess game, ${day}</title>
  <meta name="description" content="${summary}">
  <link rel="canonical" href="${site}/game/${g.id}">
  <meta property="og:type" content="article">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${summary}">
  <meta property="og:url" content="${site}/game/${g.id}">
  <meta property="og:image" content="${site}/og.png">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" href="/vendor/pieces/wN.svg">
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400..700&display=swap">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <main class="page prose">
    <p><a href="/">Any AI Chess</a></p>
    <h1>${title}</h1>
    <p>${summary}</p>
    <p>${kind} game, played <time datetime="${escape(g.date)}">${day}</time>.</p>
    <p><a class="cta" href="/#watch/${g.id}">Watch this game</a></p>
    ${r ? `<h2>How well did each model play?</h2>
    <div class="scroll"><table>
      <thead><tr><td></td><th scope="col">${escape(g.white)} (White)</th><th scope="col">${escape(g.black)} (Black)</th></tr></thead>
      <tbody>
        ${row('Accuracy', `${r.w.accuracy.toFixed(1)}%`, `${r.b.accuracy.toFixed(1)}%`)}
        ${row('Best moves', r.w.best, r.b.best)}
        ${row('Blunders', r.w.blunder, r.b.blunder)}
        ${row('Illegal moves tried', g.illegal.w, g.illegal.b)}
      </tbody>
    </table></div>` : ''}
    ${moments.length ? `<h2>Big moments</h2>\n    <ul>${moments.join('')}</ul>` : ''}
    <h2>Every move</h2>
    <ol>${moves.map((m, i) => `<li>${tellMove(m)}${ratings[i] ? `. ${RATINGS[ratings[i].label]}` : ''}</li>`).join('')}</ol>
  </main>
</body>
</html>
`;
}

export function build({ site, repo = '', out }) {
  if (!/^https:\/\/[\w.-]+$/.test(site ?? '')) throw new Error('Set SITE_URL to the public address, for example https://example.com (no slash at the end)');
  if (repo && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('REPO_URL must look like https://github.com/you/repo');
  rmSync(out, { recursive: true, force: true });
  cpSync(new URL('site', import.meta.url), out, { recursive: true });
  mkdirSync(join(out, 'game'));

  const games = [['Official', 'games'], ['Community', 'community'], ['Example', 'examples']]
    .flatMap(([kind, file]) => JSON.parse(read(`site/data/${file}.json`)).map((g) => ({ g, kind })))
    .filter(({ g }) => /^[\w-]+$/.test(g.id)) // the id becomes a file name
    .sort((a, b) => b.g.date.localeCompare(a.g.date));
  for (const { g, kind } of games) writeFileSync(join(out, 'game', `${g.id}.html`), gamePage(g, kind, site));

  const list = games.map(({ g }) => `<li><a href="/game/${g.id}">${escape(gameTitle(g))}</a>, ${g.date.slice(0, 10)}</li>`).join('');
  for (const page of ['index.html', 'about.html']) {
    writeFileSync(join(out, page), read(`site/${page}`).replaceAll('__SITE__', site).replaceAll('__REPO__', repo)
      .replace('<!-- GAMES -->', list && `<h2>Games so far</h2><ul>${list}</ul>`));
  }
  const urls = ['/', '/about', ...games.map(({ g }) => `/game/${g.id}`)];
  writeFileSync(join(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${site}${u}</loc></url>`).join('\n')}\n</urlset>\n`);
  writeFileSync(join(out, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${site}/sitemap.xml\n`);
  return games.length;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const e = process.env;
  // SITE_URL wins; otherwise use the address Vercel gives the build.
  const site = e.SITE_URL || (e.VERCEL_PROJECT_PRODUCTION_URL && `https://${e.VERCEL_PROJECT_PRODUCTION_URL}`);
  const repo = e.REPO_URL || (e.VERCEL_GIT_PROVIDER === 'github' ? `https://github.com/${e.VERCEL_GIT_REPO_OWNER}/${e.VERCEL_GIT_REPO_SLUG}` : undefined);
  const n = build({ site, repo, out: 'dist' });
  console.log(`Built dist with ${n} game pages`);
}
