/**
 * CI 后台监控 job：注册一个宿主 job，一直轮询；CI 一有结果就结束 job 并回报结论
 *   （失败 → failed，成功 → completed）。
 *
 * 与 lib/git/ci.js 的分工：
 *   · waitForCi —— 等某一次提交的 CI 出结果，有超时、跑完就返回（push 后确认用）；
 *   · 本文件 —— 同样出结果就回报，但挂宿主后台 job（watch 用）。
 *   两者都「出结果即止」，区别只在运行形态与超时策略。
 *
 * 判定字段（GitHub 原字段，沿用 ci.js 的口径）：
 *   · status     —— queued / in_progress / completed；非 completed = 还在跑
 *   · conclusion —— success / neutral / skipped = 通过；其余 = 失败
 *   · html_url   —— 失败回执里给出，直接点开看日志
 */
import { runGit } from './exec.js';
import { githubFetch } from './api.js';
import { resolveRepoIdentity, fetchRunsForSha, summarizeRuns, isFailedRun } from './ci.js';

/** 轮询间隔：Actions 的 queued → in_progress → completed 以分钟计，30s 足够。 */
export const DEFAULT_CI_WATCH_INTERVAL_MS = 30_000;
/** 每次查询拉多少条 run：只看最近提交，不必翻全量历史。 */
const RUNS_PER_PAGE = 20;
/** 单次 API 调用超时：查 runs 很快，30s 足够覆盖慢网络。 */
const WATCH_FETCH_TIMEOUT_MS = 30_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 可取消的睡眠：取消后最多 1 秒就退出，方便 job_kill 及时收手。 */
async function waitInterruptible(intervalMs, isCancelled) {
  const deadline = Date.now() + intervalMs;
  while (!isCancelled() && Date.now() < deadline) {
    await sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
  }
}

/**
 * 把 workflow 名字 / 文件名 / id 解析成 GitHub 的 workflow id。
 * GitHub 的 runs 接口可以按 workflow 过滤（/actions/workflows/{id}/runs），但只有 id 这一种写法，
 *   所以调用方给名字时要先查一次列表；给纯数字时直接用（少一次请求）。
 */
export async function resolveWorkflowId({ owner, repo, workflow, token, fetchImpl = githubFetch }) {
  const target = String(workflow || '').trim();
  if (!target) return { id: '' };
  if (/^\d+$/.test(target)) return { id: target };
  const res = await fetchImpl(`/repos/${owner}/${repo}/actions/workflows`, { token, timeout: WATCH_FETCH_TIMEOUT_MS });
  if (res.status !== 200) return { error: `查 workflow 列表失败：HTTP ${res.status}` };
  const list = res.json?.workflows || [];
  const hit = list.find((w) => w.name === target || w.path === target || String(w.path || '').endsWith(`/${target}`));
  if (!hit) return { error: `找不到 workflow：${target}（可用：${list.map((w) => w.name).join(' / ')}）` };
  return { id: String(hit.id), name: hit.name };
}

/**
 * 构造 CI 监控的宿主 job spec。
 *
 * 两种模式：
 *   · 传了 `sha`：盯这一次提交，CI 出结果就结束（成功 completed / 失败 failed）；
 *   · 没传 `sha`：持续监控该分支的新提交，CI 一有结果就返回（成功 completed / 失败 failed）。
 *     首轮把**已完成**的既有 run 记为已见，不追讨历史失败；仍在跑的不记，完成后会判定。
 *     `includeExisting=true` 时首轮也判定（用于测试：拿一个已知失败的 workflow 直接验证）。
 *
 * @param {{repoPath?:string, owner?:string, repo?:string, sha?:string, branch?:string,
 *          intervalMs?:number, token?:string, workflow?:string, includeExisting?:boolean}} [options]
 */
