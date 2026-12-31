import { workerData, parentPort } from 'node:worker_threads';
import { HubDB } from '../../src/db.mjs';
import { Tasks } from '../../src/tasks.mjs';
const { file, signal, auth, command } = workerData;
const db = new HubDB(file);
const wait = new Int32Array(signal);
Atomics.add(wait, 0, 1);
while (Atomics.load(wait, 0) < 3) Atomics.wait(wait, 0, Atomics.load(wait, 0), 100);
try {
  parentPort.postMessage(await new Tasks({ db }).command(command, auth));
} catch (e) {
  parentPort.postMessage({ error: e.status });
} finally {
  db.close();
}
