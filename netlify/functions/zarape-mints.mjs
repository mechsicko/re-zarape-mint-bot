// Runs every minute on Netlify: checks Base for new re:zarape mints and posts each one
// to Discord. Progress (last block checked, tier counts) is kept in Netlify Blobs.
import { getStore } from '@netlify/blobs';
import { watchMode, useStateStore } from '../../mint-alert.mjs';

// The first run picks up right after re:zarape #6, the last mint posted by hand.
const START_BLOCK = 67152382;
// Scheduled functions get 30 seconds; 12 zarapes (renders) fit comfortably, the rest go next minute.
// A batch mint becomes one post per 4 zarapes, so this is up to 3 batch posts a minute.
const MAX_ZARAPES_PER_RUN = 12;

export default async () => {
  if (!Netlify.env.get('DISCORD_WEBHOOK_URL')) {
    console.warn('DISCORD_WEBHOOK_URL is not set for this project yet; skipping.');
    return;
  }
  const store = getStore({ name: 'zarape-mint-bot', consistency: 'strong' });
  useStateStore({
    load: () => store.get('state', { type: 'json' }),
    save: (state) => store.setJSON('state', state),
  });
  await watchMode({ startBlock: START_BLOCK, maxZarapes: MAX_ZARAPES_PER_RUN });
};

export const config = {
  schedule: '* * * * *', // every minute (UTC; timezone doesn't matter here)
};
