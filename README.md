# re:zarape mint alerts

Posts every new re:zarape mint to `#zarapes-market-talk` in the mechsicko Discord.
Each post carries that zarape's own art (rendered from its onchain SVG) and its stats:
who it was woven for, the hour and weekday in Mexico City, sky and moon day, tier
(with how many of that tier exist so far), style, center, thread, fringe, film, grain,
age, its special traits, the collector's zarape count, price and links.

Sales are posted separately by Vulcan's sales bot.

## How it runs

- **Live alerts:** a Netlify scheduled function (`netlify/functions/zarape-mints.mjs`) checks
  Base every minute. It needs a `DISCORD_WEBHOOK_URL` environment variable on the Netlify
  project (scope: Functions). Its progress (last block checked, tier counts) lives in
  Netlify Blobs. The first run starts right after re:zarape #6.
- **Manual tools (GitHub Actions → re:zarape mint tools → Run workflow):**
  - `test_token_id`: preview a zarape (download the `zarape-preview` artifact); tick
    *send_test* to also post it to Discord with a "test preview" footer.
  - `repost_token_id`: post a mint the bot missed, exactly like a live post.
  These use the `DISCORD_WEBHOOK_URL` repository secret.
