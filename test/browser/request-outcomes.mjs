import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { seatLab } from '../helpers/seat-lab.mjs';

for (const engine of [chromium, webkit])
  test(`${engine.name()} • inspect a request and its reply without starting another run`, async (t) => {
    const r = await seatLab(['lead', 'first'], { brain: async () => ({ text: 'Reviewed revision 3.' }) });
    t.after(() => r.close());
    const { message } = r.as('lead', 'first', 'Check this revision.', { meta: { revision: 'v3' } });
    await r.idle();
    const reply = r.runs('first')[0].reply_seq;
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(7000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.addInitScript(
      (theme) => {
        localStorage.setItem('ahub_workspace_mode_v1', 'full');
        localStorage.setItem('ahub_theme', theme);
      },
      engine === webkit ? 'dark' : 'light',
    );
    await page.goto(r.url);
    await page.locator('#performanceBtn:enabled').press('Enter');
    const panel = page.locator('#pfRequests');
    await panel.locator('summary').press('Enter');
    const row = panel.locator('article').filter({ hasText: 'Requested revision v3' });
    await row.getByText('Completed', { exact: true }).waitFor();
    const inspect = row.getByRole('button', { name: 'Reply #' + reply });
    await inspect.focus();
    r.runner.pause();
    const extra = r.as('lead', 'first', 'Second request');
    r.runner.updateQueuedTurn('first', r.runs('first').at(-1).id, { text: 'Revised request' });
    r.runner.resume();
    await r.idle();
    await panel.getByRole('button', { name: 'Request #' + extra.message.seq }).waitFor();
    await panel.getByText('Request edited', { exact: true }).waitFor();
    assert.equal(await inspect.evaluate((el) => el === document.activeElement), true);
    await page.setViewportSize({ width: 390, height: 830 });
    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await inspect.press('Enter');
    await page.locator('#performanceDialog').waitFor({ state: 'hidden' });
    await page.getByText('Reviewed revision 3.', { exact: true }).first().waitFor();
    assert.equal(r.runs('first').length, 2);
    assert.equal(r.runs('first')[0].trigger_seq, message.seq);
    assert.deepEqual(errors, []);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • recovery offers only the unstarted requests that still need attention`, async (t) => {
    let r = await seatLab(['lead', 'first']);
    t.after(() => r.close());
    r.hub.runtime.routing.setMode('shadow');
    r.runner.pause();
    const send = (body) => r.as('lead', 'first', body, { delivery_mode: 'queue' }).message.seq;
    const recovered = send('Recheck one');
    const waiting = send('Recheck two');
    const run = (seq) => r.runs('first').find((row) => row.trigger_seq === seq).id;
    const previous = run(recovered);
    const stillWaiting = run(waiting);
    await r.close({ keep: true });
    r = await seatLab([], { dir: r.root });
    r.runner.resume();
    const { routing } = r.hub.runtime;
    const [row] = routing.rows('general', recovered);
    const result = routing.ownerAction({ ...row, operation: 'request' }, r.runner);
    assert.ok(result.run_id);
    await r.idle();
    assert.equal(r.runner.store.getRun(previous).block_code, 'owner_retry');
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.goto(r.url);
    await page.locator(`[data-recovery-retry="${stillWaiting}"]`).waitFor();
    assert.equal(await page.locator('[data-recovery-retry]').count(), 1);
    assert.equal(await page.locator(`[data-recovery-dismiss="${previous}"]`).count(), 0);
    assert.equal(r.turns.length, 1);
    await page.locator('#connIndicator.conn-live').waitFor();
    const [next] = routing.rows('general', waiting);
    assert.ok(routing.ownerAction({ ...next, operation: 'request' }, r.runner).run_id);
    await page.locator('#recoveryBanner').waitFor({ state: 'hidden' });
    await r.idle();
    assert.equal(r.turns.length, 2);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • queued spending refusals appear live and only unchanged, unclaimed work can retry`, async (t) => {
    const r = await seatLab(['lead', 'first', 'edited', 'relay', 'second']);
    t.after(() => r.close());
    r.runner.updateAgent('relay', { fallbackAgents: ['second'] });
    r.runner.pause();
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    const initial = page.waitForResponse('**/api/runner/runs?limit=100');
    await page.goto(r.url);
    await page.locator('#connIndicator.conn-live').waitFor();
    await initial;
    for (const id of ['first', 'edited', 'relay']) {
      const { message } = r.as('lead', id, 'Review for ' + id);
      if (id === 'edited') r.db.editMessage(message.seq, { body: 'Replacement' });
      Object.assign(r.runner.agents.get(id), { budgetPaused: true, budgetPausedReason: 'Budget cap reached' });
    }
    r.runner.resume();
    await r.idle();
    const [first, edited, relay] = ['first', 'edited', 'relay'].map(id => r.runs(id)[0]);
    assert.deepEqual([first, edited, relay].map(row => row.block_code), ['budget_paused', 'source_changed', 'budget_handoff']);
    assert.deepEqual(r.turns.map(turn => turn.id), ['second']);
    assert.throws(() => r.runner.retryRun(edited.id), /triggering message changed/);
    assert.throws(() => r.runner.retryRun(relay.id), /Already handed off/);
    const retry = page.locator(`[data-recovery-retry="${first.id}"]`);
    const checkRecovery = async () => {
      await retry.waitFor();
      await page.locator('#recoveryBanner li').filter({ hasText: /@first.*Budget cap reached/ }).waitFor();
      await page.locator('#recoveryBanner li').filter({ hasText: /@edited.*Budget cap reached.*Source changed/ }).waitFor();
      assert.equal(await page.locator('[data-recovery-retry]').count(), 1);
      assert.equal(await page.locator(`[data-recovery-dismiss="${relay.id}"]`).count(), 0);
    };
    await checkRecovery();
    await page.locator('#performanceBtn:enabled').press('Enter');
    const panel = page.locator('#pfRequests');
    await panel.locator('summary').press('Enter');
    await panel.locator('article').filter({ hasText: first.id }).getByText('Refused', { exact: true }).waitFor();
    await panel.locator('article').filter({ hasText: relay.id }).getByText('Handed off', { exact: true }).waitFor();
    await page.reload();
    await checkRecovery();
    r.runner.agents.get('first').budgetPaused = false;
    await retry.click();
    await retry.waitFor({ state: 'hidden' });
    await r.idle();
    assert.deepEqual(r.turns.map(turn => turn.id), ['second', 'first']);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • review an unsent edit by keyboard without requeuing it`, async (t) => {
    const r = await seatLab(['lead', 'first'], { channels: ['shipping'] });
    t.after(() => r.close());
    r.runner.pause();
    const channel = 'shipping';
    const root = r.say('first', 'Review', { channel, wake: false }).message;
    const { message } = r.as('first', 'lead', 'Ship', { channel, reply_to: root.seq, kind: 'decision' });
    r.db.editMessage(message.seq, { body: 'Hold distribution' });
    r.runner.resume();
    await r.idle();
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 830 } });
    page.setDefaultTimeout(7000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.goto(r.url);
    await page.locator('#performanceBtn:enabled').press('Enter');
    const panel = page.locator('#pfRequests');
    await panel.locator('summary').filter({ hasText: '1 edit did not start a turn' }).press('Enter');
    const row = panel.locator('article').filter({ hasText: 'The queued turn never ran' });
    assert.match(await row.innerText(), /send a new message to @lead/);
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await row.getByRole('button', { name: 'Review edit #' + message.seq }).press('Enter');
    await page.locator('#performanceDialog').waitFor({ state: 'hidden' });
    await page.locator(`#messageList [data-seq="${message.seq}"].highlight-flash`).filter({ hasText: 'Hold distribution' }).waitFor();
    assert.equal(r.turns.length, 0);
  });
