import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { connectHost } from '../packages/protocol/dist/client.js';
import { byId, childModel, createWorld, delay, globalAction, loadPane, node, sessionNode, until } from './fixtures/pane-browser/world.mjs';

// pi-pane M3 插件界面与 agora 的浏览器联调。运行方式见 docs/development.md 的“pane 浏览器联调”。
const pane = await loadPane();
const treeRow = (page, id) => page.locator(`[data-testid="tree-node"][data-node-id="${id}"]`);
const skip = pane ? false : '未设置 AGORA_PANE_DIR，跳过 pi-pane 浏览器联调';

async function audit(w, target) { return (await w.get(`/v1/audit?target=${encodeURIComponent(target)}&limit=200`)).items; }
/** 同一提问被另一个标签页先处理时的提示：宿主拦下重复提交或插件得到 alreadyHandled。 */
const HANDLED_ELSEWHERE = /已在别处处理|已在其他标签页处理/;
let spawnKey = 0;
/** 以 host:pane 身份经 HTTP 创建用户任务（与插件“创建任务”动作同一端点），返回任务摘要。 */
async function spawnTask(w, title, prompt = title) {
  const reply = await w.api.request('POST', '/v1/tasks', { model: childModel, profile: 'explore', thinking: 'off', title, prompt, cwd: w.f.cwd },
    { idempotencyKey: `browser-spawn-${++spawnKey}` });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  return reply.body;
}
const ask = (id, question, options) => ({ segments: [{ type: 'toolCall', name: 'agora_request',
  arguments: { action: 'ask', waitSeconds: 240, questions: [{ id, question, options: options.map(label => ({ label })), allowCustom: false }] } }] });
async function openRequests(w) { return (await w.get('/v1/requests?state=open')).items.filter(item => item.targetId === 'user'); }

/** 打开待处理区中的提问表单并选择一个选项。 */
async function fillQuestion(page, title, option) {
  await byId(page, 'pending-item').filter({ hasText: title }).click();
  await byId(page, 'form-dialog').filter({ hasText: title }).waitFor();
  await byId(page, 'form-option').filter({ hasText: option }).click();
}

test('两个标签页同时提交子代理转给用户的同一提问：只有一个生效，另一个显示已在别处处理', { timeout: 150_000, skip }, async t => {
  const w = await createWorld(t, pane, { allowedErrors: [/status of 409/],
    childScript: { turns: [ask('plan', '选择方案甲还是乙？', ['甲', '乙'])], fallback: { segments: [{ type: 'text', text: '收到答复，继续执行' }] } } }); if (!w) return;
  await w.startDaemon(); await w.startPane();
  const a = await w.device();
  await byId(a.page, 'plugin-roots').filter({ hasText: 'pi-agora' }).waitFor();
  const task = await spawnTask(w, '需要用户决定的任务');
  const [request] = await until(async () => { const items = await openRequests(w); return items.length === 1 && items; }, 30_000);
  assert.equal(request.taskId, task.taskId);
  const other = await w.tab(a.context);
  const title = '提问：选择方案甲还是乙？';
  for (const page of [a.page, other]) await fillQuestion(page, title, '乙');
  // 同时提交同一 revision：只有一个提交生效，另一个得到“已在别处处理”。
  await Promise.all([a.page, other].map(page => byId(page, 'form-submit').click()));
  const loser = await until(async () => {
    for (const page of [a.page, other]) if (await byId(page, 'toast').filter({ hasText: HANDLED_ELSEWHERE }).count()) return page;
    return null;
  });
  const winner = loser === a.page ? other : a.page;
  await byId(winner, 'form-dialog').waitFor({ state: 'detached' });
  await until(async () => (await w.get(`/v1/requests/${request.id}`)).state === 'answered', 20_000);
  const answered = await w.get(`/v1/requests/${request.id}`);
  assert.deepEqual(answered.answers, [{ id: 'plan', selected: ['乙'] }]);
  assert.equal(answered.answeredBy, 'user');
  assert.deepEqual(answered.answeredVia, { requestedBy: 'host:pane' });
  const applied = (await audit(w, request.id)).filter(row => row.action === 'agora.request.answer' && row.outcome === 'applied');
  assert.equal(applied.length, 1, 'daemon 只执行一次答复');
  assert.equal(applied[0].requested_by, 'host:pane');
  for (const page of [a.page, other]) {
    await until(async () => await byId(page, 'pending-item').filter({ hasText: title }).count() === 0);
    assert.equal(await byId(page, 'presence-dialog').count(), 0, '提交过程中没有任何确认框');
  }
  // 子代理的提问工具取得答复后继续执行到完成。
  await until(async () => (await w.get(`/v1/tasks/${task.taskId}`)).status === 'completed', 30_000);
});

