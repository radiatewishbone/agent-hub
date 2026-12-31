import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { runnerRoom } from '../helpers/runner-room.mjs';
import { initTempGitRepo } from '../helpers/room.mjs';

async function project(r) {
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync } = await import('node:fs');
  const cwd = r.root + '/repo';
  mkdirSync(cwd);
  r.hub.db.updateWorkspace('default', { cwd });
  initTempGitRepo(cwd, { 'src/example.txt': 'Example' });
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  return { cwd, base };
}

for (const engine of [chromium, webkit])
  test(`${engine.name()} • room tasks, keyboard, live changes and recovery`, async (t) => {
    const r = await runnerRoom();
    t.after(r.close);
    const { tasks } = r.hub.runtime;
    const room = { channel: 'general', workspace: 'default' };
    r.hub.db.ensureChannel(room.channel);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 920 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(6000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.addInitScript(
      (theme) => {
        localStorage.setItem('ahub_workspace_mode_v1', 'full');
        localStorage.setItem('ahub_theme', theme);
      },
      engine === chromium ? 'light' : 'dark',
    );
    await page.goto(r.url);
    await page.waitForSelector('#tasksBtn:enabled');
    await page.focus('#tasksBtn');
    await page.keyboard.press('Enter');
    const dlg = page.locator('#tasksDialog');
    await dlg.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'tkClose');
    await dlg.getByText('No matching tasks').waitFor();
    await page.click('#tkNew');
    await page.fill('#tkDetail [name=result]', 'Check the recovery path');
    await page.fill('#tkDetail [name=criteria]', 'Verify against a fresh checkout and retain the test result.');
    await page.click('[data-action=offer]');
    await page.waitForSelector('[data-action=accept]');
    const id = tasks.read(room, { localOwner: true }).tasks[0].id;
    const act = async (action, extra = {}) => {
      const { uid, revision } = tasks.task(id);
      return await tasks.command(
        { ...room, id, revision, owner_uid: uid, action, op: action, ...extra },
        { boundAgent: 'worker1' },
      );
    };
    await act('accept');
    await page.waitForSelector('[data-action=start]');
    await page.click('[data-action=start]');
    await dlg.getByText(/worker1 · r3 · done/).waitFor();
    await act('finding', { note: 'The second file changed after preview. Check the exact commit before merging.' });
    await dlg
      .getByText(/1 open finding\b/)
      .first()
      .waitFor();
    await page.setViewportSize({ width: 390, height: 820 });
    assert.equal(await dlg.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await page.click('#tkRefresh');
    await page.waitForSelector('[data-action=resolve]');
    await page.fill('#tkDetail textarea', 'Keep this draft');
    await act('finding', { op: 'another', note: 'One more observation' });
    await page
      .locator('#tkNotice')
      .getByText(/Copy your draft/)
      .waitFor();
    assert.equal(await page.inputValue('#tkDetail textarea'), 'Keep this draft');
    assert.equal(await page.locator('[data-action=resolve]').isDisabled(), true);
    await page.click('#tkRefresh');
    await dlg
      .getByText(/2 open findings/)
      .first()
      .waitFor();
    r.hub.db.setChannelMember('general', 'worker1', 'kick');
    r.hub.runtime.broadcastEvent('channels_updated', { channels: r.hub.db.listChannels() });
    await dlg
      .getByText(/Instance unavailable/)
      .first()
      .waitFor();
    assert.equal(await page.locator('[data-action=start]').count(), 0);
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'hidden' });
    await page.click('#mobileMenuBtn');
    await page.locator('#tasksBtn').focus();
    await page.keyboard.press('Enter');
    await dlg.waitFor();
    await dlg
      .getByText(/2 open findings/)
      .first()
      .waitFor();
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • expired grant, reconciliation and reconnect across two pages`, async (t) => {
    const r = await runnerRoom();
    t.after(r.close);
    const {
      db,
      runtime: { tasks },
    } = r.hub;
    const streams = [];
    r.hub.server.on('request', (req, res) => {
      if (req.url.split('?')[0] === '/events') streams.push(res);
    });
    const room = { channel: 'general', workspace: 'default' },
      human = { localOwner: true };
    db.ensureChannel('general');
    const { base } = await project(r);
    for (let n = 0; n < 101; n++)
      await tasks.command({ ...room, action: 'offer', op: `item-${n}`, result: `Record ${n}`, criteria: 'Check' }, human);
    const { id } = await tasks.command(
      {
        ...room,
        action: 'offer',
        op: 'last',
        result: 'Check expiry',
        criteria: 'Review',
        base,
        paths: ['src'],
      },
      human,
    );
    const worker = { boundAgent: 'worker1' };
    const accept = await tasks.command({ ...room, id, op: 'accept', action: 'accept', revision: 1, owner_uid: null }, worker);
    await tasks.command({ ...room, id, op: 'claim', action: 'claim', revision: 2, owner_uid: accept.owner_uid }, worker);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const openPage = async () => {
      const page = await browser.newPage({ viewport: { width: 1320, height: 920 } });
      page.setDefaultTimeout(8000);
      await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
      await page.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
      return page;
    };
    const control = await openPage();
    await control.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await control.goto(r.url);
    await control.locator('#connIndicator.conn-live').waitFor();
    await control.click('#tasksBtn');
    await control.locator('#tkDetail [data-action=start]').waitFor();

    // Deliver runner readiness between pointer down and up on Tasks.
    const page = await openPage();
    const gate = Promise.withResolvers();
    await page.route('**/api/overview?*', async (route) => {
      await gate.promise;
      await route.continue();
    });
    await page.goto(r.url);
    await page.locator('#tasksBtn:enabled').hover();
    await page.mouse.down();
    gate.resolve();
    await page.locator('#agentsBtn:enabled').waitFor();
    await page.mouse.up();
    const detail = page.locator('#tkDetail');
    await detail.locator('[data-action=start]').waitFor();
    assert.equal(await page.locator('#tkList [data-id]').count(), 102);
    db.db.prepare('UPDATE task_leases SET expires=? WHERE task=?').run(Date.now() + 1200, id);
    // Expiry is clock-driven, with no subsequent task mutation to invalidate the board.
    await page.click('#tkRefresh');
    await detail.getByText(/Expired — inspect/).waitFor();
    assert.equal(tasks.view(tasks.task(id)).can_write, false);
    assert.equal(await detail.locator('[data-action=start]').count(), 0);
    await detail.locator('textarea').fill('Stopped; checkout inspected');
    page.once('dialog', (d) => d.accept());
    await detail.locator('[data-action=reconcile]').click();
    await detail.getByText(/Revision 3/).waitFor();
    await control.locator('#tkDetail').getByText(/Revision 3/).waitFor();
    assert.equal(await control.locator('#tkDetail [data-action=start]').count(), 0);
    assert.equal(tasks.grant(id), undefined);
    await page.locator('#connIndicator.conn-live').waitFor();
    for (let n = 1; n <= 2; n++) {
      const prior = streams.length;
      streams.at(-1).destroy();
      await page
        .locator('#tkNotice')
        .getByText(/Disconnected/)
        .waitFor();
      await tasks.command({ ...room, id, action: 'finding', op: `late-${n}`, note: `Check again ${n}` }, worker);
      await page.locator('#connIndicator.conn-live').waitFor();
      await page
        .locator('#tkNotice')
        .getByText(/Reconnected/)
        .waitFor();
      await detail.getByText(`Check again ${n}`, { exact: false }).waitFor();
      assert.ok(streams.length > prior);
    }
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • keyboard task decisions return focus to the updated task`, async (t) => {
    const r = await runnerRoom();
    t.after(r.close);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
    await page.goto(r.url);
    await page.waitForSelector('#tasksBtn:enabled', { state: 'attached' });
    await page.locator('#mobileMenuBtn').press('Enter');
    await page.locator('#tasksBtn').press('Enter');
    await page.locator('#tasksDialog').getByText('No matching tasks').waitFor();
    await page.locator('#tkNew').press('Enter');
    await page.fill('#tkDetail [name=result]', 'Check the sample');
    await page.fill('#tkDetail [name=criteria]', 'Record the result.');
    for (const [action, next] of [
      ['offer', 'accept'],
      ['accept', 'submit'],
    ]) {
      await page.locator(`#tkDetail [data-action=${action}]`).press('Enter');
      await page.waitForSelector(`#tkDetail [data-action=${next}]`);
      assert.equal(await page.locator('#tkDetail h2:focus').count(), 1);
      assert.equal(await page.locator('#tkDetail h2').textContent(), 'Check the sample');
    }
    const row = page.locator('#tkList [data-id]');
    const original = await row.elementHandle();
    await row.press('Enter');
    await page.waitForFunction((button) => !button.isConnected, original);
    assert.equal(await page.locator('#tkList [data-id]:focus').count(), 1);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#tasksBtn:focus').count(), 1);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • assign, inspect and complete a managed task without a second client`, async (t) => {
    const r = await runnerRoom();
    t.after(r.close);
    r.hub.db.ensureChannel('general');
    const { cwd, base } = await project(r);
    r.runner.updateAgent('worker1', { cwd });
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
    page.setDefaultTimeout(7000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
    await page.goto(r.url);
    await page.click('#tasksBtn:enabled');
    await page.locator('#tasksDialog').getByText('No matching tasks').waitFor();
    await page.click('#tkNew');
    await page.fill('#tkDetail [name=result]', 'Check a sample');
    await page.fill('#tkDetail [name=criteria]', 'Confirm the first entry');
    await page.fill('#tkDetail [name=base]', base);
    await page.fill('#tkDetail [name=paths]', 'src');
    await page.fill('#tkDetail [name=target]', 'worker1');
    const action = (key) => page.locator(`#tkDetail [data-action=${key}]`).press('Enter');
    await action('offer');
    await action('assign');
    await action('claim');
    await page.waitForSelector('#tkDetail [data-action=start]');
    assert.equal(await page.locator('#tkDetail [data-action=submit]').count(), 0);
    await action('start');
    await page
      .locator('#tkDetail')
      .getByText(/worker1 · r3 · done/)
      .waitFor();
    await page.waitForSelector('#tkDetail [data-action=submit]');
    await action('release');
    await action('claim');
    await page.waitForSelector('#tkDetail [data-action=start]');
    assert.equal(await page.locator('#tkDetail [data-action=submit]').count(), 0);
    await action('start');
    await page.locator('#tkDetail').getByText(/worker1 · r4 · done/).waitFor();
    await page.fill('#tkDetail [name=note]', 'Reviewed the first entry');
    await action('submit');
    await page.waitForSelector('#tkDetail [data-action=complete]');
    await page.fill('#tkDetail [name=note]', 'Preserved the work');
    page.once('dialog', (d) => d.accept());
    await action('reconcile');
    await page.waitForSelector('#tkDetail [data-action=claim]');
    assert.equal(await page.locator('#tkDetail [data-action=complete]').count(), 0);
    await action('claim');
    await page.waitForSelector('#tkDetail [data-action=start]');
    await page.fill('#tkDetail [name=note]', 'Waiting on review');
    await action('block');
    await page.waitForSelector('#tkDetail [data-action=block]', { state: 'detached' });
    await page.fill('#tkDetail [name=note]', 'Preserved blocked work');
    page.once('dialog', (d) => d.accept());
    await action('reconcile');
    await action('claim');
    await page.waitForSelector('#tkDetail [data-action=start]');
    assert.equal(await page.locator('#tkDetail [data-action=complete], #tkDetail [data-action=submit]').count(), 0);
    await action('start');
    await page.waitForSelector('#tkDetail [data-action=submit]');
    await page.fill('#tkDetail [name=note]', 'Reviewed the fresh attempt');
    await action('submit');
    await page.waitForSelector('#tkDetail [data-action=complete]');
    await page.fill('#tkDetail [name=note]', 'Repeated the check');
    await action('complete');
    await page.waitForSelector('#tkDetail [data-action=reopen]');
    const result = r.hub.runtime.tasks.read({ workspace: 'default', channel: 'general' }, { localOwner: true }).tasks[0];
    assert.equal(result.status, 'completed');
    assert.equal(result.owner, 'worker1');
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • a conflicting response before live refresh keeps the draft on its task`, async (t) => {
    const r = await runnerRoom();
    t.after(r.close);
    r.hub.db.ensureChannel('general');
    const { tasks } = r.hub.runtime;
    for (const result of ['Other task', 'Shared task'])
      await tasks.command(
        { workspace: 'default', channel: 'general', action: 'offer', op: result.replace(' ', '-'), result, criteria: 'Inspect' },
        { localOwner: true },
      );
    const browser = await engine.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1320, height: 920 } });
    context.setDefaultTimeout(6000);
    await context.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await context.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await context.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
    const accept = '#tkDetail [data-action=accept]';
    const open = async () => {
      const tab = await context.newPage();
      await tab.goto(r.url);
      await tab.locator('#tasksBtn:enabled').press('Enter');
      await tab.waitForSelector(accept);
      return tab;
    };
    const page = await open();
    const other = await open();
    await page.fill('#tkDetail textarea', 'Inspect the second checkout');
    // Hold this request while the other tab wins. Notifications cannot refresh a busy board.
    await page.evaluate(() => {
      const send = window.fetch;
      window.fetch = async (url, opts) => {
        if (url === '/api/tasks' && opts?.method === 'POST') await new Promise((resolve) => (window.resumeTask = resolve));
        return send(url, opts);
      };
    });
    const response = page.waitForResponse((res) => res.url().endsWith('/api/tasks') && res.request().method() === 'POST');
    await page.locator(accept).press('Enter');
    await page.waitForFunction(() => !!window.resumeTask);
    await other.locator(accept).press('Enter');
    await other.waitForSelector('#tkDetail [data-action=submit]');
    await page.evaluate(() => window.resumeTask());
    assert.equal((await response).status(), 409);
    await page.locator('#tkList [aria-current=true]').getByText(/Accepted/).waitFor();
    assert.equal(await page.inputValue('#tkDetail textarea'), 'Inspect the second checkout');
    assert.ok(await page.isDisabled(accept));
    assert.match(await page.textContent('#tkNotice'), /Copy your draft/);
    await page.locator('#tkList').getByText('Other task').click();
    await page.waitForSelector(accept);
    assert.equal(await page.inputValue('#tkDetail textarea'), '');
  });