export function buildCiWatchJobSpec({
  repoPath = '', owner = '', repo = '', sha = '', branch = '',
  intervalMs = DEFAULT_CI_WATCH_INTERVAL_MS, token = '',
  workflow = '', includeExisting = false, fetchImpl = githubFetch,
} = {}) {
  const own = (owner && repo) ? { owner, repo } : (repoPath ? resolveRepoIdentity(repoPath) : { owner: '', repo: '' });
  const intervalMsResolved = Number(intervalMs) > 0 ? Number(intervalMs) : DEFAULT_CI_WATCH_INTERVAL_MS;
  const targetSha = String(sha || '').trim();
  const watchBranch = String(branch || '').trim()
    || (repoPath ? String(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoPath }).stdout || '').trim() : '');
  const workflowTarget = String(workflow || '').trim();

  return {
    kind: 'git-ci-watch',
    label: `ci watch ${own.owner && own.repo ? `${own.owner}/${own.repo}` : (repoPath || '?')}${workflowTarget ? ` [${workflowTarget}]` : ''}${targetSha ? ` @${targetSha.slice(0, 7)}` : ''}`,
    run: () => {
      let cancelled = false;
      const done = (async () => {
        if (!own.owner || !own.repo) {
          return { status: 'failed', detail: '无法解析 owner/repo（origin 不是 GitHub 地址）' };
        }
        const guard = () => cancelled;

        // workflow 过滤：给名字/文件就查列表换 id（给数字直接用）
        let workflowId = '';
        if (workflowTarget) {
          const resolved = await resolveWorkflowId({ owner: own.owner, repo: own.repo, workflow: workflowTarget, token, fetchImpl });
          if (resolved.error) return { status: 'failed', detail: resolved.error };
          workflowId = resolved.id;
        }
        const runsBase = workflowId
          ? `/repos/${own.owner}/${own.repo}/actions/workflows/${workflowId}/runs`
          : `/repos/${own.owner}/${own.repo}/actions/runs`;

        // ① 指定 sha：盯这一次提交，CI 出结果即结束
        if (targetSha) {
          for (;;) {
            if (guard()) return { status: 'completed', detail: '已取消' };
            let res;
            try {
              res = await fetchRunsForSha({ owner: own.owner, repo: own.repo, sha: targetSha, token, workflowId, fetchImpl });
            } catch (e) {
              res = { ok: false, error: String((e && e.message) || e) };
            }
            // 一次查询失败 ≠ CI 失败：等下一轮再试（网络抖动不能误报）
            if (!res.ok) { await waitInterruptible(intervalMsResolved, guard); continue; }
            const summary = summarizeRuns(res.runs);
            if (summary.conclusion === 'failure') {
              const failing = summary.failingRuns.map((r) => ({ name: r.name, url: r.url, conclusion: r.conclusion }));
              return {
                status: 'failed',
                detail: `CI 失败：${own.owner}/${own.repo} @${targetSha.slice(0, 7)}（${summary.failing} 个 workflow 失败）${failing[0]?.url ? ` ${failing[0].url}` : ''}`,
                output: JSON.stringify({ conclusion: 'failure', sha: targetSha, failing }),
              };
            }
            if (summary.conclusion === 'success') {
              return { status: 'completed', detail: `CI 通过：${own.owner}/${own.repo} @${targetSha.slice(0, 7)}` };
            }
            await waitInterruptible(intervalMsResolved, guard);
          }
        }

        // ② 滚动：持续监控该分支的新提交
        const seen = new Set();
        let firstRound = true;
        for (;;) {
          if (guard()) return { status: 'completed', detail: '已取消' };
          const qs = `?per_page=${RUNS_PER_PAGE}${watchBranch ? `&branch=${encodeURIComponent(watchBranch)}` : ''}`;
          let res;
          try {
            res = await fetchImpl(`${runsBase}${qs}`, { token, timeout: WATCH_FETCH_TIMEOUT_MS });
          } catch (e) {
            res = { status: 0, error: String((e && e.message) || e) };
          }
          if (!res || res.status !== 200) { await waitInterruptible(intervalMsResolved, guard); continue; }
          const runs = (res.json?.workflow_runs || []).map((r) => ({
            id: r.id,
            name: r.name || r.display_title || `run ${r.id}`,
            status: r.status || '',
            conclusion: r.conclusion || '',
            url: r.html_url || r.url || '',
            sha: r.head_sha || '',
          }));
          if (firstRound) {
            firstRound = false;
            if (!includeExisting) {
              // 不追讨历史：已完成的一律记为已见，仍在跑的留待完成后判定
              for (const r of runs) if (r.status === 'completed') seen.add(r.id);
              await waitInterruptible(intervalMsResolved, guard);
              continue;
            }
          }
          for (const r of runs) {
            if (seen.has(r.id)) continue;
            if (r.status !== 'completed') continue;
            seen.add(r.id);
            if (isFailedRun(r)) {
              return {
                status: 'failed',
                detail: `CI 失败：${own.owner}/${own.repo} @${String(r.sha).slice(0, 7)} ${r.name}（${r.conclusion}）${r.url ? ` ${r.url}` : ''}`,
                output: JSON.stringify({ conclusion: 'failure', failing: [{ name: r.name, url: r.url, conclusion: r.conclusion, sha: r.sha }] }),
              };
            }
            // CI 出结果就算完成：成功同样结束 job 并回传结论。
            // 旧行为是「成功不报、继续盯」——调用方永远等不到 job 结束，等于只有失败才有回音。
            return {
              status: 'completed',
              detail: `CI 通过：${own.owner}/${own.repo} @${String(r.sha).slice(0, 7)} ${r.name}（${r.conclusion}）${r.url ? ` ${r.url}` : ''}`,
              output: JSON.stringify({ conclusion: 'success', passing: [{ name: r.name, url: r.url, conclusion: r.conclusion, sha: r.sha }] }),
            };
          }
          await waitInterruptible(intervalMsResolved, guard);
        }
      })();
      return { cancel: () => { cancelled = true; }, done };
    },
  };
}