test('转给用户的提问出现在待处理区，用户在浏览器里提交后直接生效，没有确认框', { timeout: 150_000, skip }, async t => {
  const w = await createWorld(t, pane, { childScript: { turns: [ask('go', '是否继续部署？', ['继续', '暂停'])], fallback: { segments: [{ type: 'text', text: '收到答复，继续部署' }] } } }); if (!w) return;
  await w.startDaemon(); await w.startPane();
  const { page } = await w.device();
  await byId(page, 'plugin-roots').filter({ hasText: 'pi-agora' }).waitFor();
  const task = await spawnTask(w, '部署任务');
  const [request] = await until(async () => { const items = await openRequests(w); return items.length === 1 && items; }, 30_000);
  assert.equal(request.taskId, task.taskId);
  const title = '提问：是否继续部署？';
  // 提问表单关联发起任务的会话节点：待处理条目显示任务标题，树节点显示待处理标记。
  await byId(page, 'pending-item').filter({ hasText: title }).filter({ hasText: '部署任务' }).waitFor();
  await treeRow(page, sessionNode(task.agoraSessionId)).locator('[data-testid="node-pending"]').waitFor();
  await fillQuestion(page, title, '继续');
  await byId(page, 'form-submit').click();
  await byId(page, 'form-dialog').waitFor({ state: 'detached' });
  assert.equal(await byId(page, 'presence-dialog').count(), 0, '提交后没有确认框');
  const answered = await until(async () => { const value = await w.get(`/v1/requests/${request.id}`); return value.state === 'answered' && value; }, 20_000);
  assert.deepEqual(answered.answers, [{ id: 'go', selected: ['继续'] }]);
  assert.equal(answered.answeredBy, 'user');
  assert.equal(answered.answeredVia.requestedBy, 'host:pane');
  const rows = (await audit(w, request.id)).filter(row => row.action === 'agora.request.answer');
  assert.deepEqual(rows.map(row => [row.outcome, row.requested_by]), [['applied', 'host:pane']]);
  await until(async () => await byId(page, 'pending-item').filter({ hasText: title }).count() === 0);
  await treeRow(page, sessionNode(task.agoraSessionId)).locator('[data-testid="node-pending"]').waitFor({ state: 'detached' });
  // 子代理收到答复后继续执行到完成。
  await until(async () => (await w.get(`/v1/tasks/${task.taskId}`)).status === 'completed', 30_000);
});

