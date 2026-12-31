import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { runnerRoom } from '../helpers/runner-room.mjs';

for (const engine of [chromium, webkit])
  test(`${engine.name()} · owner continuation controls never enqueue`, async (t) => {
    const r = await runnerRoom(1);
    t.after(r.close);
    const { db } = r.hub,
      { store } = r.runner;
    const { uid } = r.runner.agents.get('captain').config;
    const msg = db.postMessage({ sender: 'human', channel: 'general', body: 'Keep the pending decision' });
    store.setSession(uid, 'captain', 'codex', 'synthetic', '', 'general', null, 'boundary');
    const reading = (contextWindowSource) => {
      const { context_revision } = store.getSession(uid, 'general');
      store.finishSessionTurn(uid, 'general', 'synthetic', context_revision, {
        run_id: 'sample',
        usage_live: {
          model: r.runner.agents.get('captain').config.model,
          contextUsed: 35000,
          contextWindow: 200000,
          contextWindowSource,
          pressure: { peak: 49000, confidence: 'unknown' },
        },
      });
    };
    reading('estimate');
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1250, height: 880 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.addInitScript(() => {
      localStorage.setItem('ahub_workspace_mode_v1', 'full');
      localStorage.setItem('ahub_composer_options', '1');
    });
    await page.goto(r.url);
    if (await page.isVisible('#closeOnboardingBtn')) await page.click('#closeOnboardingBtn');
    const open = async () => {
      await page.locator('[data-context-agent="captain"]:visible').first().press('Enter');
      await page.waitForSelector('[data-control="policy"]');
    };
    const dialog = page.locator('#turnActionDialog');
    await open();
    await dialog.getByText(/No trusted window/).waitFor();
    await dialog.getByText('/new @captain').waitFor();
    await dialog.getByText(/discards session continuity.*Restate all requirements.*No automatic retry/).waitFor();
    assert.ok(await dialog.locator('[type=submit]').isDisabled());
    assert.equal(store.history().length, 0);
    await page.keyboard.press('Escape');
    reading('provider');
    await page.reload();
    await open();
    await dialog.getByText(/Peak 49/).waitFor();
    assert.equal(await dialog.getByText('/new @captain').count(), 0);
    await dialog.getByText(/keep applicable instructions.*Ordinary agent replies may be omitted.*Pin essential replies/).waitFor();
    const pick = async (value) => {
      await dialog.locator('select').selectOption(value);
      await dialog.locator('[data-control="policy"]').press('Enter');
    };
    await pick('32k');
    await dialog.getByText(/restart planned/).waitFor();
    db.editMessage(msg.seq, { body: 'Changed, inspect again' });
    await dialog.locator('[data-control="discard"]').click();
    await dialog.getByText(/Evidence changed/).waitFor();
    await page.keyboard.press('Escape');
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await page.setViewportSize({ width: 390, height: 820 });
    await page.reload();
    await open();
    await dialog.getByText(/Stale index/).waitFor();
    await dialog.locator('[data-control="rebuild"]').click();
    await dialog.getByText(/Stale index/).waitFor({ state: 'hidden' });
    await dialog.locator('summary').click();
    await dialog.locator(`[data-source="${msg.seq}"]`).waitFor();
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await dialog.locator(`[data-source="${msg.seq}"]`).press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    await open();
    await dialog.locator('[data-control="discard"]').click();
    await dialog.getByText(/milestone: none/).waitFor();
    await pick('default');
    await dialog.getByText(/not armed/).waitFor();
    await page.keyboard.press('Escape');
    const post = (body) => db.postMessage({ sender: 'human', channel: 'general', body });
    const old = post('PRIVATE_OLD'.padEnd(13500, 'a'));
    const later = post('PRIVATE_NEW'.padEnd(13500, 'b'));
    const preview = async () => {
      await dialog.locator('summary').press('Enter');
      const pickSource = dialog.locator(`[data-choice="${old.seq}"]`);
      await pickSource.selectOption('superseded');
      await dialog.getByLabel(`Replacement for #${old.seq}`).fill(String(later.seq));
      await dialog.locator('[data-control="preview"]').press('Enter');
      await dialog.locator('[data-consent], [data-continuation]:not([aria-busy]):not(:has(button))').first().waitFor();
      assert.ok(await dialog.getByText('Review before confirming').isVisible(), await dialog.innerText());
      assert.doesNotMatch(await dialog.innerText(), /PRIVATE_/);
      assert.ok(await dialog.locator('[data-control="confirm"]').isDisabled());
      await dialog.locator('[data-consent]').press('Space');
    };
    await open();
    await preview();
    await dialog.getByText('Cancel preview').press('Enter');
    await dialog.locator('[data-control="preview"]').waitFor();
    await preview();
    db.editMessage(later.seq, { body: 'EDITED'.padEnd(13500, 'x') });
    await dialog.locator('[data-control="confirm"]').press('Enter');
    await dialog.getByText(/Evidence changed/).waitFor();
    await page.keyboard.press('Escape');
    await open();
    await preview();
    await dialog.locator('[data-control="confirm"]').press('Enter');
    await dialog.getByText(/Plan saved/).waitFor();
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await page.reload();
    await open();
    await dialog.getByText(/Plan saved/).waitFor();
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    const { join_url } = await (
      await page.request.post(r.url + '/api/invites', { data: { handle: 'riley', display_name: 'Riley' } })
    ).json();
    const guest = await browser.newPage();
    assert.equal(new URL(join_url).origin, r.url);
    await guest.goto(join_url);
    await guest.locator('#connIndicator.conn-live').waitFor({ timeout: 6000 });
    const body = {
      workspace: 'default',
      channel: 'general',
      agent: 'captain',
      uid,
      revision: store.getSession(uid, 'general').context_revision,
    };
    const endpoint = r.url + '/api/runner/context';
    const denied = await guest.request.post(endpoint, { data: body });
    assert.equal(denied.status(), 403);
    assert.doesNotMatch(await denied.text(), /PRIVATE_|exclusions/);
    await guest.close();
    await dialog.getByText('Cancel plan').press('Enter');
    await dialog.locator('[data-control="preview"]').waitFor();
    await preview();
    db.setChannelMember('general', 'captain', 'kick');
    await dialog.locator('[data-control="confirm"]').press('Enter');
    await dialog.getByText(/Close and reopen/).waitFor();
    assert.equal(store.getSession(uid, 'general').recovery_json, '');
    assert.equal(store.history().length, 0);
    assert.equal(r.runner.contextPolicies.size, 0);
    assert.deepEqual(errors, []);
  });

