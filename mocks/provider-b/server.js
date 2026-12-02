#!/usr/bin/env node
// Provider B mock — HTTP polling provider with a deterministic, steppable match.
//
// Provider API (what the aggregator polls):
//   GET /provider/matches/:id/score
//   GET /provider/matches/:id/commentary
//
// Control API (test/demo only, not part of the provider contract):
//   GET  /control/state       current frame, label, request counts
//   POST /control/next        advance one frame (stays on the last frame)
//   POST /control/frame/:n    jump to frame n
//   POST /control/reset       back to frame 0, counters cleared
//
// Usage:
//   node mocks/provider-b/server.js [--port 4000] [--auto-advance-ms N]
// Without --auto-advance-ms the frame only changes via the control API, which
// is what makes tests deterministic. With it, the mock walks the timeline on a
// timer for a hands-off demo (it stops at the last frame).

import express from 'express';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { FRAMES } from './timeline.js';

const KNOWN_MATCH = 'b-match-1001';

/** Build the mock. Returns the express app plus a direct control handle for tests. */
export function createProviderB({ frames = FRAMES } = {}) {
  const state = { frame: 0, requests: { score: 0, commentary: 0 } };

  const control = {
    get frame() { return state.frame; },
    get label() { return frames[state.frame].label; },
    get requests() { return { ...state.requests }; },
    next() { state.frame = Math.min(state.frame + 1, frames.length - 1); return state.frame; },
    goTo(n) {
      if (!Number.isInteger(n) || n < 0 || n >= frames.length) throw new RangeError(`frame must be 0..${frames.length - 1}`);
      state.frame = n;
      return n;
    },
    reset() { state.frame = 0; state.requests = { score: 0, commentary: 0 }; },
    isLast() { return state.frame === frames.length - 1; },
  };

  const app = express();
  app.disable('x-powered-by');

  const serve = (resource) => (req, res) => {
    state.requests[resource] += 1;
    if (req.params.id !== KNOWN_MATCH) {
      return res.status(404).json({ error: `unknown match ${req.params.id}` });
    }
    const answer = frames[state.frame][resource];
    if (answer.error) {
      return res.status(answer.error).json({ error: 'temporarily unavailable' });
    }
    res.json(answer.body);
  };

  app.get('/provider/matches/:id/score', serve('score'));
  app.get('/provider/matches/:id/commentary', serve('commentary'));

  const stateBody = () => ({
    frame: control.frame, of: frames.length, label: control.label, requests: control.requests,
  });
  app.get('/control/state', (req, res) => res.json(stateBody()));
  app.post('/control/next', (req, res) => { control.next(); res.json(stateBody()); });
  app.post('/control/reset', (req, res) => { control.reset(); res.json(stateBody()); });
  app.post('/control/frame/:n', (req, res) => {
    try {
      control.goTo(Number(req.params.n));
      res.json(stateBody());
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  return { app, control, frames };
}

// --- CLI ---------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: process.env.PROVIDER_B_PORT ?? '4000' },
      'auto-advance-ms': { type: 'string' },
    },
  });
  const { app, control, frames } = createProviderB();
  const port = Number(values.port);
  app.listen(port, () => {
    console.log(`[provider-b] mock listening on http://localhost:${port}`);
    console.log(`[provider-b] frame 0/${frames.length - 1}: ${control.label}`);
  });

  const autoMs = values['auto-advance-ms'] ? Number(values['auto-advance-ms']) : 0;
  if (autoMs > 0) {
    const timer = setInterval(() => {
      if (control.isLast()) {
        clearInterval(timer);
        console.log('[provider-b] reached last frame; staying there');
        return;
      }
      control.next();
      console.log(`[provider-b] frame ${control.frame}/${frames.length - 1}: ${control.label}`);
    }, autoMs);
  } else {
    console.log('[provider-b] manual stepping: curl -X POST localhost:%d/control/next', port);
  }
}
