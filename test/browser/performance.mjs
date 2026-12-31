import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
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
    const waiting = await page.locator('#performanceBtn:disabled, #usagePerformanceBtn:disabled').count();
    config.resolve();
    assert.equal(waiting, 2, 'Performance is unavailable until the owner session loads');
    const btn = page.locator('#performanceBtn:enabled');
    await btn.waitFor();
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