for (const engine of [chromium, webkit])
  test(`${engine.name()} · manual marker supports owner supersession without a session`, async (t) => {
    const r = await runnerRoom(1);
    t.after(r.close);
    const { store } = r.runner,
      { uid, model } = r.runner.agents.get('captain').config;
    const post = (body) => r.hub.db.postMessage({ sender: 'human', channel: 'general', body });
    post('Preserve original');
    store.setSession(uid, 'captain', 'codex', 'sample', '', 'general', null, 'v1');
    store.finishSessionTurn(uid, 'general', 'sample', 'v1', {
      usage_live: { model, contextUsed: 100, contextWindow: 100000, contextWindowSource: 'provider' },
    });
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 820 } });
    page.setDefaultTimeout(5000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.addInitScript(() => {
      localStorage.setItem('ahub_workspace_mode_v1', 'full');
      localStorage.setItem('ahub_composer_options', '1');
    });
    await page.goto(r.url);
    if (await page.isVisible('#closeOnboardingBtn')) await page.click('#closeOnboardingBtn');
    await page.locator('[data-context-agent="captain"]:visible').first().press('Enter');
    const panel = page.locator('#turnActionDialog');
    await panel.getByText(/Pin essential replies/).waitFor();
    await panel.getByRole('button', { name: 'Restart session' }).press('Enter');
    await panel.waitFor({ state: 'hidden' });
    assert.ok(store.pendingRestart(uid, 'general', 'default'));
    assert.equal(store.history().length, 0);
    const old = post('@captain '.padEnd(33999, 'x')),
      later = post('Use shorter instruction instead');
    await page.reload();
    await page.locator('[data-context-agent="captain"]:visible').first().press('Enter');
    await panel.getByText(/Restart blocked/).waitFor();
    assert.equal(await panel.locator('[type=submit]').count(), 0);
    await panel.locator('summary').press('Enter');
    await panel.locator(`[data-choice="${old.seq}"]`).selectOption('superseded');
    await panel.getByLabel(`Replacement for #${old.seq}`).fill(String(later.seq));
    await panel.locator('[data-control=preview]').press('Enter');
    await panel.locator('[data-consent]').press('Space');
    await panel.locator('summary').press('Enter');
    await panel.locator(`[data-source="${later.seq}"]`).press('Enter');
    await panel.waitFor({ state: 'hidden' });
    await page.locator('[data-context-agent="captain"]:visible').first().press('Enter');
    await panel.locator('summary').press('Enter');
    assert.equal(await panel.locator(`[data-choice="${old.seq}"]`).inputValue(), 'superseded');
    assert.equal(await panel.getByLabel(`Replacement for #${old.seq}`).inputValue(), String(later.seq));
    await panel.locator('[data-control=preview]').press('Enter');
    await panel.locator('[data-consent]').waitFor();
    assert.ok(await panel.locator('[data-control=confirm]').isDisabled());
    await panel.locator('[data-consent]').press('Space');
    await panel.locator('[data-control=confirm]').press('Enter');
    await panel.getByText(/Plan saved/).waitFor();
    await panel.locator('[data-control=cancel]').press('Enter');
    await panel.getByText(/Restart blocked/).waitFor();
    assert.equal(store.history().length, 0);
  });