test('超过单树封顶的增额由 agora CLI 直接生效，浏览器待处理区不出现任何表单', { timeout: 150_000, skip }, async t => {
  const w = await createWorld(t, pane, { childScript: { fallback: { segments: [{ type: 'text', text: '长时间运行' }, { type: 'hang' }] } } }); if (!w) return;
  await w.startDaemon(); await w.startPane();
  const { page } = await w.device();
  await byId(page, 'plugin-roots').filter({ hasText: 'pi-agora' }).waitFor();
  // 把默认预算调小，单树封顶随之变为 1,000 × 2 = 2,000。
  const lowered = await w.api.request('POST', '/v1/settings/taskLimitDefaults', { value: { maxTokens: 1_000 } });
  assert.equal(lowered.status, 200, JSON.stringify(lowered.body));
  const { agentLimitCap, taskLimitDefaults } = await w.get('/v1/settings');
  const cap = taskLimitDefaults.maxTokens * agentLimitCap.perTaskFactor;
  assert.equal(cap, 2_000);
  const task = await spawnTask(w, '召集人为用户的任务');
  await until(async () => (await w.get(`/v1/tasks/${task.taskId}`)).status === 'running', 30_000);
  assert.equal(w.daemon.store.task(task.taskId).convener_id, 'user');
  assert.equal(w.daemon.store.task(task.taskId).max_tokens, 1_000);
  // pane 界面没有增额入口，增额由 CLI 发起。
  assert.equal(w.server.plugins.runtime.get('agora').actions.list().some(action => /limits/.test(action.id)), false);
  const cli = await connectHost({ home: w.home, as: 'host:cli', autoStart: false });
  t.after(() => cli.close());
  const response = await fetch(`${w.daemon.url}/v1/tasks/${task.taskId}/limits`, { method: 'POST',
    headers: { 'Agora-Protocol': '1', Authorization: `Bearer ${cli.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxTokens: 5_000 }), signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  assert.ok(5_000 > cap, '增额超过单树封顶');
  assert.equal(w.daemon.store.task(task.taskId).max_tokens, 5_000, '任务预算已更新');
  assert.deepEqual(w.daemon.store.all("SELECT tokens,granted_as FROM budget_grants WHERE resource_id=? ORDER BY created_at", task.taskId).map(row => ({ ...row })).at(-1),
    { tokens: 4_000, granted_as: 'user' }, '按用户授予记账');
  const rows = (await audit(w, task.taskId)).filter(row => row.action === 'agora.task.limits');
  assert.deepEqual(rows.map(row => [row.outcome, row.requested_by]), [['applied', 'host:cli']]);
  // 浏览器待处理区始终没有表单：等插件处理完这次变更后再检查。
  await delay(2_000);
  assert.equal(await byId(page, 'pending-item').count(), 0, '待处理区没有任何表单');
  assert.equal(await byId(page, 'presence-dialog').count(), 0);
});

/** 经“＋”菜单的“创建任务”表单创建用户任务；插件返回 openNodeId 后界面打开该任务会话。 */
async function spawnFromForm(w, page, title, prompt) {
  await globalAction(page, '创建任务');
  const form = byId(page, 'form-dialog').filter({ hasText: '任务书' });
  await form.waitFor();
  const field = id => form.locator(`[data-testid="form-field"][data-field-id="${id}"]`);
  await field('model').locator('input').fill(childModel);
  await field('thinking').locator('select').selectOption('off');
  await field('cwd').locator('input').fill(w.f.cwd);
  await field('title').locator('input').fill(title);
  await field('prompt').locator('textarea').fill(prompt);
  await byId(page, 'form-submit').click();
  await byId(page, 'plugin-title').filter({ hasText: title }).waitFor();
  const id = await byId(page, 'plugin-session').getAttribute('data-node-id');
  return id.slice('agora:session:'.length);
}
const assistantTexts = entries => entries.filter(entry => entry.message?.role === 'assistant')
  .map(entry => entry.message.content.filter(block => block.type === 'text').map(block => block.text).join(''));

test('子会话流式输出时浏览器断网再恢复：只显示一份与 daemon 记录逐字一致的完整输出', { timeout: 120_000, skip }, async t => {
  const reply = '子代理流式输出断网验收：' + '甲乙丙丁戊己庚辛壬癸'.repeat(8) + '结束。';
  const w = await createWorld(t, pane, { allowedErrors: [/net::ERR_INTERNET_DISCONNECTED/],
    childScript: { fallback: { segments: [{ type: 'text', chunks: [...reply].map(text => ({ text, delayMs: 80 })) }] } } }); if (!w) return;
  await w.startDaemon(); await w.startPane();
  const { page, context } = await w.device();
  await byId(page, 'plugin-roots').filter({ hasText: 'pi-agora' }).waitFor();
  const id = await spawnFromForm(w, page, '流式输出任务', '请慢慢输出');
  await page.waitForFunction(() => document.querySelector('[data-testid="plugin-session"] [data-testid="streaming"]')?.textContent.includes('断网验收'));
  await context.setOffline(true);
  const seen = (await page.evaluate(() => document.querySelector('[data-testid="streaming"]')?.textContent ?? '')).trim();
  assert.ok(seen.length < reply.length && reply.startsWith(seen), '断网时浏览器只显示了部分输出');
  await byId(page, 'net-banner').waitFor();
  // 离线期间 daemon 继续记录流式事件：游标至少前进十步。
  const cut = await w.get(`/v1/sessions/${id}/snapshot`);
  await until(async () => (await w.get(`/v1/sessions/${id}/snapshot`)).cursor.seq > cut.cursor.seq + 10, 20_000, 100);
  assert.equal(await page.evaluate(() => document.querySelector('[data-testid="streaming"]')?.textContent.trim() ?? ''), seen, '离线期间浏览器没有收到新内容');
  await context.setOffline(false);
  await until(async () => (await w.get(`/v1/sessions/${id}`)).status === 'completed', 30_000);
  // 会话状态先于最后一条助手消息出现在快照中，等快照含有助手输出后再比对。
  const final = await until(async () => {
    const snapshot = await w.get(`/v1/sessions/${id}/snapshot`);
    return assistantTexts(snapshot.entries).length > 0 && snapshot;
  }, 20_000, 100);
  assert.deepEqual(assistantTexts(final.entries), [reply], 'daemon 记录一份完整输出');
  await page.waitForFunction(expected => {
    const view = document.querySelector('[data-testid="plugin-session"]');
    const items = view?.querySelectorAll('[data-testid="assistant-message"]') ?? [];
    return items.length === 1 && items[0].textContent.trim() === expected && !view.querySelector('[data-testid="streaming"]') && !view.querySelector('[data-testid="unfinished"]');
  }, reply, { timeout: 20_000 });
  const shown = await page.locator('[data-testid="plugin-session"] [data-testid="assistant-message"]').allTextContents();
  assert.deepEqual(shown.map(text => text.trim()), assistantTexts(final.entries), '界面与 daemon 记录逐字一致，不重不漏');
});

const BUDGET_BANNER = '预算配置已在磁盘上放宽';
const bannerOf = (page, title) => byId(page, 'global-banner').filter({ hasText: title });
async function bannerTitles(page) { return (await byId(page, 'banner-title').allTextContents()).sort(); }
async function expectBanners(pages, titles, unavailable = false) {
  for (const page of pages) {
    await until(async () => JSON.stringify(await bannerTitles(page)) === JSON.stringify([...titles].sort()), 40_000);
    for (const title of titles) {
      await until(async () => (await bannerOf(page, title).locator('[data-testid="banner-unavailable"]').count()) === (unavailable ? 1 : 0), 20_000);
      // 横幅没有关闭按钮：只有展开/收起和插件声明的“我已知悉”。
      for (const text of await bannerOf(page, title).locator('button').allTextContents()) assert.ok(['展开', '收起', '我已知悉'].includes(text), `横幅上不应有按钮“${text}”`);
    }
  }
}
/** 展开横幅，返回正文与动作按钮。 */
async function expand(page, title) {
  const banner = bannerOf(page, title);
  if (!await banner.locator('.g-banner-body').count()) await banner.locator('.g-banner-line').click();
  return banner;
}
/** pi-pane 重启后重新载入页面。 */
async function reload(pages) {
  for (const page of pages) {
    await page.reload();
    await byId(page, 'sidebar').waitFor();
  }
}
const agoraOffline = w => until(() => { try { return w.server.plugins.runtime.get('agora').actions.list().length === 0; } catch { return false; } }, 40_000);
const agoraOnline = w => until(() => { try { return w.server.plugins.runtime.get('agora').actions.list().length > 0; } catch { return false; } }, 40_000);
const budgetConfig = (w, maxTokens) => writeFile(path.join(w.home, 'config.json'), JSON.stringify({ taskLimitDefaults: { maxTokens } }));

test('预算配置警告横幅：所有标签页可见、不能关闭，跨 pi-pane 重启、daemon 重启、插件停用和加载失败保留；知悉后消失，旧 revision 的知悉被拒', { timeout: 300_000, skip }, async t => {
  // pi-pane 停止期间页面的请求连接被拒；旧 revision 的知悉返回 409。
  const w = await createWorld(t, pane, { allowedErrors: [/status of 50[234]/, /status of 409/, /net::ERR_CONNECTION_REFUSED/] }); if (!w) return;
  await w.startDaemon(); await w.startPane();
  const { page, context } = await w.device();
  await byId(page, 'plugin-roots').filter({ hasText: 'pi-agora' }).waitFor();
  const tabs = [page, await w.tab(context)];
  // 停止 daemon，在 config.json 中放宽预算后启动。
  await w.restartDaemon(() => budgetConfig(w, 60_000_000));
  await expectBanners(tabs, [BUDGET_BANNER]);
  const alerts = await w.get('/v1/security/alerts');
  assert.deepEqual(alerts.items.map(item => item.kind), ['budget-config-changed']);
  const first = alerts.items[0];
  const recorded = (await w.get('/v1/audit?limit=200')).items.filter(row => row.action === 'security.state_alert' && row.outcome === 'alert');
  assert.ok(recorded.some(row => JSON.parse(row.details).kind === 'budget-config-changed'), '审计记录预算警告');
  assert.deepEqual(await (await expand(tabs[0], BUDGET_BANNER)).locator('[data-testid="banner-action"]').allTextContents(), ['我已知悉']);
  await bannerOf(tabs[0], BUDGET_BANNER).locator('.g-banner-line').click();

  // daemon 停止期间重启 pi-pane：横幅来自 pi-pane 的持久记录，插件无法从 daemon 重新读取。
  await w.stopDaemon(); await agoraOffline(w);
  await w.stopPane(); await w.startPane();
  await reload(tabs);
  await agoraOffline(w);
  await expectBanners(tabs, [BUDGET_BANNER]);
  await w.startDaemon(); await agoraOnline(w);
  await expectBanners(tabs, [BUDGET_BANNER]);

  // 插件停用：横幅保留并标明来源插件不可用，动作不可用。
  await w.server.plugins.runtime.stop('agora');
  await expectBanners(tabs, [BUDGET_BANNER], true);
  assert.equal(await (await expand(tabs[0], BUDGET_BANNER)).locator('[data-testid="banner-action"]').isDisabled(), true);
  await bannerOf(tabs[0], BUDGET_BANNER).locator('.g-banner-line').click();
  // 插件加载失败：插件数据目录中的幂等记录损坏时启用失败，横幅同样保留并标明不可用。
  const identities = path.join(w.f.root, 'pane', 'plugins', 'agora', 'operation-identities.json');
  await w.stopPane();
  await writeFile(identities, '{');
  await w.startPane();
  assert.equal(w.plugin().state, 'failed');
  await reload(tabs);
  await expectBanners(tabs, [BUDGET_BANNER], true);
  await rm(identities);
  await w.stopPane(); await w.startPane();
  await reload(tabs);
  assert.equal(w.plugin().state, 'active');
  await expectBanners(tabs, [BUDGET_BANNER]);

  // 再次在磁盘上放宽预算：警告 revision 提升，按旧 revision 的知悉被拒，横幅保留并显示新版本。
  await w.restartDaemon(() => budgetConfig(w, 70_000_000)); await agoraOnline(w);
  const second = await until(async () => { const value = (await w.get('/v1/security/alerts')).items.find(item => item.kind === 'budget-config-changed'); return value?.revision > first.revision && value; });
  assert.equal(second.alertId, first.alertId);
  const stale = await w.api.request('POST', `/v1/security/alerts/${first.alertId}/acknowledge`, { revision: first.revision }, { idempotencyKey: 'stale-ack' });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.error.code, 'conflict');
  assert.ok((await audit(w, first.alertId)).some(row => row.action === 'agora.security.acknowledge' && row.outcome === 'rejected' && row.reason === 'conflict'), '旧 revision 的知悉被拒并写审计');
  for (const tab of tabs) await (await expand(tab, BUDGET_BANNER)).locator('.g-banner-body').filter({ hasText: `警告版本：${second.revision}` }).waitFor();
  await expectBanners(tabs, [BUDGET_BANNER]);

  // 在浏览器里点“我已知悉”直接确认，没有确认框；横幅在所有标签页消失。
  await (await expand(tabs[1], BUDGET_BANNER)).locator('[data-testid="banner-action"]').click();
  await byId(tabs[1], 'form-dialog').filter({ hasText: `警告版本：${second.revision}` }).waitFor();
  await byId(tabs[1], 'form-submit').click();
  await byId(tabs[1], 'form-dialog').waitFor({ state: 'detached' });
  assert.equal(await byId(tabs[1], 'presence-dialog').count(), 0, '确认知悉没有确认框');
  await expectBanners(tabs, []);
  const applied = (await audit(w, first.alertId)).filter(row => row.action === 'agora.security.acknowledge' && row.outcome === 'applied');
  assert.deepEqual(applied.map(row => row.requested_by), ['host:pane']);
  // 配置没有再变化时，daemon 重启不会让横幅重新出现。
  await w.restartDaemon(); await agoraOnline(w);
  await delay(2_000);
  await expectBanners(tabs, []);
});

const STATUS_TEXT = { completed: '已完成', running: '运行中', interrupted: '已中断', stopped: '已停止', failed: '失败', waiting_decision: '等待中', created: '等待中' };
/** 侧栏中 agora 任务节点的标识、状态与可用性，与 daemon 的会话列表逐项比较。 */
async function sidebarMatchesDaemon(w, page) {
  return until(async () => {
    const items = (await w.get('/v1/sessions?limit=200')).items.filter(item => item.taskId);
    const expected = Object.fromEntries(items.map(item => [sessionNode(item.agoraSessionId), `${item.title}|${STATUS_TEXT[item.status] ?? item.status}|online`]));
    const rows = await page.locator('[data-testid="tree-node"][data-node-id^="agora:session:"]').evaluateAll(elements => elements.map(element =>
      [element.dataset.nodeId, `${element.getAttribute('title').split('\n')[0]}|${element.getAttribute('title').split('\n')[1].split('：')[0]}|${/\bav-(\w+)/.exec(element.className)[1]}`]));
    const actual = Object.fromEntries(rows);
    return rows.length === items.length && JSON.stringify(actual, Object.keys(actual).sort()) === JSON.stringify(expected, Object.keys(expected).sort()) && actual;
  }, 40_000, 100);
}

test('daemon 重启和变更流过期后，侧栏树 reset 并与 daemon 一致', { timeout: 240_000, skip }, async t => {
  const done = { segments: [{ type: 'text', text: '完成' }] };
  const w = await createWorld(t, pane, { allowedErrors: [/status of 50[234]/, /net::ERR_INTERNET_DISCONNECTED/],
    childScript: { turns: [done, done, { segments: [{ type: 'text', text: '长时间运行' }, { type: 'hang' }] }], fallback: done } }); if (!w) return;
  await w.startDaemon(); await w.startPane();
  const { page, context } = await w.device();
  const finished = [];
  for (const title of ['已完成任务一', '已完成任务二']) {
    const task = await spawnTask(w, title); finished.push(task);
    await until(async () => (await w.get(`/v1/tasks/${task.taskId}`)).status === 'completed', 30_000);
  }
  const running = await spawnTask(w, '运行中的任务');
  await until(async () => (await w.get(`/v1/tasks/${running.taskId}`)).status === 'running', 30_000);
  await sidebarMatchesDaemon(w, page);

  // daemon 强制停止：插件离线时树 reset 为只读存档；重启后运行中的任务变为中断，树再次 reset 并与 daemon 一致。
  await w.stopDaemon(); await agoraOffline(w);
  await until(async () => (await page.locator('[data-testid="tree-node"][data-node-id^="agora:session:"].av-archived').count()) === 3, 30_000);
  await w.startDaemon(); await agoraOnline(w);
  assert.equal((await w.get(`/v1/tasks/${running.taskId}`)).status, 'interrupted');
  const restarted = await sidebarMatchesDaemon(w, page);
  assert.equal(restarted[sessionNode(running.agoraSessionId)], '运行中的任务|已中断|online');

  // 对照：短暂断网后浏览器按原游标续订，不重新取树快照。
  const snapshots = [];
  page.on('request', request => { if (request.url().endsWith('/api/plugins/agora/tree/snapshot')) snapshots.push(Date.now()); });
  await context.setOffline(true); await byId(page, 'net-banner').waitFor();
  await context.setOffline(false); await byId(page, 'net-banner').waitFor({ state: 'detached' });
  await delay(1_500);
  assert.equal(snapshots.length, 0, '游标仍有效时不 reset');
  // 断网期间产生新的变更，并按保留期清理掉浏览器游标之后的变更：重连时的续订得到 reset，浏览器重取快照。
  const { changesCursor, pruneChanges, readChanges } = await import('../packages/daemon/dist/changes.js');
  const before = changesCursor(w.daemon.store);
  await context.setOffline(true); await byId(page, 'net-banner').waitFor();
  const late = await spawnTask(w, '断网期间完成的任务');
  await until(async () => (await w.get(`/v1/tasks/${late.taskId}`)).status === 'completed', 30_000);
  // 保留期要求超过十万条且早于七天：写入占位变更，再以八天后的时间执行 daemon 的清理函数。
  w.daemon.store.transaction(() => { for (let index = 0; index < 101_000; index++) w.daemon.store.change('security', 'retention-filler'); });
  assert.ok(pruneChanges(w.daemon.store, Date.now() + 8 * 86_400_000) > 0);
  assert.equal(readChanges(w.daemon.store, before.epoch, before.seq).reset, true, '浏览器持有的游标已过期');
  await context.setOffline(false); await byId(page, 'net-banner').waitFor({ state: 'detached' });
  await until(() => snapshots.length > 0, 30_000);
  const expired = await sidebarMatchesDaemon(w, page);
  assert.equal(expired[sessionNode(late.agoraSessionId)], '断网期间完成的任务|已完成|online');
});

const mainSpawn = (id, title) => ({ segments: [{ type: 'toolCall', id, name: 'agora_task',
  arguments: { action: 'spawn', model: childModel, profile: 'explore', thinking: 'off', title, prompt: `${title}：请执行` } }] });
const say = text => ({ segments: [{ type: 'text', text }] });

test('主会话派出的子任务：树、工具卡片链接、通知卡片、显示名称、唯一停止入口；接管后打开的会话及时开放输入、停止与返工；冷历史', { timeout: 240_000, skip }, async t => {
  const w = await createWorld(t, pane, { mainAgora: true, allowedErrors: [/status of 50[234]/],
    mainScript: { turns: [mainSpawn('call-quick', '快速子任务'), say('已派出快速子任务'), say('收到完成通知'), mainSpawn('call-long', '长时间子任务'), say('已派出长时间子任务')], fallback: say('好的') },
    childScript: { turns: [say('快速完成'), { segments: [{ type: 'text', text: '长时间处理中' }, { type: 'hang' }] }], fallback: say('返工完成') } }); if (!w) return;
  await w.startDaemon(); await w.startPane();
  const { page } = await w.device();
  await byId(page, 'plugin-roots').filter({ hasText: 'pi-agora' }).waitFor();

  // 主会话经 agora_task 派出子任务，完成通知以 agora:notice 卡片注入主会话。
  await pane.web.newSession(page, w.f);
  await pane.web.send(page, '请派一个快速子任务');
  const mainId = await byId(page, 'chat').getAttribute('data-session-id');
  const quick = await until(async () => (await w.get('/v1/tasks?scope=all')).items.find(item => item.title === '快速子任务'), 30_000);
  await until(async () => (await w.get(`/v1/tasks/${quick.taskId}`)).status === 'completed', 30_000);
  const quickNode = sessionNode(quick.agoraSessionId);
  const notice = page.locator('[data-testid="custom-message"][data-custom-type="agora:notice"]');
  await page.getByText('收到完成通知').waitFor({ timeout: 40_000 });
  // 通知只注入一条：界面只显示一张卡片，并使用插件声明的“agora 通知”渲染器。
  await notice.filter({ hasText: 'agora 通知' }).waitFor();
  assert.equal(await notice.count(), 1);
  await page.reload(); await byId(page, 'chat').waitFor();
  // 插件目录晚于条目到达时，已显示的卡片随之改用插件渲染器。
  await notice.filter({ hasText: 'agora 通知' }).waitFor();
  assert.equal(await page.locator('[data-testid="custom-message"]').count(), 1, '刷新后仍只有一张通知卡片');
  // 子任务节点挂在主会话下：插件树的父节点是该主会话。
  const tree = await w.server.plugins.runtime.get('agora').tree.snapshot({ openNodeIds: [], recentSince: new Date(Date.now() - 86_400_000).toISOString() });
  assert.equal(tree.nodes.find(item => item.id === quickNode).parentId, `pane:session:${mainId}`);
  // 子任务结束后主会话行折叠，显示子节点数；展开后列出子任务。
  const mainRow = page.locator(`[data-testid="session-item"][data-node-id="pane:session:${mainId}"]`);
  await mainRow.locator('[data-testid="child-count"]').filter({ hasText: '1 个子节点' }).waitFor();
  await mainRow.locator('[data-testid="twisty"]').click();
  await treeRow(page, quickNode).filter({ hasText: '快速子任务' }).waitFor();
  // 工具卡片链接与通知卡片的节点链接都打开子任务会话，面包屑回到主会话。
  await byId(page, 'tool-node-link').filter({ hasText: '快速子任务' }).click();
  await byId(page, 'plugin-title').filter({ hasText: '快速子任务' }).locator('.src-tag').filter({ hasText: 'pi-agora' }).waitFor();
  await byId(page, 'crumbs').locator('button').filter({ hasText: '请派一个快速子任务' }).click();
  await byId(page, 'chat').waitFor();
  await notice.locator('.card-head').click();
  await notice.locator('[data-testid="custom-node-link"]').click();
  await byId(page, 'plugin-title').filter({ hasText: '快速子任务' }).waitFor();
  await byId(page, 'crumbs').locator('button').filter({ hasText: '请派一个快速子任务' }).click();
  await byId(page, 'chat').waitFor();

  // 第二个子任务长时间运行：由 Agent 管理，打开后只读，只有一个停止入口。
  await pane.web.send(page, '再派一个长时间子任务');
  const long = await until(async () => (await w.get('/v1/tasks?scope=all')).items.find(item => item.title === '长时间子任务' && item.status === 'running'), 30_000);
  const longNode = sessionNode(long.agoraSessionId);
  await byId(page, 'tool-node-link').filter({ hasText: '长时间子任务' }).click();
  await byId(page, 'plugin-session').filter({ hasText: '长时间处理中' }).waitFor();
  await byId(page, 'plugin-readonly').waitFor();
  assert.equal(await byId(page, 'plugin-editor').count(), 0);
  assert.equal(await byId(page, 'plugin-stop').count(), 1, '只读视图只有一个停止按钮');
  assert.deepEqual(await byId(page, 'node-head-action').allTextContents(), ['接管任务'], '停止不再作为节点动作重复出现');
  await treeRow(page, longNode).click({ button: 'right' });
  const menu = await byId(page, 'node-menu').textContent();
  assert.match(menu, /接管任务/); assert.doesNotMatch(menu, /停止任务/);
  await page.keyboard.press('Escape'); await page.mouse.click(900, 400);

  // 接管：确认框和表单提交后直接生效；已打开的会话随后开放输入框和返工动作，停止入口仍只有一个。
  await byId(page, 'node-head-action').filter({ hasText: '接管任务' }).click();
  // 动作的 confirm 由 pi-pane 的应用内确认框承载。
  await byId(page, 'choice-dialog').filter({ hasText: '确定接管此任务' }).locator('[data-choice="ok"]').click();
  await byId(page, 'form-dialog').filter({ hasText: '原 Agent 将不能再管理' }).waitFor();
  await byId(page, 'form-submit').click();
  await byId(page, 'plugin-readonly').waitFor({ state: 'detached' });
  assert.equal(await byId(page, 'presence-dialog').count(), 0, '接管没有在场确认框');
  await byId(page, 'plugin-composer').filter({ hasText: '作为“发送返工指令”提交给 pi-agora' }).waitFor();
  assert.equal(await byId(page, 'plugin-stop').count(), 1);
  assert.deepEqual((await byId(page, 'node-head-action').allTextContents()).sort(), ['发送返工指令']);
  const taken = await w.get(`/v1/sessions/${long.agoraSessionId}`);
  assert.equal(taken.parent.kind, 'user');
  assert.ok((await audit(w, long.taskId)).some(row => row.action === 'agora.task.takeover' && row.outcome === 'applied' && row.requested_by === 'host:pane'));

  // 返工动作表单：运行中提交的返工排队；停止清空队列，被清出的返工原文交还浏览器。
  await byId(page, 'node-head-action').filter({ hasText: '发送返工指令' }).click();
  const steer = byId(page, 'form-dialog').filter({ hasText: '返工指令' });
  await steer.locator('textarea').fill('请补充边界测试');
  await byId(page, 'form-submit').click();
  await byId(page, 'toast').filter({ hasText: '已发送返工指令' }).waitFor();
  const aborted = page.waitForResponse(response => response.url().endsWith(`/api/plugins/agora/sessions/${long.agoraSessionId}/abort`));
  await byId(page, 'plugin-stop').click();
  const abort = await (await aborted).json();
  assert.equal(abort.status, 'done');
  assert.ok(abort.clearedText.some(text => text.includes('请补充边界测试')), JSON.stringify(abort));
  await until(async () => (await w.get(`/v1/tasks/${long.taskId}`)).status === 'stopped', 30_000);
  assert.deepEqual(w.daemon.store.all("SELECT state FROM steer_messages WHERE task_id=?", long.taskId).map(row => row.state), ['dropped']);
  // 已停止的任务不能返工：打开的会话随即变为只读，停止按钮消失。
  await byId(page, 'plugin-status').filter({ hasText: '已停止' }).waitFor();
  await byId(page, 'plugin-readonly').waitFor();
  assert.equal(await byId(page, 'plugin-stop').count(), 0);

  // 冷历史：八天后打开的标签页只显示“历史（N）”，展开后分页加载已结束的任务。
  const later = pane.web.observePage(await page.context().newPage()); w.track(later);
  await later.clock.setFixedTime(new Date(Date.now() + 8 * 86_400_000));
  await later.goto(w.server.origin);
  await treeRow(later, 'agora:root:user-tasks').waitFor();
  assert.equal(await treeRow(later, longNode).count(), 0, '冷节点不在热快照中');
  await later.locator('[data-testid="node-history"]').filter({ hasText: '历史（1）' }).click();
  await treeRow(later, longNode).waitFor();
  // 主会话下的快速子任务同样是冷节点，子节点数只能来自快照的 foreignChildCounts。八天后主会话本身也不在
  // pi-pane 的热列表里，冷子任务先计入“未归属”；加载项目历史列出主会话后，数目回到主会话行，展开后从“历史（1）”加载。
  assert.equal(await treeRow(later, quickNode).count(), 0, '主会话下的冷子任务不在热快照中');
  await byId(later, 'unassigned-history').filter({ hasText: '历史（1）' }).waitFor();
  await byId(later, 'project-history').click();
  const laterMain = later.locator(`[data-testid="session-item"][data-node-id="pane:session:${mainId}"]`);
  await laterMain.locator('[data-testid="child-count"]').filter({ hasText: '1 个子节点' }).waitFor();
  assert.equal(await byId(later, 'unassigned').count(), 0, '主会话列出后冷子任务不再算作未归属');
  await laterMain.locator('[data-testid="twisty"]').click();
  await later.locator('[data-testid="node-history"]').filter({ hasText: '历史（1）' }).click();
  await treeRow(later, quickNode).filter({ hasText: '快速子任务' }).waitFor();
});

test('排队中的任务：没有运行进程时会话视图仍有停止入口，停止后 daemon 记为已停止', { timeout: 150_000, skip }, async t => {
  const w = await createWorld(t, pane, { childScript: { turns: [{ segments: [{ type: 'text', text: '占用唯一的运行名额' }, { type: 'hang' }] }], fallback: say('完成') } }); if (!w) return;
  // 只允许一个运行中的任务：第二个任务停在 created，界面显示为“等待中”，节点只声明 abort。
  await w.startDaemon({ maxConcurrentRuns: 1 }); await w.startPane();
  const { page } = await w.device();
  const busy = await spawnTask(w, '占用名额的任务');
  await until(async () => (await w.get(`/v1/tasks/${busy.taskId}`)).status === 'running', 30_000);
  const queued = await spawnTask(w, '排队中的任务');
  assert.equal((await w.get(`/v1/tasks/${queued.taskId}`)).status, 'created');
  await treeRow(page, sessionNode(queued.agoraSessionId)).click();
  await byId(page, 'plugin-title').filter({ hasText: '排队中的任务' }).waitFor();
  await byId(page, 'plugin-status').filter({ hasText: '等待中' }).waitFor();
  assert.equal(await byId(page, 'plugin-stop').count(), 1, '排队中的任务有且只有一个停止入口');
  await byId(page, 'plugin-stop').click();
  await until(async () => (await w.get(`/v1/tasks/${queued.taskId}`)).status === 'stopped', 30_000);
  await byId(page, 'plugin-stop').waitFor({ state: 'detached' });
  assert.equal((await w.get(`/v1/tasks/${busy.taskId}`)).status, 'running', '停止排队的任务不影响运行中的任务');
});
