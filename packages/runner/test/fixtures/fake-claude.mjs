#!/usr/bin/env node
// Stands in for `claude -p --input-format stream-json`. The prompt decides how it behaves:
//   "loop"  reports a model call every 50ms and never finishes (for limit tests).
//   "steer" works in steps; a message that arrives is echoed back after the current step and
//           answered in the same turn, the way Claude takes in messages mid-run. Once the turn
//           ends, each later message gets a turn of its own, until stdin closes.
import { createInterface } from 'node:readline';

const out = (line) => console.log(JSON.stringify(line));
const usage = { input_tokens: 10, cache_read_input_tokens: 990, output_tokens: 100 };
const inbox = [];
let mode = null;
let ended = false;
let busy = false;
let cost = 0.01;

createInterface({ input: process.stdin }).on('line', (raw) => {
  const content = JSON.parse(raw).message.content;
  if (mode === null) {
    mode = content;
    out({ type: 'user', isReplay: true, message: { role: 'user', content } });
    if (mode === 'loop') loop();
    else steer();
  } else {
    inbox.push(content);
    if (mode === 'steer' && !busy) reply();
  }
});
process.stdin.on('end', () => {
  ended = true;
});

function loop() {
  let call = 0;
  setInterval(() => {
    call++;
    out({ type: 'assistant', message: { id: `msg_${call}`, usage, content: [{ type: 'text', text: `step ${call}` }] } });
  }, 50);
}

async function steer() {
  busy = true;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let heard = [];
  for (let step = 1; step <= 4; step++) {
    out({ type: 'assistant', message: { id: `msg_${step}`, usage, content: [{ type: 'text', text: `step ${step}` }] } });
    await sleep(60);
    for (const message of inbox.splice(0)) {
      out({ type: 'user', isReplay: true, message: { role: 'user', content: message } });
      heard.push(message);
    }
  }
  out({ type: 'assistant', message: { id: 'msg_end', usage, content: [{ type: 'text', text: `heard: ${heard.join(' / ') || 'nothing'}` }] } });
  out({ type: 'result', subtype: 'success', is_error: false, num_turns: 4, duration_ms: 300, result: `heard: ${heard.join(' / ') || 'nothing'}`, total_cost_usd: cost, usage });
  busy = false;
  if (inbox.length) reply();
  // Like Claude, it waits for stdin to close before exiting.
  const wait = setInterval(() => {
    if (ended && !busy && !inbox.length) {
      clearInterval(wait);
      process.exit(0);
    }
  }, 10);
}

/** A message that arrived after the turn ended starts a turn of its own. */
function reply() {
  busy = true;
  while (inbox.length) {
    const message = inbox.shift();
    cost += 0.01;
    out({ type: 'user', isReplay: true, message: { role: 'user', content: message } });
    out({ type: 'assistant', message: { id: `msg_reply_${cost}`, usage, content: [{ type: 'text', text: `reply: ${message}` }] } });
    out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 50, result: `reply: ${message}`, total_cost_usd: cost, usage });
  }
  busy = false;
}
