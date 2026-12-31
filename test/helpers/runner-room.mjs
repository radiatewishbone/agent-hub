// Local-only synthetic room. Nothing is registered with a client or global installation.
import { randomBytes } from 'node:crypto';
import { mkTmp, rmSafe } from './room.mjs';
export { until } from './room.mjs';
import path from 'node:path';
import { cpSync } from 'node:fs';
import { createHubServer } from '../../src/server.mjs';
import { Keychain, memoryBackend } from '../../src/runners/keychain.mjs';

export async function runnerRoom(size = 6, demo = false, endpoint = null, { snapshot, gitDir } = {}) {
  const root = mkTmp('runner-room-');
  if (snapshot) cpSync(snapshot, path.join(root, 'room'), { recursive: true });
  const token = randomBytes(24).toString('hex');
  const hub = createHubServer({
    host: '127.0.0.1',
    port: 0,
    token,
    seed: false,
    writePidFile: false,
    rootDir: root,
    homeDir: root,
    setupHomeDir: root,
    dataDir: path.join(root, 'room'),
    configPath: path.join(root, 'hub.config.json'),
    skillsHomeDir: root,
    includeExternalSkills: false,
    busDir: '',
    autoWakeEnabled: false,
    runnersEnabled: true,
    bridgeEnabled: false,
    automationsAutoStart: false,
    runnerEnv: { HOME: root, PATH: gitDir ? [root, gitDir].join(path.delimiter) : root, TMPDIR: root },
    secretKeychain: new Keychain({ backend: memoryBackend() }),
  });
  const { url } = await hub.listen();
  const close = async () => {
    await hub.close();
    rmSafe(root);
  };
  const { runner, postAndBroadcast } = hub.runtime;
  const ids = Array.from({ length: size }, (_, i) => ['captain', 'reviewer'][i] || `worker${i - 1}`);
  hub.db.updateWorkspace('default', { cwd: root });
  hub.db.upsertAgent({ id: 'human', role: 'human', status: 'online' });
  for (const id of ids) {
    const provider = id === 'reviewer' ? 'claude' : 'codex';
    if (endpoint) runner.createAgent({ id, provider: 'openai-compat', baseUrl: endpoint, model: id, contextMessages: 0 });
    else
      runner.createAgent({
        id,
        provider,
        model: provider === 'codex' ? 'gpt-5.4' : 'sonnet',
        contextMessages: 0,
        hubTools: false,
        command: [process.execPath, path.resolve(import.meta.dirname, `../fixtures/fake-${provider}.mjs`)],
      });
  }
  const send = (id, body) => postAndBroadcast({ sender: 'human', to: [id], channel: 'general', body, meta: { actor: 'human' } });
  const dispatch = () =>
    ids.map((id, i) => send(id, i < 2 ? (demo ? 'NEED_APPROVAL: echo example' : 'SLOW') : `Check scenario ${i}`));
  return { hub, root, runner, ids, dispatch, send, close, url, token };
}
