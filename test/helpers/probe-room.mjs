import http from 'node:http';
import { once } from 'node:events';
import { runnerRoom } from './runner-room.mjs';

export async function probeRoom(t) {
  const requests = [];
  const endpoint = http.createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'Duplicate preserved.' } }] }));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => endpoint.close());
  const r = await runnerRoom(3, false, `http://127.0.0.1:${endpoint.address().port}/v1`);
  t.after(r.close);
  r.hub.db.ensureChannel('general');
  const room = { channel: 'general', workspace: 'default' };
  const tasks = r.runner.runtime.tasks;
  const offer = await tasks.command({
    ...room, op: 'offer', action: 'offer', target: 'captain', result: 'Inspect', criteria: 'Report',
  }, { localOwner: true });
  return { ...r, tasks, room, offer, requests };
}
