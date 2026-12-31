import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { executeTool } from '../../src/mcp-core.mjs';
import { runnerRoom, until } from '../helpers/runner-room.mjs';

for (const engine of [chromium, webkit])
  test(`${engine.name()} • keyboard, capacity, usage and narrow layout`, async (t) => {
    const r = await runnerRoom(6, true);
    t.after(r.close);
    r.send('captain', 'METER_SAMPLE');
    await until(() => r.runner.store.history()[0]?.ended_at);
    r.send('captain', 'PEAK_SAMPLE');
    await until(() => r.runner.store.history()[0]?.ended_at);
    const browser = await engine.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text().slice(0, 150));
    });
    page.setDefaultTimeout(6500);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.addInitScript(() => {
      localStorage.setItem('ahub_workspace_mode_v1', 'full');
      localStorage.setItem('ahub_theme', 'dark');
    });
    const config = Promise.withResolvers();
    await page.route('**/api/config/public', async (route) => {
      await config.promise;
      await route.continue();
    }, { times: 1 });
    await page.goto(r.url);
    const waiting = await page.locator('#performanceBtn:disabled, #usagePerformanceBtn:disabled, #tasksBtn:disabled, [data-tasks]:disabled').count();
    config.resolve();
    assert.equal(waiting, 5, 'Performance and Tasks are unavailable until the owner session loads');
    const btn = page.locator('#performanceBtn:enabled');
    await btn.waitFor();
    await page.locator('#messageList [data-seq]').first().waitFor();
    const shutdown = { agent: 'retired', provider: 'claude', run: 'held-run' };
    const effects = { agent: 'departed', provider: 'claude', run: 'surviving-tools', effects: true };
    r.runner.stopping.add(shutdown);
    r.runner.stopping.add(effects);
    await btn.focus();
    await page.keyboard.press('Enter');
    const dlg = page.getByRole('dialog', { name: 'Performance', exact: true });
    await dlg.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'pfClose');
    assert.equal(await dlg.getByRole('combobox', { name: 'Filter by agent' }).count(), 1);
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    const background = () => dlg.evaluate((el) => getComputedStyle(el).backgroundColor);
    const dark = await background();
    await page.locator('#pfUsage').getByText('500', { exact: true }).first().waitFor();
    await dlg.getByText('Stop unconfirmed · @retired · held-run', { exact: false }).waitFor();
    await dlg.getByText('Workspace held · @departed · surviving-tools', { exact: false }).waitFor();
    r.runner.stopping.delete(shutdown);
    r.runner.stopping.delete(effects);
    r.dispatch();
    await page.getByText('4 waiting for codex capacity', { exact: false }).waitFor();
    await page.locator('#pfLive summary').click();
    await page.locator('#pfLive td').getByText('provider capacity', { exact: true }).first().waitFor();
    const checkWidth = async () => {
      assert.ok(await page.locator('.pf-body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      assert.ok(await dlg.evaluate((el) => el.getBoundingClientRect().right <= innerWidth));
    };
    assert.equal(await page.locator('#pfWarning').innerText(), '', await page.locator('#pfBuild').textContent());
    await page.locator('#toastRegion .toast').first().waitFor({ state: 'hidden' });
    await checkWidth();
    await page.selectOption('#pfAgent', 'captain');
    await page.selectOption('#pfGroup', 'session');
    await page.selectOption('#pfSort', 'tools');
    await page.locator('#pfUsage th').getByText('Agent · Session').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
      document.documentElement.dataset.look = 'day';
    });
    await page.locator('.pf-body').evaluate((el) => {
      el.scrollTop = 0;
    });
    assert.notEqual(await background(), dark);
    await dlg.getByRole('region', { name: 'Scrollable data' }).last().focus();
    assert.ok(await dlg.evaluate((el) => el.contains(document.activeElement)));
    await checkWidth();
    await page.setViewportSize({ width: 1440, height: 1000 });
    const row = page.locator('#pfHistory details').filter({ hasText: '500 tools' }).first();
    assert.ok((await row.locator('summary').innerText()).includes(r.hub.runtime.provenance().build));
    await row.locator('summary').click();
    await row.locator('li.pf-set').filter({ hasText: 'Sent' }).waitFor();
    await row.locator('[data-inspect]').click();
    await row.locator('.pf-events table').waitFor();
    await page.locator('#pfHistory').evaluate((el) => el.scrollIntoView());
    await checkWidth();
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'performanceBtn');
    assert.deepEqual(errors, []);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • unknown reply cost and known spend`, async (t) => {
    const r = await runnerRoom(2);
    t.after(r.close);
    r.runner.updateAgent('captain', { model: 'unlisted-xyz', dailyBudgetUsd: 5 });
    r.send('captain', 'hello');
    await until(() => r.runner.store.history()[0]?.ended_at);
    const browser = await engine.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6500);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
    await page.goto(r.url);
    await page.getByText('Cost unknown', { exact: false }).first().waitFor();
    await page.locator('#spendPillBtn').click();
    assert.match(await page.locator('#spendPillText').textContent(), /Known spend \$0\.00 \/ \$5\.00/);
    await page.locator('#usageDialogBody .usage-total').waitFor();
    assert.match(await page.locator('#usageDialog').innerText(), /Unpriced usage is excluded/);
    assert.match(await page.locator('#usageDialogBody').innerText(), /Known spend\s+\$0\.00/);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • client-reported token counts stay distinct in narrow run details`, async (t) => {
    const r = await runnerRoom(2);
    t.after(r.close);
    r.send('reviewer', 'HELPER_SAMPLE COMPACT MODELS INCOMPLETE');
    await until(() => r.runner.store.history()[0]?.ended_at);
    const browser = await engine.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6500);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
    await page.goto(r.url);
    await page.locator('#performanceBtn:enabled').press('Enter');
    await page.setViewportSize({ width: 390, height: 844 });
    const row = page.locator('#pfHistory details').first();
    await row.locator('summary').press('Enter');
    await row.getByText(/Client-reported tokens.*unverified.*may span turns/).waitFor();
    const table = row.getByRole('table').filter({ hasText: 'Input excluding cache' });
    assert.deepEqual(await table.getByRole('columnheader').allTextContents(), [
      'Model', 'Input excluding cache', 'Cache reads', 'Cache writes', 'Output',
    ]);
    const cells = await table.getByRole('row').last().getByRole('cell').allTextContents();
    assert.deepEqual(cells, ['claude-haiku-4-5', (9999).toLocaleString(), '—', '—', '—']);
    assert.ok(await page.locator('.pf-body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • routing controls, quiet composer, disclosure and rollback`, async (t) => {
    const r = await runnerRoom();
    t.after(r.close);
    r.hub.runtime.postAndBroadcast({ sender: 'human', channel: 'general', body: 'Ready', wake: false });
    const browser = await engine.launch();
    t.after(() => browser.close());
    const p = await browser.newPage({ viewport: { width: 1280, height: 960 } });
    p.setDefaultTimeout(6500);
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await p.addInitScript(() => {
      localStorage.setItem('ahub_workspace_mode_v1', 'full');
      localStorage.setItem('ahub_theme', 'dark');
    });
    await p.goto(r.url);
    await p.locator('#messageList [data-seq]').getByText('Ready', { exact: true }).first().waitFor();
    const click = (id) => p.locator('#' + id).click();
    await click('performanceBtn');
    await p.getByRole('dialog', { name: 'Performance', exact: true }).waitFor();
    await click('pfMode-shadow');
    await p.getByText('No managed decisions recorded yet.').waitFor();
    await p.keyboard.press('Escape');
    await click('composerOptionsBtn');
    await p.selectOption('#intentSelect', 'information');
    await p.fill('#msgInput', '@captain Checkpoint saved.');
    await p.getByText(/Quiet · @captain/).waitFor();
    await click('sendBtn');
    await p.getByText('information · quiet', { exact: true }).first().waitFor();
    assert.equal(r.runner.store.history().length, 0);
    await p.fill('#msgInput', '@captain PHASE_SAMPLE');
    if (!(await p.isVisible('#intentSelect'))) await click('composerOptionsBtn');
    await p.selectOption('#intentSelect', 'action');
    await click('sendBtn');
    await p.getByText('Verified conclusion.', { exact: true }).first().waitFor();
    await p.locator('.route-progress summary').first().click();
    await p.locator('.route-progress pre').first().waitFor();
    await p.reload();
    await click('performanceBtn');
    await click('pfRouteSummary');
    await p
      .getByText(/Actual: quiet/)
      .first()
      .waitFor();
    const panel = p.locator('#pfRouting');
    const checkWidth = async () => {
      assert.ok(await p.locator('.pf-body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    };
    await checkWidth();
    await p.setViewportSize({ width: 390, height: 844 });
    await p.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
    await checkWidth();
    p.once('dialog', (d) => d.accept());
    await panel.getByRole('button', { name: 'Request action' }).click();
    await panel.getByText(/owner request: queued/).waitFor();
    assert.equal(r.runner.store.history().length, 2);
    await p.locator('#pfMode-off').press('Enter');
    await p.getByText(/Recording off/).waitFor();
    assert.equal(r.hub.runtime.routing.mode, 'off');
    const modeFocused = await p.locator('#pfMode-shadow:focus').count();
    await panel.locator('.pf-audit summary').press('Enter');
    assert.ok((await p.request.post(r.url + '/api/routing', { data: { mode: 'shadow' } })).ok());
    await p.locator('#pfMode-shadow:disabled').waitFor();
    const auditFocused = await panel.locator('.pf-audit[open] summary:focus').count();
    assert.deepEqual({ modeFocused, auditFocused }, { modeFocused: 1, auditFocused: 1 });
    assert.deepEqual(errors, []);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • receipt actions keep keyboard focus on the same message`, async (t) => {
    const r = await runnerRoom();
    t.after(r.close);
    r.hub.runtime.routing.setMode('shadow');
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    for (const revision of ['first', 'second']) {
      const data = { to: ['worker1'], intent: 'review', revision, body: 'Review ' + revision, wake: false };
      assert.ok((await page.request.post(r.url + '/api/messages', { data })).ok());
    }
    r.runner.pause();
    const tool = (id, name, args) => executeTool(r.hub.runtime, name, { channel: 'general', ...args }, id, null, { boundAgent: id });
    const commit = 'a'.repeat(40);
    const root = await tool('worker1', 'hub_post', { to: ['worker2'], intent: 'action', body: 'Review revision', revision: commit });
    await tool('worker2', 'hub_post', { to: ['worker1'], intent: 'review', body: 'PASS', revision: commit,
      terminal: true, reply_to: root.message.seq, delivery_mode: 'queue' });
    await tool('worker1', 'hub_read');
    await page.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
    await page.goto(r.url);
    await page.locator('#mobileMenuBtn').press('Enter');
    await page.locator('#performanceBtn:enabled').press('Enter');
    await page.locator('#pfRouteSummary').press('Enter');
    const terminal = page.locator('#pfRouting .pf-routes article').first();
    const retire = terminal.getByRole('button', { name: 'Apply PASS and remove queued copy' });
    let promptText;
    page.once('dialog', prompt => { promptText = prompt.message(); return prompt.dismiss(); });
    await retire.press('Enter');
    assert.ok(promptText.includes(commit) && promptText.includes('cancels one unstarted turn'));
    assert.equal(r.runner.listQueue('worker1').length, 1);
    page.once('dialog', prompt => prompt.accept());
    await retire.press('Enter');
    await terminal.getByText(/queued copy removed/).waitFor();
    assert.equal(r.runner.listQueue('worker1').length, 0);
    assert.equal(await terminal.locator('[data-operation=view]:focus').count(), 1);
    const row = page.locator('#pfRouting .pf-routes article').last();
    const apply = row.locator('[data-operation=apply]');
    await apply.focus();
    page.on('dialog', (prompt) => prompt.accept());
    await page.keyboard.press('Enter');
    await row.locator('[data-operation=close]').waitFor();
    assert.equal(await row.locator('[data-operation=close]:focus').count(), 1);
    await page.keyboard.press('Enter');
    await row.locator('[data-operation=close]').waitFor({ state: 'detached' });
    assert.equal(await row.locator('[data-operation=view]:focus').count(), 1);

    await page.evaluate(() => localStorage.setItem('ahub_language_v1', 'ja'));
    await page.reload();
    await page.locator('#mobileMenuBtn').press('Enter');
    await page.locator('#performanceBtn:enabled').press('Enter');
    await page.locator('#pfRouteSummary').press('Enter');
    const view = row.getByRole('button', { name: 'メッセージを表示', exact: true });
    assert.equal(await view.count(), 1);
    await view.press('Enter');
    await page.locator('#messageList [data-seq].highlight-flash').getByText('Review first', { exact: true }).waitFor();
  });
