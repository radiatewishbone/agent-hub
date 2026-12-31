import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { runnerRoom } from '../helpers/runner-room.mjs';

for (const engine of [chromium, webkit])
  test(`${engine.name()} • explicit message links, stale proposals and owner acknowledgement`, async (t) => {
    const r = await runnerRoom(0);
    t.after(r.close);
    const { db, runtime } = r.hub;
    db.ensureChannel('general');
    const chat = db.postMessage({ sender: 'human', body: '@all ' + 'a'.repeat(8100) });
    const proposal = (body) => db.postMessage({ sender: 'human', body, kind: 'proposal', subject: 'Review' });
    const first = proposal('First proposal');
    for (let i = 0; i < 10; i++) proposal('Next ' + i);
    const latest = db.getLatestSeq();
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(7000);
    await page.request.post(r.url + '/api/auth/login', { data: { token: r.token } });
    await page.request.post(r.url + '/api/onboarding/dismiss', { data: {} });
    await page.addInitScript(() => localStorage.setItem('ahub_workspace_mode_v1', 'full'));
    const errors = [],
      actions = [],
      reads = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.pathname !== '/api/tasks') return;
      if (req.method() === 'POST') actions.push(req.postDataJSON());
      if (url.searchParams.has('sources')) reads.push(url.search);
    });
    await page.goto(r.url);
    const panel = page.locator('#tkSources');
    const summary = panel.locator('summary');
    const enter = (selector) => page.locator(selector).press('Enter');
    const offer = async (result) => {
      await enter('#tkNew:enabled');
      await page.fill('#tkDetail [name=result]', result);
      await page.fill('#tkDetail [name=criteria]', 'Independent check');
    };
    await page.waitForSelector('#tasksBtn:enabled');
    await enter('#tasksBtn');
    await offer('Manual draft');
    assert.equal(reads.length, 0);
    await summary.press('Enter');
    await enter('#tkSources [data-before]:not([data-before=""])');
    await panel.getByText('First proposal').waitFor();
    await enter('#tkSources [data-use]');
    assert.equal(await page.inputValue('#tkDetail [name=target]'), '');
    assert.deepEqual(actions, []);
    db.editMessage(first.seq, { body: '<em>Revised</em>' });
    const stale = page.waitForResponse((res) => res.url().endsWith('/api/tasks') && res.request().method() === 'POST');
    await enter('[data-action=offer]');
    assert.equal((await stale).status(), 409);
    await page.waitForSelector('#tkBoard:not([inert])');
    assert.equal(await page.inputValue('#tkDetail [name=result]'), 'Manual draft');
    await summary.press('Enter');
    await enter('#tkSources [data-before=""]');
    await enter('#tkSources [data-before]:not([data-before=""])');
    await panel.getByText('<em>Revised</em>').waitFor();
    await enter('#tkSources [data-use]');
    await enter('[data-action=offer]');
    await summary.filter({ hasText: /Linked source/ }).waitFor();
    assert.equal(actions[1].source.seq, first.seq);
    assert.notEqual(actions[1].source.stamp, actions[0].source.stamp);
    assert.equal(actions[1].result, 'Manual draft');
    await page.fill('#tkDetail textarea', 'Retain this draft');
    db.decideProposal(first.seq, { decision: 'approved' });
    const changed = db.decideProposal(first.seq, { decision: 'changes_requested', note: 'Check the empty case' });
    runtime.broadcastEvent('message_updated', changed.message);
    await page
      .locator('#tkList')
      .getByText(/Source changed/)
      .waitFor();
    assert.equal(await page.inputValue('#tkDetail textarea'), 'Retain this draft');
    assert.equal(await page.evaluate(() => document.activeElement.name), 'note');
    await enter('#tkRefresh');
    await summary.filter({ hasText: /Source changed/ }).waitFor();
    await summary.press('Enter');
    await panel.getByText('<em>Revised</em>').waitFor();
    await panel.getByText(/Check the empty case/).waitFor();
    assert.equal(await panel.locator('ol li').count(), 2);
    assert.match(await panel.locator('ol li').first().innerText(), /approved/);
    assert.match(await panel.locator('ol li').last().innerText(), /changes_requested/);
    await enter('[data-action=ack-source]');
    await page.waitForSelector('#tkSources:not([open])');
    assert.doesNotMatch(await summary.innerText(), /Source changed/);
    await offer('Existing task');
    await enter('[data-action=offer]');
    await page.locator('#tkDetail h2').filter({ hasText: 'Existing task' }).waitFor();
    await page.setViewportSize({ width: 390, height: 820 });
    await summary.press('Enter');
    const lookup = panel.getByLabel('Message number');
    await lookup.fill('#' + String(first.seq).padStart(3, '0'));
    await lookup.press('Enter');
    await panel.getByRole('button', { name: 'Open linked task' }).waitFor();
    await lookup.fill('#' + chat.seq);
    await lookup.press('Enter');
    await enter('[data-action=link]');
    assert.equal(actions.length, 4);
    assert.equal(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    await panel.getByRole('checkbox').check();
    await enter('[data-action=link]');
    await summary.filter({ hasText: /Linked source/ }).waitFor();
    assert.equal(actions.at(-1).source.seq, chat.seq);
    db.deleteMessage(chat.seq);
    runtime.broadcastEvent('message_deleted', db.getMessage(chat.seq));
    await summary.filter({ hasText: /Source changed/ }).waitFor();
    await summary.press('Enter');
    await panel.getByText(/Source unavailable/).waitFor();
    await enter('[data-action=ack-source]');
    await page.waitForSelector('#tkSources:not([open])');
    assert.doesNotMatch(await summary.innerText(), /Source changed/);
    assert.deepEqual(
      actions.map((a) => a.action),
      ['offer', 'offer', 'ack-source', 'offer', 'link', 'ack-source'],
    );
    await offer('Unsaved');
    await summary.press('Enter');
    await lookup.fill('#' + String(first.seq).padStart(3, '0'));
    await lookup.press('Enter');
    page.once('dialog', (d) => d.accept());
    await panel.getByRole('button', { name: 'Open linked task' }).press('Enter');
    await page.locator('#tkDetail h2:focus').filter({ hasText: 'Manual draft' }).waitFor();
    db.upsertAgent({ id: 'successor', status: 'online' });
    db.createParticipantToken({ agent_id: 'successor' });
    await page.fill('#tkDetail [name=target]', 'successor');
    let prompt;
    page.once('dialog', (d) => {
      prompt = d.message();
      return d.accept();
    });
    await enter('[data-action=transfer]');
    await page.locator('#tkList').getByText(/For @successor/).waitFor();
    assert.match(prompt, /decline/i);
    await page.selectOption('#tkOwner', 'successor');
    await page.check('#tkBlocked');
    await page.locator('#tkList').getByText(/Manual draft/).waitFor();
    assert.equal(await page.locator('#tkList button').count(), 1);
    const room = { workspace: 'default', channel: 'general' };
    const { id } = actions.at(-1);
    const { task } = runtime.tasks.read({ ...room, id }, { boundAgent: 'successor' });
    await runtime.tasks.command({
      ...room, id, op: 'decline', action: 'decline', revision: task.revision, owner_uid: null,
    }, { boundAgent: 'successor' });
    await page.locator('#tkList').getByText(/Open offer/).first().waitFor();
    await page.selectOption('#tkOwner', db.defaultHuman);
    await page.locator('#tkList').getByText(/Manual draft/).waitFor();
    assert.equal(db.getLatestSeq(), latest);
    assert.deepEqual(errors, []);
  });
