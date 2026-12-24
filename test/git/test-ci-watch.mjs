/**
 * ci-watch：后台 CI 监控 job 的行为测试（mock fetch，不打真网络）
 *
 * 覆盖两条模式与两个参数：
 *   · 指定 sha → 盯这一次提交，出结果就结束；
 *   · 滚动 → 首轮不追讨历史失败，之后新失败才报；
 *   · workflow 过滤 → 走 /actions/workflows/{id}/runs；
 *   · includeExisting=true → 首轮也判定既有失败（用来拿已知失败的 workflow 当测试）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCiWatchJobSpec, resolveWorkflowId } from '../../lib/git/ci-watch.js';

const jsonResponse = (status, body) => ({ status, json: body });

const failedRun = (over = {}) => ({
  id: 100, name: 'Build', status: 'completed', conclusion: 'failure',
  html_url: 'https://github.com/o/r/actions/runs/100', head_sha: 'abcdef123456',
  ...over,
});

const passedRun = (over = {}) => ({
  id: 200, name: 'Build', status: 'completed', conclusion: 'success',
  html_url: 'https://github.com/o/r/actions/runs/200', head_sha: 'abcdef123456',
  ...over,
});

test('resolveWorkflowId：名字 / 文件名 / 纯数字都能解析', async () => {
  const fetchImpl = async (path) => {
    if (path.endsWith('/actions/workflows')) {
      return jsonResponse(200, { workflows: [{ id: 356876360, name: 'Build (target + platforms)', path: '.github/workflows/build.yml' }] });
    }
    return jsonResponse(404, {});
  };
  const byName = await resolveWorkflowId({ owner: 'o', repo: 'r', workflow: 'Build (target + platforms)', token: 't', fetchImpl });
  assert.equal(byName.id, '356876360');
  const byFile = await resolveWorkflowId({ owner: 'o', repo: 'r', workflow: 'build.yml', token: 't', fetchImpl });
  assert.equal(byFile.id, '356876360');
  const byId = await resolveWorkflowId({ owner: 'o', repo: 'r', workflow: '356876360', token: 't', fetchImpl });
  assert.equal(byId.id, '356876360');
  const missing = await resolveWorkflowId({ owner: 'o', repo: 'r', workflow: 'nope.yml', token: 't', fetchImpl });
  assert.match(missing.error, /找不到 workflow/);
});

test('指定 sha：CI 失败 → job 记为 failed 并带 url', async () => {
  const fetchImpl = async () => jsonResponse(200, { workflow_runs: [failedRun()] });
  const job = buildCiWatchJobSpec({ owner: 'o', repo: 'r', sha: 'abcdef123456', token: 't', intervalMs: 5, fetchImpl }).run();
  const out = await job.done;
  assert.equal(out.status, 'failed');
  assert.match(out.detail, /CI 失败/);
  assert.match(out.detail, /runs\/100/);
});

test('指定 sha：CI 通过 → job 记为 completed', async () => {
  const fetchImpl = async () => jsonResponse(200, { workflow_runs: [failedRun({ conclusion: 'success' })] });
  const job = buildCiWatchJobSpec({ owner: 'o', repo: 'r', sha: 'abcdef123456', token: 't', intervalMs: 5, fetchImpl }).run();
  const out = await job.done;
  assert.equal(out.status, 'completed');
  assert.match(out.detail, /CI 通过/);
});

test('滚动模式：首轮已有的失败不追讨（不报），可取消', async () => {
  const fetchImpl = async () => jsonResponse(200, { workflow_runs: [failedRun({ id: 999 })] });
  const job = buildCiWatchJobSpec({ owner: 'o', repo: 'r', token: 't', intervalMs: 2, fetchImpl }).run();
  await new Promise((resolve) => setTimeout(resolve, 60));
  job.cancel();
  const out = await job.done;
  assert.equal(out.status, 'completed', '历史失败不该在首轮被当作新失败报出');
});

test('滚动模式：includeExisting=true 时首轮就判定既有失败（测试用）', async () => {
  const fetchImpl = async () => jsonResponse(200, { workflow_runs: [failedRun()] });
  const job = buildCiWatchJobSpec({ owner: 'o', repo: 'r', token: 't', intervalMs: 2, includeExisting: true, fetchImpl }).run();
  const out = await job.done;
  assert.equal(out.status, 'failed');
  assert.match(out.detail, /CI 失败/);
});

test('滚动模式：includeExisting=true 时既有成功也返回 completed', async () => {
  const fetchImpl = async () => jsonResponse(200, { workflow_runs: [passedRun()] });
  const job = buildCiWatchJobSpec({ owner: 'o', repo: 'r', token: 't', intervalMs: 2, includeExisting: true, fetchImpl }).run();
  const out = await job.done;
  assert.equal(out.status, 'completed', '成功也要结束 job，不能继续盯着等');
  assert.match(out.detail, /CI 通过/);
});

test('滚动模式：后续新提交成功也结束 job（不再只报失败）', async () => {
  let round = 0;
  const fetchImpl = async () => {
    round += 1;
    if (round === 1) return jsonResponse(200, { workflow_runs: [passedRun({ id: 300 })] });
    return jsonResponse(200, { workflow_runs: [passedRun({ id: 301, head_sha: 'bbbbbb123456' })] });
  };
  const job = buildCiWatchJobSpec({ owner: 'o', repo: 'r', token: 't', intervalMs: 2, fetchImpl }).run();
  const out = await job.done;
  assert.equal(out.status, 'completed');
  assert.match(out.detail, /CI 通过/);
});

test('workflow 过滤：走 /actions/workflows/{id}/runs', async () => {
  const paths = [];
  const fetchImpl = async (path) => {
    paths.push(path);
    if (path.endsWith('/actions/workflows')) {
      return jsonResponse(200, { workflows: [{ id: 7, name: 'Build', path: '.github/workflows/build.yml' }] });
    }
    return jsonResponse(200, { workflow_runs: [failedRun()] });
  };
  const job = buildCiWatchJobSpec({ owner: 'o', repo: 'r', token: 't', workflow: 'Build', intervalMs: 2, includeExisting: true, fetchImpl }).run();
  const out = await job.done;
  assert.equal(out.status, 'failed');
  assert.ok(paths.some((p) => p.includes('/actions/workflows/7/runs')), '应按 workflow id 过滤');
});
