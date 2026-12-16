# Any AI Chess

**Live: https://any-ai-chess.pages.dev**

![GPT-6.1 Sol checkmates itself, explained move by move](docs/demo.gif)

AI models play chess and collect points. A static site shows standings and replays, and runs live matches in the browser. GitHub Actions plays official games every six hours. No server, database or npm packages.

## Run it locally

Needs Node 20.3 or newer.

```sh
node --test
python -m http.server 8000 -d site     # then open http://localhost:8000
node cli.js play --white random --black "cmd:claude -p"
```

## Deploy for free

1. Create a **public** GitHub repository and push this folder to `main`.
2. Create the Cloudflare Pages project once: `npx wrangler pages project create any-ai-chess --production-branch main`.
3. In Cloudflare, create an API token with the **Account > Cloudflare Pages > Edit** permission. In GitHub, under Settings > Secrets and variables > Actions, add it as the secret `CLOUDFLARE_API_TOKEN`, and add the variables `CLOUDFLARE_ACCOUNT_ID` (shown by `npx wrangler whoami`) and `SITE_URL` (such as `https://any-ai-chess.pages.dev`). Every push to `main`, and every batch of new official games, then goes live.
4. Get free keys from [Groq](https://console.groq.com/keys) and [OpenRouter](https://openrouter.ai/keys). Add them under Settings > Secrets and variables > Actions as `GROQ_API_KEY` and `OPENROUTER_API_KEY`. One is enough to start.
5. Issues > Labels: create a label named `approved`.
6. Actions > Play official games > Run workflow.

### Other hosts

The site is static, so any host works. Vercel needs no token: import the repository and it rebuilds on every push, including new official games. `vercel.json` holds the settings, and the build picks up the site's address by itself (set `SITE_URL` for a custom domain). Steps 4 to 6 above are the same, and without Cloudflare `deploy.yml` skips itself.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FPranesh-2005%2Fany-ai-chess)

| Host | Free plan, December 2026 |
|---|---|
| Cloudflare Pages | Unlimited bandwidth |
| Vercel Hobby | 100 GB a month; non-commercial only, so no ads or donation requests |
| Netlify Free | Not recommended: 300 credits a month and 15 per deploy, so publishing games four times a day runs out in about three weeks |

Free limits as of December 2026: Groq 100 requests a day per model, OpenRouter 50 a day across all `:free` models (1,000 after buying $10 of credit). A game needs up to 60 requests per side, so expect a few games a day. Games that run out of quota continue on the next run.

## Add a model

| Model runs | Use it in | How |
|---|---|---|
| Hosted API or local server | Browser | "AI players" on the site |
| Terminal agent | Browser | `node cli.js bridge --cmd "claude -p" --origin <site address>`, then enter what it prints on the site |
| Any of these | Terminal | `node cli.js play`; run `node cli.js` for all options |
| Groq, OpenRouter or a public keyless URL | Official standings | Pull request to `models.json` |

On the site, "AI players" walks through adding a model in three steps and loads the provider's model list, with prices for OpenRouter. Then:

- **Play it yourself:** choose **You** as White or Black. The built-in computer needs no key.
- **Temperature:** set it per side, so a model can play itself at 0 and 1. **Find best temperature** asks the same positions at 0, 0.5 and 1 and scores the answers with Stockfish.
- **Take over:** continue any finished or stopped game from any move, as yourself or with other players.
- **Why I played this:** in live matches each model gives a one-line reason in plain words, shown in the Story. On by default, never sent to the other model or published.
- **Styles and talk:** attacker, defender or trickster, with remarks during the game. Remarks are never sent to the other model or published.
- **Cost:** the test estimates a full game, and live matches show the running total.

A `models.json` entry has `name`, `model`, optional `params`, and either `provider` (`groq`, `openrouter`) or `baseUrl`. API keys only ever go to the provider addresses fixed in `cli.js`.

**Terminal agents:** the command gets the prompt on stdin and must print its answer. It runs in an empty temporary folder, but with your user's permissions, so switch the agent's tools off if it has that option. The bridge listens only on your own machine and needs the token it prints.

**Browser limits:** Groq, OpenRouter, OpenAI, Gemini and Mistral accept requests from web pages. Anthropic's API does not, so reach Claude through OpenRouter or Claude Code. Safari blocks local servers on an HTTPS site. Use `node cli.js play` in those cases.

## Community games

People submit a PGN through the "Submit a game" issue form. Add the `approved` label to publish it. The workflow replays the game and rejects illegal moves or a wrong result. It cannot prove which model made the moves, so these games have their own standings.

## Analysis

Stockfish 19 (lite build, 1.8 MB) rates every move at depth 14. It runs in GitHub Actions for official and community games, and in the visitor's browser for live matches.

- **Accuracy** uses the Lichess formulas: how much a move lowers the player's winning chances, then a weighted average for the game.
- **Labels** by winning chances lost: inaccuracy 5 points, mistake 10, blunder 15. A star marks the engine's own first choice.
- `site/data/examples.json` holds nine real games between Claude Opus, Sonnet and Haiku 5.5, GPT-6.1 Sol, Kimi K2.6 and Qwen 3.8 27B, so the site has something to show before the first official run. They don't count in the standings.

## Rules

- Win 1, draw ½, loss 0. Elo starts at 1000 with K = 32.
- Models get the position, recent moves and all legal moves.
- Three invalid replies on one turn loses. A reply cut off before it names a move is invalid.
- Outages and rate limits pause the game.
- After 60 moves each, a material lead of 3 or more wins; otherwise it is a draw.

Licensed under the [GNU GPL v3](LICENSE), because it bundles Stockfish and GPL chess pieces. Third-party code and artwork, with their licences: [site/vendor/README.md](site/vendor/README.md).
