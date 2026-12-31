import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { operations, reviewLab, owner, room } from '../helpers/review-room.mjs';

for (const engine of [chromium, webkit])
  test(`${engine.name()} • protected task, keyboard, receipts, draft, reconnect and revocation`, async (t) => {
    const r = await reviewLab();
    t.after(r.close);
    const { act, reviewer } = r,
      streams = [];
    r.hub.server.on('request', (req, res) => {
      if (req.url.split('?')[0] === '/events') streams.push(res);
    });
    const inspected = r.commit('{"host":"east","epoch":7}');
    await r.submit(inspected);
    await r.inspect(inspected);
    await act(reviewer, 'verdict', { inspected, verdict: 'PASS', note: 'Checked attribution' });
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 960 }, timezoneId: 'Asia/Kolkata' });
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.addInitScript(
      (theme) => {
        localStorage.setItem('ahub_workspace_mode_v1', 'full');
        localStorage.setItem('ahub_theme', theme);
      },
      engine === webkit ? 'dark' : 'light',
    );
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.clock.install();
    await page.goto(r.url);
    await page.waitForSelector('#tasksBtn:enabled', { state: 'attached' });
    const enter = async (el) => {
      await el.focus();
      await page.keyboard.press('Enter');
    };
    await enter(page.locator('#tasksBtn'));
    const detail = page.locator('#tkDetail'),
      review = detail.getByRole('region', { name: 'Independent review' }),
      dialog = page.locator('#tasksDialog');
    const action = (k) => detail.locator(`[data-action="${k}"]`);
    await review.getByText(inspected, { exact: true }).first().waitFor();
    assert.equal(await action('complete').count(), 0);
    await enter(action('verify'));
    await review.getByText('Checks · 2/2').waitFor();
    await enter(review.getByText('Revision and manifest'));
    await review.getByText('Integrated', { exact: false }).first().waitFor();
    await enter(review.getByText('Revision and manifest'));
    await enter(review.getByText(/Revision history/));
    await enter(review.getByText('Inspect evidence'));
    await review
      .locator('pre')
      .filter({ hasText: /output_digest/ })
      .waitFor();
    await enter(review.getByText(/Revision history/));

    await enter(review.getByText('Defer operational check'));
    await detail.locator('textarea').fill('Verify on another machine');
    await review.getByLabel('Responsible handle').fill('reviewer');
    const deadline = await page.evaluate(() => {
      const date = new Date(Date.now() + 120000);
      date.setSeconds(0, 0);
      const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
      return { input: local.toISOString().slice(0, 16), at: date.getTime(), label: date.toLocaleString() };
    });
    await enter(action('defer'));
    await page.getByText('Choose a valid local date and time.').waitFor();
    await review.getByLabel('Due time').fill(deadline.input);
    await enter(action('defer'));
    await review.getByText(/Deferred · @reviewer/).waitFor();
    assert.equal((await r.read()).review_detail.current.deferred.due_at, deadline.at);
    assert.ok((await review.textContent()).includes(deadline.label));
    assert.equal(await review.getByText('Overdue').count(), 0);
    await detail.locator('textarea').fill('Draft in progress');
    await page.clock.fastForward(121000);
    await review.getByText('Overdue').waitFor();
    assert.equal(await detail.locator('textarea').inputValue(), 'Draft in progress');
    assert.equal(await action('complete').count(), 0);

    await detail.locator('textarea').fill('Operational fixture checked');
    const check = operations(inspected);
    await review.getByLabel('Operational check').fill(check.check_id);
    await review.getByLabel('Environment').fill(check.environment);
    await review.getByLabel('What did you observe?').fill(check.observed);
    await enter(action('accept-ops'));
    await action('complete').waitFor();
    const receipt = review.getByText(/Owner attestation/).first();
    await receipt.waitFor();
    await review.getByText(/Prior deferral · @reviewer/).waitFor();
    assert.equal(await review.getByText('Overdue').count(), 0);
    for (const value of [
      check.check_id,
      check.environment,
      check.observed,
      (await r.read()).review_detail.current.operational_digest,
    ])
      assert.ok((await review.innerText()).includes(value));
    await page.setViewportSize({ width: 390, height: 850 });
    assert.ok(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth));
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));

    await detail.locator('textarea').fill('Preserve this draft');
    await act(reviewer, 'defect', {
      severity: 'critical',
      reproducer: 'Supply true',
      expected: 'Reject boolean',
      observed: 'Matched integer',
    });
    await page
      .locator('#tkNotice')
      .getByText(/Copy your draft/)
      .waitFor();
    assert.ok(await action('complete').isDisabled());
    assert.equal(await detail.locator('textarea').inputValue(), 'Preserve this draft');
    await page.click('#tkRefresh');
    await review
      .getByText(/Reject boolean/)
      .first()
      .waitFor();
    assert.equal(await action('complete').count(), 0);
    await page
      .locator('#tkNotice')
      .getByText(/latest snapshot/)
      .waitFor();
    await page.setViewportSize({ width: 1320, height: 960 });
    await review
      .getByText(/Reject boolean/)
      .first()
      .scrollIntoViewIfNeeded();
    await page.locator('#connIndicator.conn-live').waitFor();
    const n = streams.length;
    const reconnected = page.waitForResponse(res =>
      new URL(res.url()).pathname === '/events' && res.ok() && res.headers()['content-type']?.startsWith('text/event-stream'));
    streams.at(-1).destroy();
    await page
      .locator('#tkNotice')
      .getByText(/Disconnected/)
      .waitFor();
    r.db.setChannelMember('general', 'reviewer', 'kick');
    await reconnected;
    await page.locator('#connIndicator.conn-live').waitFor();
    await review
      .getByText(/Room authority changed/)
      .first()
      .waitFor();
    assert.ok(streams.length > n);
    assert.equal(await action('accept-ops').count(), 0);
    await page.click('#tkNew');
    await enter(detail.getByText(/Independent review · trusted local projects/));
    assert.equal(await detail.locator('[name=review]').isChecked(), false);
    // An explicit opt-in must survive a rejected create without losing the draft.
    await detail.locator('[name=review]').check();
    for (const [key, value] of Object.entries({
      reviewer: 'reviewer',
      base: r.base,
      paths: 'example.json',
      result: 'Second review',
      criteria: 'No silent fallback',
    }))
      await detail.locator(`[name=${key}]`).fill(value);
    await enter(action('offer'));
    await page
      .locator('#tkNotice')
      .getByText(/requested base|review protects/)
      .waitFor();
    assert.equal(await detail.locator('[name=review]').isChecked(), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • dependent action withdrawn on correction`, async (t) => {
    const r = await reviewLab({ linked: true });
    t.after(r.close);
    const sha = r.commit();
    await r.submit(sha);
    await r.pass(sha);
    await r.act(owner, 'accept-ops', operations(sha));
    await r.act(owner, 'complete', { note: 'Checked fixture' });
    const { id } = await r.tasks.command(
      {
        ...room,
        action: 'offer',
        op: 'child',
        result: 'Use the reviewed import',
        criteria: 'Validate records',
        dependencies: [r.id],
        target: 'worker2',
      },
      owner,
    );
    await r.tasks.command(
      { ...room, action: 'accept', op: 'accept-child', id, revision: 1, owner_uid: null },
      r.issue('worker2'),
    );
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: engine === webkit ? { width: 390, height: 844 } : { width: 1320, height: 920 },
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(9000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.addInitScript(
      (theme) => {
        localStorage.setItem('ahub_workspace_mode_v1', 'full');
        localStorage.setItem('ahub_theme', theme);
      },
      engine === webkit ? 'dark' : 'light',
    );
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.goto(r.url);
    await page.waitForSelector('#tasksBtn:enabled', { state: 'attached' });
    if (engine === webkit) await page.click('#mobileMenuBtn');
    await page.focus('#tasksBtn');
    await page.keyboard.press('Enter');
    const detail = page.locator('#tkDetail'),
      start = detail.locator('[data-action=start]');
    await start.waitFor();
    await detail.locator('textarea').fill('Copy me first');
    await r.act(r.reviewer, 'defect', { severity: 'critical', expected: 'Rejected', observed: 'Accepted', reproducer: 'False' });
    await page
      .locator('#tkNotice')
      .getByText(/Copy your draft/)
      .waitFor();
    assert.ok(await start.isDisabled());
    assert.equal(await detail.locator('textarea').inputValue(), 'Copy me first');
    await page.focus('#tkRefresh');
    await page.keyboard.press('Enter');
    await detail.getByText('Prerequisite blocked.').waitFor();
    assert.equal(await start.count(), 0);
    await detail.getByText(/Restore unchanged evidence/).waitFor();
    assert.equal(r.runner.store.history().length, 0);
    assert.ok(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth));

    assert.deepEqual(errors, []);
  });

for (const engine of [chromium, webkit])
  for (const linked of [false, true])
    test(`${engine.name()} • release a reviewed project only by its observed integration path, linked=${linked}`, async (t) => {
      const r = await reviewLab({ linked });
      t.after(r.close);
      const candidate = r.commit();
      await r.submit(candidate);
      if (!linked) {
        for (let i = 0; i < 21; i++) {
          await r.act(r.reviewer, 'defect', {
            severity: 'minor',
            reproducer: 'sample ' + i,
            expected: 'constant',
            observed: 'changed',
          });
          const finding_id = r.tasks.sql('SELECT id FROM review_findings WHERE task=? AND disposition IS NULL').get(r.id).id;
          await r.act(owner, 'dispose', { finding_id, note: 'Investigated sample ' + i });
        }
      }
      await r.pass(candidate);
      await r.act(owner, 'accept-ops', operations(candidate));
      await r.act(owner, 'complete', { note: 'Verified local checkout' });
      const browser = await engine.launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
      await page.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
      await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
      await page.goto(r.url);
      await page.locator('#tasksBtn:enabled').press('Enter');
      const detail = page.locator('#tkDetail');
      await detail.getByText(candidate, { exact: true }).first().waitFor();
      if (linked) {
        assert.equal(await detail.locator('[data-action=retire]').count(), 0);
        await page.keyboard.press('Escape');
        await page.setViewportSize({ width: 390, height: 850 });
        await page.locator('#mobileMoreBtn').click();
        await page.locator('#changesBtn').click();
        await page.locator('#changesCheckouts button').filter({ hasText: 'patch' }).click();
        await page.locator('#changesMerge').click();
        await page
          .getByText(/Merged patch into main/)
          .first()
          .waitFor();
      } else {
        await detail.getByText('Revision history', { exact: true }).press('Enter');
        assert.equal(await detail.getByText('Older findings').isVisible(), false);
        await detail.getByText('Inspect evidence').press('Enter');
        await detail.getByText('Older findings').waitFor();
        await detail.getByText('Older findings').press('Enter');
        await detail.locator('pre').filter({ hasText: 'Investigated sample 0' }).waitFor();
        await detail.locator('textarea').fill('Checked current named branch');
        page.once('dialog', (dialog) => dialog.accept());
        await detail.locator('[data-action=retire]').press('Enter');
        await detail.getByText('Project protection released').waitFor();
      }
      await page.close();
      const review = (await r.read()).review_detail;
      assert.equal(review.active, false);
      assert.equal(review.current.integrated, candidate);
      assert.equal(r.git('rev-parse', 'HEAD'), candidate);
      assert.deepEqual(errors, []);
    });

for (const engine of [chromium, webkit])
  test(`${engine.name()} • an expired retained grant requires explicit review withdrawal`, async (t) => {
    const r = await reviewLab();
    t.after(r.close);
    const candidate = r.commit();
    await r.submit(candidate);
    r.tasks.sql('UPDATE task_leases SET expires=? WHERE task=?').run(Date.now() - 1, r.id);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 920 } });
    page.setDefaultTimeout(8000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
    await page.goto(r.url);
    await page.locator('#tasksBtn:enabled').press('Enter');
    const detail = page.locator('#tkDetail');
    const reconcile = detail.locator('[data-action=reconcile]');
    await reconcile.waitFor();
    assert.match(await detail.locator('form > .tk-gate').textContent(), /Scope retained.*Expired — inspect/);
    const note = 'Checkout inspected and preserved';
    await detail.locator('textarea').fill(note);
    let warning;
    page.once('dialog', (d) => {
      warning = d.message();
      return d.dismiss();
    });
    await reconcile.press('Enter');
    assert.match(warning, /Withdraw submission and require fresh evidence/);
    assert.equal(await detail.locator('textarea').inputValue(), note);
    assert.equal((await r.read()).status, 'submitted');
    page.once('dialog', (d) => d.accept());
    await reconcile.press('Enter');
    await detail.getByText(/Revision .*Blocked/).first().waitFor();
    const after = await r.read();
    assert.equal(after.lease, null);
    assert.ok(!after.review_detail.current);
    assert.equal(after.review_detail.history[0].candidate, candidate);
    await detail.getByText(/Awaiting fresh claim/).waitFor();
    await r.act(r.author, 'claim');
    await detail.getByText(/Awaiting submission/).waitFor();
    assert.equal((await r.read()).can_write, true);
  });
