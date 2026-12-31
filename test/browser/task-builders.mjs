import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { runnerRoom } from '../helpers/runner-room.mjs';

for (const engine of [chromium, webkit])
  test(`${engine.name()} • owner applies a hub writer limit without disturbing a task draft`, async (t) => {
    const r = await runnerRoom(0);
    t.after(r.close);
    r.hub.db.ensureChannel('general');
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(7000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.addInitScript(
      (theme) => {
        localStorage.setItem('ahub_workspace_mode_v1', 'full');
        localStorage.setItem('ahub_theme', theme);
      },
      engine === chromium ? 'light' : 'dark',
    );
    const writes = [],
      errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().startsWith(r.url + '/api/tasks')) writes.push(req.postDataJSON());
    });
    const path = '/api/tasks/builders';
    const attempt = r.hub.db.db.prepare(`INSERT INTO task_attempts(run,task,revision,agent,uid,probe,queued,dispatched,builder,outcome)
      VALUES(?, ?, 1, 'worker', 'uid', 0, 'now', 'now', 1, ?)`);
    attempt.run('one', 'task1', null);
    attempt.run('two', 'task2', 'uncertain');
    await page.goto(r.url);
    await page.locator('#tasksBtn:enabled').press('Enter');
    await page.locator('#tkNew:enabled').press('Enter');
    const draft = page.locator('#tkDetail [name=result]');
    await draft.fill('Keep this task');
    const panel = page.locator('#tkBuilders');
    await panel.locator('summary').press('Enter');
    await panel.getByText(/limit Off/).waitFor();
    const field = panel.getByLabel('Limit (1–64, 0 for off)');
    const apply = panel.getByRole('button', { name: 'Apply limit' });
    for (const value of ['', '-1', '1.5', '65']) {
      await field.fill(value);
      await apply.press('Enter');
      assert.equal(await field.evaluate((el) => el.validity.valid), false);
    }
    assert.deepEqual(writes, []);
    await field.fill('3');
    await apply.press('Enter');
    await panel.getByText(/limit 3 · 1 active · 1 held · 1 available/).waitFor();
    assert.deepEqual(writes, [{ limit: 3, version: 0 }]);
    await page.setViewportSize({ width: 360, height: 730 });
    await field.fill('2');
    const other = await page.request.post(r.url + path, { data: { limit: 1, version: 1 } });
    assert.equal(other.ok(), true);
    await apply.press('Enter');
    await panel.getByText(/The limit changed/).waitFor();
    assert.equal(await field.inputValue(), '2');
    assert.equal(await apply.isDisabled(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'tkReload');
    assert.equal(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    await panel.getByRole('button', { name: 'Reload limit' }).press('Enter');
    await panel.getByText(/limit 1 .* 0 available/).waitFor();
    assert.equal(await field.inputValue(), '1');
    await field.fill('0');
    await apply.press('Enter');
    await panel.getByText(/limit Off/).waitFor();
    assert.equal(await draft.inputValue(), 'Keep this task');
    assert.equal(writes.length, 3);
    assert.deepEqual(errors, []);
  });
