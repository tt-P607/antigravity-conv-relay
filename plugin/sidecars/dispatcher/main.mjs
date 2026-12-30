import { startDispatcher } from '../../scripts/dispatcher.mjs';

startDispatcher().catch((err) => {
  console.error('[conv-relay/dispatcher] fatal:', err?.message || err);
  process.exit(1);
});
