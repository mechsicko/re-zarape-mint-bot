# re:zarape mint alerts

Posts every new re:zarape mint to `#zarapes-market-talk` in the mechsicko Discord.
Each post carries that zarape's own art (rendered from its onchain SVG) and its stats:
who it was woven for, the hour and weekday in Mexico City, sky and moon day, tier
(with how many of that tier exist so far), style, center, thread, fringe, film, grain,
age, its special traits, the collector's zarape count, price and links.

Sales are posted separately by Vulcan's sales bot.

## Setup

1. Add a repository secret named `DISCORD_WEBHOOK_URL` (Settings → Secrets and variables
   → Actions → New repository secret) and paste the webhook URL from the
   `#zarapes-market-talk` channel's Integrations → Webhooks page.
2. Optional: add `BASE_RPC_URL` if you want your own Base RPC instead of the free public one.
3. Go to Actions → **re:zarape mint alerts** → Run workflow, put `5` in *test_token_id*
   and leave *send_test* off. Download the `zarape-preview` artifact to check the image.
   Run it again with *send_test* on to see a real post in Discord.

After that it checks for new mints about every 5 minutes on its own. The first scheduled
run starts from the current block, so the zarapes that already exist are never re-posted.

## Notes

- Keep the repo public: Actions minutes are free for public repos. A 5-minute schedule
  would use up the free private-repo allowance.
- GitHub pauses schedules after 60 days without repo activity; the workflow re-enables
  itself once a week to prevent that.
- State (last block checked, tier counts) lives in the Actions cache, not in the repo.
