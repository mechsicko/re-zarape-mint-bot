# re:zarape mint alerts

Posts every new re:zarape mint to `#zarapes-market-talk` in the mechsicko Discord.
Each post carries that zarape's own art (rendered from its onchain SVG) and its stats:
who it was woven for, the hour and weekday in Mexico City, sky and moon day, tier
(with how many of that tier exist so far), style, center, thread, fringe, film, grain,
age, its special traits, the collector's zarape count, price and links.

When someone mints several zarapes in one transaction, they get one batch post instead:
"3 re:zarapes just got woven", who wove them, the total paid, each zarape's tier, look and
traits, and their art as a grid. Batches bigger than 4 continue in follow-up posts (2/3, 3/3).

Sales are posted separately by Vulcan's sales bot.

## How it runs

- **Live alerts:** a Netlify scheduled function (`netlify/functions/zarape-mints.mjs`) checks
  Base every minute. It needs a `DISCORD_WEBHOOK_URL` environment variable on the Netlify
  project (scope: Functions). Its progress (last block checked, tier counts) lives in
  Netlify Blobs. The first run starts right after re:zarape #6.
- **Manual tools (GitHub Actions → re:zarape mint tools → Run workflow):**
  - `test_token_id`: preview a zarape, or several like `3,4,5` to preview a batch post
    (download the `zarape-preview` artifact); tick
    *send_test* to also post it to Discord with a "test preview" footer.
  - `repost_token_id`: post a mint the bot missed, exactly like a live post. If that token
    was part of a batch, the whole batch is posted.
  These use the `DISCORD_WEBHOOK_URL` repository secret.
