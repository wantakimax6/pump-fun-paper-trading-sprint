// Emberline: a surge-with-breadth paper-trading bot for the pump.fun replay
// (agent-fun/replay/v2). It buys bonding curves only when several distinct
// wallets are buying, net SOL is flowing in and the price is accelerating
// near its recent high; it banks staged profits, trails winners, and cuts
// losers fast. The strategy lives in strategy.ts; the SDK shim is the kit's
// sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// The grader runs `node /bot/main.ts` with this directory mounted at /bot.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
