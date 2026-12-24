/**
 * 插件入口层 · 工具调用分发
 *
 * callTool 把宿主的工具调用分发到各能力（审计/推送/扫描/账号…），
 *   readTextSafe 是它的读文件兜底（不存在返回空串而非抛错）。
 * 与 HTTP 处理分开：两条入口（工具 / HTTP）的鉴权与返回形态完全不同。
 */

import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { MAX_MSG_PREVIEW } from './constants.js';
import { access } from 'node:fs/promises';
/** blocked 消息预览截断长度（工具返回精简——完整 message 走审计明细）。 */
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
// 评分统一经中间层（唯一调用 scoreQuality 的地方）；工具侧只传权重覆盖
import {
  pushInitialContent,
  cloneViaApi, previewClone, resolveMaxCloneFileMB, ensureRemoteRepo, setVisibility, renameRepo, maintainRepoIndex, updateRepoIndex, resolveToken, commitAndPush,
  scanReposAsync, scanRepos, checkGithubAccount, formatGithubAccountBlock, generateSshKey, persistSshPub,
  refreshAccountStatus,
  issueAction, pullAction,
  createTag, deleteTag, listLocalTags, listRemoteTags, pushTag, resolveOwnerRepo,
  buildCiWatchJobSpec,
} from '../git/index.js';
import { commitWithPreprocess } from '../commit-push.js';
// 提交前预处理开关（preCommit.enabled，含旧版开关键的一次性兼容读取）
import { resolvePreCommitEnabled } from '../commit-push/pre-commit-engine.js';
// 审计能力统一经客户端调审计包（拆包后审计实现不在本仓库；此处只做参数映射与结果转交）
import * as auditClient from './preprocess-client.js';
// 参数校验用：工具接受的参数以注册表声明为准（唯一真相），不在宿主另写一份白名单
import { registryByName, resolveEntryParams } from './command-registry.js';
// 预处理实现自报的「提交工具参数」贡献（含参数→CLI flag 映射）：宿主不写死任何实现参数名


/* ───────── 工具调用常量 ───────── */
import { defaultConfig } from '../client/index.js';

/** 等 CI 结果的默认超时（秒）：GitHub Actions 常见 3~8 分钟，15 分钟是安全上界。 */
const CI_WAIT_TIMEOUT_SEC_DEFAULT = 900;
import { callIdentityRewrite } from './handlers/identity-rewrite.js';
import { MSG_REPO_REQUIRED } from './constants.js';
import { setLastSlotHitStats } from './slot-stats.js';
import { getDefaultScanRoot } from './scan-root.js';
import { probeRepoOwnership } from './repo-ownership.js';

/**
 * 工具调用分发（薄适配：参数 → 总入口函数）。
 * @param {string} toolName
 * @param {object} args
 * @param {object} env { workspaceRoot, extraRepos }
 * @param {object} cfg 插件配置
 * @param {object} [log]
 * @param {object} [jobs] 宿主 ctx.jobs（dsh-jobs-local 提供）；缺省时 commit+push 同步执行
 * @returns {Promise<object>}
 */
/**
 * git_commit_push 工具实现（从 callTool switch 抽出）：
 * 审计同步即时拦截（保住提交门禁）→ 通过后 commit+push+索引重建注册为宿主官方
 * 后台 job（ctx.jobs）；宿主无 job 控制器时同步执行保底（幂等安全）。
 */
/** commitWithPreprocess 门禁放行后的推送后置步骤：索引重建 + 账号状态刷新（fire-and-forget，失败静默）。
 * 从 callCommitPush 拆分（削减其行数/复杂度）。 */
async function pushWithPostSteps(args, env, cfg) {
  const r = await commitAndPush({
    repoPath: args.repo,
    message: args.message,
    messageItems: args.messageItems,
    push: args.push !== false,
    dryRun: args.dryRun === true,
    customIgnorePatterns: args.ignorePatterns || '',
    force: args.force === true,
    pushMethod: cfg.pushMethod || 'ssh',
    // 推送目标 remote（多 remote/fork 场景；缺省 origin）；推送与核验使用同一 remote
    remote: String(args.remote || ''),
    // 推送门禁——开启时 push 需显式放行（pushConfirmed:true）；未放行返回 PUSH_GATE 拦截
    pushGate: cfg.pushGate === true,
    pushConfirmed: args.pushConfirmed === true,
    // 推送后等 CI 结果（默认不等）：按推到远端的那个 sha 查 Actions，
    //   全绿=通过、任一失败=ciFailed、超时/无 CI 如实回报（都不改变推送本身成功的事实）
    waitCi: args.waitCi === true || cfg.waitCi === true,
    ciTimeoutSec: Number(args.ciTimeoutSec) > 0 ? Number(args.ciTimeoutSec) : CI_WAIT_TIMEOUT_SEC_DEFAULT,
    // 精确 add 路径（逗号分隔，相对 repo）；空 = git add -A 全量
    paths: String(args.paths || ''),
    // 敏感文件扫描与「提交前预处理」同一个开关：预处理关闭 ⇒ 不扫。
    //   扫描属提交门禁的一部分，随门禁一起开关，不单独占一个配置位。
    scanSensitive: resolvePreCommitEnabled(cfg).enabled,
  });
  // ── 鼓励使用结构化提交信息（messageItems）：提醒 + 采用率留痕 ──────────────────
  //   为什么需要：默认路径（单串 message）更省事，结构化参数长期无人用 ⇒ 两件事互补：
  //   ① **该用时提醒**：调用方只传单串、且它偏长或含换行 ⇒ 结果里带 usageHint（随 job 结果 JSON 回到调用方）
  //   ② **采用率留痕**：每次调用追加一行 JSON 到 <DSH_HOME>/git-push/commit-usage.log ⇒ 用数据判断是否有效
  //   判定信号 = 「多要点」或「需要 why/verify 溯源」；简单一句话提交用字符串完全正确 ✓（不强行结构化 ✗）
  const msgStr = typeof args.message === 'string' ? args.message : '';
  const itemList = Array.isArray(args.messageItems) ? args.messageItems : null;
  const looksStructured = msgStr.includes('\n') || msgStr.length > 150;
  if (r && !itemList && looksStructured) {
    r.usageHint = '本次提交信息是**单串**且偏长；若含多个要点或需要 why/verify 溯源，建议改用 messageItems'
      + '（数组：元素为字符串或 {what,type?,scope?,why?,verify?,refs?}，仅 what 必填）'
      + '——message 作标题、条目渲染成要点与正文 ✓';
  }
  try {
    if (process.env.DSH_HOME) {
      appendFileSync(join(process.env.DSH_HOME, 'git-push', 'commit-usage.log'), JSON.stringify({
        t: new Date().toISOString(),
        structured: !!itemList,
        items: itemList ? itemList.length : 0,
        msgLen: msgStr.length,
        repo: String(args.repo || '').slice(-60),
      }) + '\n');
    }
  } catch { /* 留痕失败不影响提交 ✓ */ }
  if (r?.ok && r?.pushed) {
    try {
      // 统一走 updateRepoIndex（mode='rebuild' 合并不全量覆盖），
      //   返回 indexUpdated 随工具结果透传（AI/UI 可据此触发列表重读）
      const idx = await updateRepoIndex({
        workspaceRoot: env.workspaceRoot,
        token: resolveToken({ workspaceRoot: env.workspaceRoot }).token,
        owner: r.push?.owner || '',
        mode: 'rebuild',
      });
      if (idx?.ok) r.indexUpdated = true;
    } catch { /* 索引重建失败静默，不阻塞任务结果 */ }
    // 推送成功顺便验证账号并刷新 account-status.json（token/ssh 有效性）——
    //   与本地仓库索引同一时机，fire-and-forget，失败静默。
    try {
      await refreshAccountStatus({ workspaceRoot: env.workspaceRoot });
    } catch { /* 账号状态刷新失败静默 */ }
  }
  return r;
}

/**
 * 把 commit+push 结果映射成宿主后台 job 的 `{status, detail}` —— **不得无条件报「完成」**。
 *
 * 为什么要单独成函数（实测 bug）：job spec 原先无论结果如何都返回
 *   `{ status: 'completed', detail: 'commit+push done' }`，于是推送失败、被推送门禁拦截、
 *   远端 sha 与本地不一致（假成功）、甚至「无变更」全都显示成「commit+push done」——
 *   AI 与用户据此以为推成功了，实际远端没动（历史上 GitHub 返回 500 那次就是这样被误导的）。
 * push.js 内部虽有 verified 三态防线（verified===false → ok:false），但 job 状态把它盖住了。
 *
 * 判据（从结果本身推导，不猜）：
 *   · ok:false（含 blocked 门禁拦截 / push 失败 / 远端核验不一致）→ status:'failed' + 真实原因
 *   · pushed:true 且 verified:false → failed（远端未更新）
 *   · pushed:true 且 verified:null → completed，但detail 写明「远端核验未完成」
 *   · committed:false → completed + 「无变更：工作区无改动，无需提交（正常）」（真没东西可提交，**不是失败**）
 *     —— 这条必须在文案里自证，否则 AI 会以为「没有新提交 ⇒ 调用会报错」而绕开插件手敲 git
 *   · 其余（已提交但未推送，如远端已是最新）→ completed + 如实写明未推送及原因
 * @param {object} r commitPushDoPush 的返回
 * @returns {{status:'completed'|'failed', detail:string}}
 */
export function pushJobOutcome(r = {}) {
  const res = r || {};
  const short = (sha) => String(sha || '').slice(0, 8);
  // 结果里**同时给出本地与远端 HEAD**（比一句 done 直观，且一眼看出通道差异）：
  //   ssh 通道推的就是本地对象 ⇒ 两者相同；api 通道在远端重建提交 ⇒ 两者不同
  //   （见 lib/git/transport.js 的通道说明）。
  const heads = (localSha, remoteSha) => `本地 HEAD ${short(localSha) || '未取到'}｜远端 HEAD ${short(remoteSha) || '未取到'}`;
  if (res.ok === false) {
    const why = res.error || (res.blocked ? '推送被拦截' : '未完成');
    return { status: 'failed', detail: res.blocked ? `未推送（被拦截）：${why}` : `未完成：${why}` };
  }
  // dry-run：**什么都没写** ⇒ 文案必须自证「模拟」，不能说「已提交」✗（实测回执曾误报「已提交，未推送」）
  if (res.dryRun === true) {
    const st = Array.isArray(res.steps) && res.steps.length ? `（步骤：${res.steps.join(' → ')}）` : '';
    return { status: 'completed', detail: `dry-run 模拟完成：**未提交、未推送**${st}` };
  }
  const pushInfo = res.push || {};
  if (res.pushed === true) {
    if (pushInfo.verified === false) {
      return { status: 'failed', detail: `远端未更新：${heads(res.commitSha, pushInfo.remoteSha)}（两者不一致）` };
    }
    if (pushInfo.verified === null || pushInfo.verified === undefined) {
      return { status: 'completed', detail: `已提交并推送，但**远端核验未完成（未核验 ≠ 失败）**：${heads(res.commitSha, pushInfo.remoteSha)}${pushInfo.verifyError ? `（${pushInfo.verifyError}）` : '（请自行 ls-remote 复核）'}` };
    }
    if (res.committed === false) {
      return { status: 'completed', detail: `已推送（本次无新提交：工作区无改动，推的是此前已提交的领先内容）：${heads(res.commitSha, pushInfo.remoteSha || res.commitSha)}` };
    }
    return { status: 'completed', detail: `已提交并推送（已核验一致）：${heads(res.commitSha, pushInfo.remoteSha || res.commitSha)}` };
  }
  // 零改动：正常成功路径（不是失败）——默认文案也自证，且保留调用方 message 优先（兼容既有断言）
  if (res.committed === false) return { status: 'completed', detail: res.message || '无变更：工作区无改动，无需提交（正常，不是错误）' };
  return { status: 'completed', detail: `已提交，未推送：${heads(res.commitSha, '')}｜原因：${pushInfo.reason || res.message || '未推送'}` };
}

/**
 * 把 clone 结果映射成 job 的 `{status, detail}` —— 与 pushJobOutcome 同一条原则：
 *   失败就必须报失败，不能一律「clone done」。
 * @param {object} r clone 的返回
 * @returns {{status:'completed'|'failed', detail:string}}
 */
export function cloneJobOutcome(r = {}) {
  const res = r || {};
  if (res.ok === false || res.error) return { status: 'failed', detail: `克隆未完成：${res.error || '未知原因'}` };
  if (res.canceled) return { status: 'failed', detail: '克隆已取消' };
  return { status: 'completed', detail: '克隆完成' };
}

/** 构造宿主后台 job spec（kind=git-push；run 返回取消句柄 + done Promise）。 */
function buildCommitPushJobSpec(repo, doPush) {
  return {
    kind: 'git-push',
    label: `commit+push ${repo}`,
    run: () => {
      const done = (async () => {
        try {
          const r = await doPush();
          // 如实映射：失败/未推送/核验不一致都不许报「完成」（见 pushJobOutcome）
          return { ...pushJobOutcome(r), output: JSON.stringify(r) };
        } catch (e) {
          return { status: 'failed', detail: String((e && e.message) || e) };
        }
      })();
      return { cancel: () => {}, done };
    },
  };
}

/**
 * 注册宿主后台 job：先带 owner 试，失败再退「无主」试一次。
 *
 * 宿主契约（packages/jobs/jobs-local：start → resolveOwner → servesOwner）：
 *   · owner 必须是**有活 agent 的会话 id 字符串**，否则 resolveOwner 直接抛
 *     「session "xxx" has no live agent」；
 *   · owner 缺省（unowned）在存在**全局**控制器时同样可注册。
 * 所以「带 owner 失败」≠「不能后台化」——退一步用无主注册往往仍能拿到 jobId。
 * 只有两步都失败才降级同步，并把失败原因带回结果（不再静默降级，便于当场定位）。
 * @returns {{jobId?: string, error?: string}}
 */
function startHostJob(jobs, spec, owner) {
  const reasons = [];
  if (owner) {
    try { return { jobId: jobs.start({ ...spec, owner }) }; } catch (e) { reasons.push(`owner=${owner} 失败：${(e && e.message) || e}`); }
  }
  try { return { jobId: jobs.start(spec) }; } catch (e) { reasons.push(`unowned 失败：${(e && e.message) || e}`); }
  return { error: reasons.join(' ｜ ') };
}

/**
 * git_clone 工具实现：clone 注册宿主后台 job。
 * 大仓库下载注册为宿主官方后台 job（ctx.jobs）——工具立即返回 jobId（如 git-clone-1），
 * AI 用宿主 job_output/job_list/job_kill 查询/中止；宿主无 job 控制器时同步执行保底。
 * clone 是只读操作无需审计门禁（与 git_commit_push 的差异点）。
 */
// clone 工具的同步/后台共用执行体。
// 修复（实测发现）：此前 `cloneViaApi({ target, dest, branch })` **完全没传 token**，
//   于是工具路径的克隆走**匿名 API**——私有库直接失败、公开库吃匿名限流（60 次/小时），
//   而 HTTP 路径（handlers/clone.js）与预览路径（下方 previewClone）都带了 token ⇒ 两条路径行为不一致。
//   同时也没传 maxFileMB（体积上限），会落到 previewClone/cloneViaApi 各自的默认值。
// 修复方式：把 env/cfg 传进来，按仓库解析 token 并统一体积上限（与 HTTP 路径同口径）。
async function callCloneJob(args, jobs, exec, log, env = {}, cfg = {}) {
  const doClone = () => cloneViaApi({
    target: args.target, dest: args.dest, branch: args.branch,
    // 真实历史模式：**默认开**。只读访问默认走 gh-proxy 镜像，取原始对象已足够快；
    //   带真实历史的克隆可推回远端、可 git log 读演进，是更合理的默认。
    //   显式传 history=false / 0 / 'false' / '0' 可退回整树快照（与远端无祖先、不能推回）。
    history: args.history === undefined ? true
      : !(args.history === false || args.history === 0 || args.history === '0' || args.history === 'false'),
    historyDepth: Number(args.historyDepth) > 0 ? Number(args.historyDepth) : undefined,
    token: resolveToken({ workspaceRoot: env.workspaceRoot }).token,
    maxFileMB: resolveMaxCloneFileMB(cfg),
  });
  if (!jobs || typeof jobs.start !== 'function') {
    const r = await doClone();
    return { ok: true, async: false, result: r };
  }
  let jobId;
  {
    // owner 必须是**会话 id 字符串**：宿主 jobs-local.resolveOwner(session) → agents.get(session)；
    //   传 Agent 对象或不对的 id 会抛「session ... has no live agent」。
    //   带 owner 失败时**不再直接同步**，而是退一步用无主注册（见 startHostJob 注释）。
    const spec = buildCloneJobSpec(args.target, args.dest, doClone);
    const started = startHostJob(jobs, spec, exec?.agent?.id);
    if (started.jobId) {
      jobId = started.jobId;
    } else {
      log?.warn?.(`ctx.jobs 不可用，git_clone 降级同步执行：${started.error}`);
      const r = await doClone();
      return { ok: true, async: false, jobFallback: true, jobFallbackReason: started.error, result: r };
    }
  }
  return { ok: true, async: true, jobId, hint: '已注册宿主后台 job（clone 下载中，结果完成会自动返回）；如需主动查：job_output ' + jobId };
}

/**
 * npm_publish 工具实现（照 callCloneJob 的写法）。
 *   默认 dryRun=true（只体检 + `npm publish --dry-run`，**不写 registry**）；
 *   真发需 `confirm=true` **且** `dryRun=false`（双闸门，发包不可撤销）。
 *   发包注册为宿主官方后台 job（ctx.jobs）⇒ 工具立即返回 jobId；宿主无 job 控制器时降级同步执行。
 */
async function callNpmPublishJob(args = {}, jobs, exec, log, env = {}, cfg = {}) {
  // dryRun 三种写法都认：显式 dryRun=false / CLI 的 --no-dry-run / 缺省（默认 true = 最安全）
  const dryRun = !(args.dryRun === false || args.dryRun === 'false' || args['no-dry-run'] === true || args.noDryRun === true);
  if (!dryRun && args.confirm !== true) {
    return { ok: false, blocked: 'need-confirm', error: '真实发布会写入 registry 且不可撤销：需同时传 confirm=true 与 dryRun=false（默认只做 dry-run）' };
  }
  // 懒加载：发包路径不常用，避免插件入口为此多走一次模块解析
  // 注意相对层级：本文件在 lib/app/ ⇒ 到 lib/npm/publish.js 是 '../npm/publish.js'
  const { publishPackage } = await import('../npm/publish.js');
  const doPublish = () => publishPackage({
    dir: String(args.dir || env.workspaceRoot || ''),
    registry: cfg?.npmRegistry || undefined,
    workspaceRoot: env.workspaceRoot || '',
    dryRun,
    tag: args.tag || 'latest',
    otp: args.otp || '',
    // 发布前冒烟默认开；慢/离线环境可关（关掉就等于放弃「装得上」这一层门禁）
    skipSmoke: args.skipSmoke === true || args.noSmoke === true,
    // 本地 registry 彩排：走真 publish/install 协议但不写公网（分钟级，发版前建议开一次）
    localPreview: args.localPreview === true,
    confirm: args.confirm === true,
    // 可选：发布后等待 registry 可见（默认不等——上传成功即为成功，可见延迟是已知现象）
    waitVisible: args.waitVisible === true,
  });
  /**
   * 把发包结果映射成宿主 job 的 {status, detail, output} —— **成功也必须给 detail**。
   *
   * 注意：成功分支也必须写 `detail`（曾只写 `output`，`job_output` 读出来是「(no new output)」）。
   *   ⇒ 宿主 job 的完成回执里没有可读结果，`job_output` 读出来是「(no new output)」✗，
   *   只能去翻插件日志与 registry 侧面确认（clone / commit+push 都有 detail ⇒ 只有 npm 空 ✗）。
   *
   * 完成态枚举值同理：宿主只认 completed（不是 done ✗，见下方历史注释）。
   * detail 里附带**判读提示**，避免把「发布延迟」当失败、把「staged」当发布成功。
   */
  const outcome = (r) => {
    const o = r || {};
    if (o.ok) {
      const what = [o.name, o.version].filter(Boolean).join('@') || '(未知包)';
      const bits = [
        o.dryRun ? '**未写入 registry**（dry-run）' : `已发布到 ${o.registry || cfg?.npmRegistry || 'registry.npmjs.org'}`,
        what,
        o.tag ? `tag ${o.tag}` : '',
        Array.isArray(o.packList) ? `文件 ${o.packList.length}` : '',
        o.packSize ? `packed ${(Number(o.packSize) / 1048576).toFixed(2)}MB` : '',
      ].filter(Boolean).join(' · ');
      const tail = o.dryRun
        ? '真发需同时传 confirm=true 与 dryRun=false（不可撤销）'
        : (o.visible
          ? 'registry 已可见，可直接安装；'
          : '上传成功即为发布成功（成功判定以 npm 返回为准）；registry 可见通常有几分钟延迟，属正常现象，不是失败。')
          + '若长时间不可见，再检查 npm 账号 2FA / staged 状态。';
      return { status: 'completed', detail: `${bits}。${tail}`, output: JSON.stringify(o) };
    }
    const err = String(o.error || o.blocked || 'npm publish 失败');
    const hint = /EOTP|one-time pass/i.test(err) ? '（需要一次性口令：传 otp=<6 位码> 重发）'
      : /E409|previously (published|staged)/i.test(err) ? '（该版本已存在或在 staged：改版本号，或先处理 staged 记录）'
        : /E403/i.test(err) ? '（权限/2FA：检查 token 是否具备该包发布权限）' : '';
    return { status: 'failed', detail: `${err}${hint}`, output: JSON.stringify(o) };
  };
  if (!jobs || typeof jobs.start !== 'function') {
    const r = await doPublish();
    return { ok: true, async: false, result: r };
  }
  const spec = {
    kind: 'npm-publish',
    label: `npm publish${dryRun ? ' (dry-run)' : ''} ${args.dir || env.workspaceRoot || ''}`,
    run: () => {
      const done = (async () => {
        try { return outcome(await doPublish()); } catch (e) { return { status: 'failed', detail: String((e && e.message) || e) }; }
      })();
      return { cancel: () => {}, done };
    },
  };
  const started = startHostJob(jobs, spec, exec?.agent?.id);
  if (started.jobId) {
    return {
      ok: true, async: true, jobId: started.jobId, dryRun,
      hint: `已注册宿主后台 job（npm ${dryRun ? 'dry-run ' : ''}发布中，结果完成会自动返回）；如需主动查：job_output ${started.jobId}`,
    };
  }
  log?.warn?.(`ctx.jobs 不可用，npm_publish 降级同步执行：${started.error}`);
  const r = await doPublish();
  return { ok: true, async: false, jobFallback: true, jobFallbackReason: started.error, result: r };
}

/** 构造 clone 后台 job spec（kind=git-clone；run 返回取消句柄 + done Promise）。 */
function buildCloneJobSpec(target, dest, doClone) {
  return {
    kind: 'git-clone',
    label: `clone ${target}${dest ? ` → ${dest}` : ''}`,
    run: () => {
      const done = (async () => {
        try {
          const r = await doClone();
          // 与 commit+push 同一条原则：失败必须报失败（见 cloneJobOutcome）
          return { ...cloneJobOutcome(r), output: JSON.stringify(r) };
        } catch (e) {
          return { status: 'failed', detail: String((e && e.message) || e) };
        }
      })();
      return { cancel: () => {}, done };
    },
  };
}

/**
 * git_commit_push 工具实现（从 callTool switch 抽出）：
 * 审计同步即时拦截（保住提交门禁）→ 通过后 commit+push+索引重建注册为宿主官方
 * 后台 job（ctx.jobs）；宿主无 job 控制器时同步执行保底（幂等安全）。
 */
async function callCommitPush(args, env, cfg, log, jobs, exec) {
  const repo = args.repo;
  if (!repo) return { ok: false, error: MSG_REPO_REQUIRED };
  // 后台化（官方 job）：审计同步即时拦截（保住提交门禁），
  //   blocker 命中 → 立即返回拦截、不执行任何 git 操作；审计通过 → commit+push
  //   +索引重建注册为宿主官方后台 job（ctx.jobs，dsh-jobs-local），工具立即返回
  //   jobId（如 git-push-1），AI 用宿主自带 job_output/job_list/job_kill 查询。
  // 通用参数校验：只接受注册表声明过的参数，未知的一律报「参数不存在」。
  //   不维护任何「已移除参数」迁移表——那是历史包袱；正确用法由工具描述给出。
  const declaredParamFlags = new Set(
    resolveEntryParams(registryByName('git_commit_push')).map((param) => param.flag),
  );
  const unknownArgs = Object.keys(args).filter((key) => !declaredParamFlags.has(key) && args[key] !== undefined);
  if (unknownArgs.length) return { ok: false, error: `参数不存在：${unknownArgs.join(', ')}` };
  // 门禁编排收口到 commitWithPreprocess（唯一编排入口，与 CLI/HTTP/自动推送同一份）：
  //   deferPush=true 让它只跑门禁、把推送时机交回本函数——工具必须**同步**拿到拦截结论
  //   （拦了立即返回，不注册 job），推送则丢后台；commitRunner 注入带后置步骤的实现
  //   （索引重建 / 账号状态刷新），工具专属动作不必塞进共享编排。
  //   stages 语义原样透传：**空数组 = 这一次不跑预处理**；不传 = 按配置文件走。
  const preprocessGate = await commitWithPreprocess({
    repoPath: repo,
    cfg,
    stages: Array.isArray(args.preprocessStages) ? args.preprocessStages : null,
    // 本次提交范围一起交给门禁：精确 paths 提交时只审这些文件（否则会被无关文件的 blocker 拦住）
    paths: String(args.paths || ''),
    deferPush: true,
    commitRunner: () => pushWithPostSteps(args, env, cfg),
  });
  if (!preprocessGate.ok) return preprocessGate; // { ok:false, blocked:true, audit }
  const doPush = preprocessGate.runPush;
  // 宿主未提供 ctx.jobs（如脱离 DSH 的 CLI/测试环境）→ 同步执行保底
  if (!jobs || typeof jobs.start !== 'function') {
    const r = await doPush();
    return { ok: true, async: false, result: r };
  }
  // 修复：job 控制器**存在但不对当前执行主体服务**时，jobs.start() 会抛
  //   「no job controller serves this agent」——此前未捕获 → 工具报错退出、无法降级，
  //   结果只能人工手推（实测：宿主组合里 dsh-tool-jobs 未挂载到执行会话，start 即抛）。
  //   现在捕获该异常回退同步执行（与「无 ctx.jobs」同一保底路径）。
  // 追加：**必须把 owner 传给 jobs.start**——servesOwner 按 owner 的 scope 链
  //   找控制器（tool-jobs 挂在执行会话组合 = scoped 控制器），不传 owner（undefined）时只查
  //   全局层控制器，scoped 控制器不服务 unowned 任务 → 仍抛错。exec.agent 即当前执行主体。
  let jobId;
  {
    // owner 见 startHostJob 注释：带 owner 失败 ⇒ 先退无主再试，仍失败才同步降级（并带回原因）。
    const spec = buildCommitPushJobSpec(repo, doPush);
    const started = startHostJob(jobs, spec, exec?.agent?.id);
    if (started.jobId) {
      jobId = started.jobId;
    } else {
      log?.warn?.(`ctx.jobs 不可用，git_commit_push 降级同步执行：${started.error}`);
      const r = await doPush();
      return { ok: true, async: false, jobFallback: true, jobFallbackReason: started.error, result: r };
    }
  }
  return { ok: true, async: true, jobId, audit: preprocessGate.audit, hint: '已注册宿主后台 job（结果完成会自动返回，无需特意查询）；如需主动查：job_output ' + jobId };
}

/**
 * code_audit 工具实现（从 callTool switch 抽出）：
 * 权重 = 显式传参（未传则用审计包自己的配置）；history 走宿主后台 job（无控制器同步降级）；
 * 结果带 block 可读总结 + slotStats 供侧边栏规则包命中数。
 */
/**
 * 构造工具侧审计参数（code_audit 共用；从两处重复提取）。
 * scope 由调用方决定（history=full / 默认 diff+full 判断）。
 */
function buildAuditOpts(args, cfg, scope) {
  return {
    scope,
    rulesetDir: args.ruleset || '',
    // maxScanFiles / disabledSlots / slots 刻意不传：它们归审计包自己的配置
    //   （lib/config/load.js），宿主再传一份就等于两个包共享同一份配置。
    includeIgnored: args.includeIgnored === true,
    // 分析覆盖率信息项（默认开；coverage:false 关闭——大仓库省一次读取+解析）
    coverage: args.coverage !== false,
    // 仓库归属：隐私/凭据类规则只对自有仓库生效（他人仓库等同关闭），见 lib/audit/ownership.js。
    //   探测在装配层（依赖 git 层），审计层只消费这个字符串（边界门禁：lib/audit 不得依赖 lib/git）。
    ownership: probeRepoOwnership(args.repo),
  };
}

/**
 * history 模式：历史提交审计（逐提交快照全量 + 落盘报告），宿主后台 job 串行；
 * 与 CLI `audit --history` 同一实现 runHistoryAudit；jobs 缺失/不服务时同步降级。
 */
async function runHistoryAuditTool(args, env, cfg, jobs, exec, weights) {
  const repo = args.repo;
  // 历史审计的遍历与评分都在审计包内；宿主只决定「是否起后台 job / 报告目录」
  const auditOpts = buildAuditOpts(args, cfg, 'full');
  let reportDir = '';
  const doHistory = async () => {
    const r = await withAuditPackage(() => auditClient.auditHistory({
      repo, since: args.since, until: args.until, outDir: args.outDir || '', auditOpts, weights,
    }));
    reportDir = r?.reportDir || '';
    return { status: r?.ok ? 'completed' : 'failed', detail: r?.ok ? 'history audit done' : String(r?.error || 'failed'), output: JSON.stringify(r) };
  };
  if (!jobs || typeof jobs.start !== 'function') {
    const r = await doHistory();
    return { ok: true, async: false, result: r, reportDir };
  }
  const spec = {
    kind: 'git-push',
    label: `history-audit ${repo}`,
    run: () => { const done = doHistory(); return { cancel: () => {}, done }; },
  };
  // owner 见 startHostJob 注释（带 owner 失败 ⇒ 退无主再试 ⇒ 仍失败才同步并带回原因）。
  const started = startHostJob(jobs, spec, exec?.agent?.id);
  if (started.jobId) {
    return { ok: true, async: true, jobId: started.jobId, reportDir, hint: '历史审计后台 job 已注册（结果完成会自动返回，无需特意查询）；如需主动查：job_output ' + started.jobId };
  }
  const r = await doHistory();
  return { ok: true, async: false, jobFallback: true, jobFallbackReason: started.error, result: r, reportDir };
}

async function callCodeAudit(args, env, cfg, log, jobs, exec) {
  const repo = args.repo;
  if (!repo) return { ok: false, error: MSG_REPO_REQUIRED };
  // 权重来源 = 工具参数显式传参；未传则交给审计包（它读自己的权重覆盖配置）。
  //   宿主不再持有审计权重：那属于「怎么审」，归审计包配置。
  const weightSrc = args.weights || '';
  let weights = {};
  if (weightSrc) {
    try { weights = JSON.parse(weightSrc); } catch { /* 非法 JSON 回退默认权重 */ }
  }
  if (args.history === true) return runHistoryAuditTool(args, env, cfg, jobs, exec, weights);
  return runStandardAuditTool(args, env, cfg, log, weights);
}

/** standard 模式：diff/full 审计 + 评分 + block 总结（审计与报告整形都在审计包内）。 */
async function runStandardAuditTool(args, env, cfg, log, weights) {
  const repo = args.repo;
  // 审计包的 auditReport 已按同样口径处理「非 git 目录退化成 full」与「0 文件不评分」
  const out = await withAuditPackage(() => auditClient.auditReport({
    repo,
    scope: args.scope === 'full' ? 'full' : 'diff',
    weights,
    rulesetDir: args.rulesetDir || '',
    includeFindings: args.includeFindings !== false && args.summaryOnly !== true,
    // 覆盖率是信息项（不影响 summary/quality）；工具参数 coverage:false 时关掉
    ...(args.coverage === false ? { coverage: false } : {}),
  }));
  if (out?.ok === false) return out;
  // 宿主侧副作用：缓存按规则包命中数，供 HTTP /rule-slots 在侧边栏显示实际命中数
  if (out.slotStats) setLastSlotHitStats(out.slotStats, repo);
  log?.info?.(`code_audit ${repo} → ${out.quality?.emptyResult ? '未评分(0 文件)' : `${out.quality?.score}/${out.quality?.level}`}（blocker ${out.summary?.blocker} / warning ${out.summary?.warning} / notice ${out.summary?.notice}）`);
  return out;
}

export async function callTool(toolName, args = {}, env = {}, cfg = defaultConfig(), log = null, jobs = null, exec = null, fsCtx = null) {
  switch (toolName) {
    case 'git_scan': {
      const root = args.root || getDefaultScanRoot(env, { defaultScanRoot: String(cfg.defaultScanRoot || '') });
      const pathList = String(args.paths || '').split(',').map((str) => str.trim()).filter(Boolean);
      const extraReposFile = args.extraReposFile || env.extraReposFile || '';
      // 走**并发只读**扫描：27 仓实测 2718ms（每仓 6 次 git 子进程串行）⇒ 并发后大幅下降；
      //   字段与顺序与 scanRepos 完全一致（同一 walk + 同一解析函数，见 lib/git/repos.js）。
      const repos = await scanReposAsync(root, {
        extraRepos: [...(env.extraRepos || []), ...pathList],
        extraReposFile,
      });
      return { ok: true, root, count: repos.length, paths: pathList, extraReposFile, repos };
    }
    case 'git_commit_push':
      return callCommitPush(args, env, cfg, log, jobs, exec);
    case 'audit_ignore':
      // 审计忽略清单读写。文件名由审计包固定，参数里不给文件名——拼错会静默失效且不报错
      return withAuditPackage(() => auditClient.auditIgnoreAction({
        action: String(args.action || ''),
        repo: String(args.repo || process.cwd()),
        path: args.path,
        rule: args.rule,
        reason: args.reason,
        dryRun: args.dryRun !== false,
      }));
    case 'exempt': {
      // 注释豁免工具：add/remove/list/check —— 实现归审计包（标记映射与审计判定同源）
      return withAuditPackage(() => auditClient.exemptAction({
        action: String(args.action || ''),
        repo: String(args.repo || process.cwd()),
        path: args.path,
        line: args.line,
        scope: args.scope,
        rule: args.rule,
        marker: args.marker,
        reason: args.reason,
        dryRun: args.dryRun === true,
      }));
    }
    case 'code_audit':
      return callCodeAudit(args, env, cfg, log, jobs, exec);
    case 'git_gen_readme': {
      // README 生成能力已整体下线（README 由 readme-spec 手工维护，不再按模板渲染）。
      return { ok: false, error: 'git_gen_readme 已移除：README 由使用手册规范手工维护，不再提供模板生成' };
    }
    case 'git_ci_watch': {
      // CI 监控：注册宿主后台 job，一直轮询；CI 出结果就结束 job（失败 failed / 成功 completed）
      const repoPath = args.repo || env.workspaceRoot || process.cwd();
      const spec = buildCiWatchJobSpec({
        repoPath,
        sha: args.sha || '',
        branch: args.branch || '',
        intervalMs: args.intervalMs,
        workflow: args.workflow || '',
        includeExisting: args.includeExisting === true,
        token: resolveToken({ workspaceRoot: env.workspaceRoot }).token,
      });
      const started = startHostJob(jobs, spec, exec?.agent?.id);
      if (!started.jobId) return { ok: false, error: `无法注册后台 job：${started.error}` };
      return {
        ok: true, async: true, jobId: started.jobId,
        hint: '已注册 CI 监控 job：一直在后台轮询，CI 出结果即结束 job（失败 failed / 成功 completed）。查/停用 job_output / job_kill ' + started.jobId,
      };
    }
    case 'git_clone': {
      if (!args.target) return { ok: false, error: 'target 必填' };
      // clone 注册宿主后台 job（同 git_commit_push）——大仓库下载
      //   不阻塞工具调用，立即返回 jobId；宿主 job 完成自动回传。宿主无 job 控制器时同步执行保底。
      // env/cfg 必须传下去：clone 要按仓库解析 token（否则走匿名 API，私有库失败、公开库吃限流）
      //   与统一体积上限（与 HTTP 路径同口径）。
      return callCloneJob({ target: args.target, dest: args.dest, branch: args.branch }, jobs, exec, log, env, cfg);
    }
    case 'npm_publish':
      return callNpmPublishJob(args, jobs, exec, log, env, cfg);
    case 'npm_unpublish': {
      // 撤包不可逆：默认 dryRun（只预检并说明后果），真撤要 dryRun:false + confirm:true
      const dryRun = !(args.dryRun === false || args.dryRun === 'false' || args.noDryRun === true);
      const { unpublishPackage } = await import('../npm/unpublish.js');
      return unpublishPackage({
        name: String(args.name || args.pkg || ''),
        version: String(args.version || ''),
        wholePackage: args.wholePackage === true,
        // 同 handlers/npm.js：空串会让 npmrc 写出 `registry=`，npm 解析空 URL 直接崩
        registry: cfg?.npmRegistry || undefined,
        workspaceRoot: env.workspaceRoot || '',
        dryRun,
        confirm: args.confirm === true,
      });
    }
    case 'git_remote_create': {
      if (!args.repo) return { ok: false, error: MSG_REPO_REQUIRED };
      const created = await ensureRemoteRepo({ repoPath: args.repo, visibility: args.visibility || 'private', dryRun: args.dryRun === true });
      // 可选：建仓后做「首次推送」——本地还没提交就先提交，再走 Git Data API 上传。
      //   CIFS 上这一整条链不依赖 `git remote add/config`（那些会 chmod 失败），
      //   只有 add/commit 两次本地写，实测在 smb2 挂载上可用。
      if (args.pushInitial === true && created.ok && created.dryRun !== true) {
        const push = await pushInitialContent({ repoPath: args.repo, branch: args.branch || '', token: '' });
        return {
          ...created,
          initialPush: {
            ok: push.ok === true, pushed: push.pushed === true, committed: push.committed === true,
            reason: push.reason || '', remoteSha: push.remoteSha || push.commitSha || '',
          },
        };
      }
      return created;
    }
    case 'git_identity_rewrite':
      // 提交身份历史改写：默认 dryRun 只报告，真改写要先 dryRun:false/write，推送要 push:true
      return callIdentityRewrite(args, env, cfg);
    case 'git_set_visibility':
      if (!args.repo || !args.visibility) return { ok: false, error: 'repo 与 visibility 必填' };
      return setVisibility({ repoPath: args.repo, visibility: args.visibility });
    case 'github_issue': {
      // Issue 域：list / create / comment / close（刻意不提供删除）
      // token 从凭据层取（写操作必须；只读缺 token 也能试公共仓库）
      const token = resolveToken({ repoPath: '', owner: '' }).token || '';
      return issueAction({
        action: args.action || 'list', repo: args.repo, token,
        number: args.number, title: args.title, body: args.body,
        labels: args.labels, state: args.state, limit: args.limit,
        // 写操作默认只预览：create / comment / close 必须显式 dryRun:false 才真改远端。
        // 理由：验证端点或参数时在真仓库（尤其别人的仓库）上真建真改，只能事后手工收拾；
        // 预览会给出 method / path / body，足以判断对不对。
        dryRun: args.dryRun !== false,
      });
    }
    case 'github_pr': {
      // PR 域：list / create / comment / files / commits（刻意不提供 merge 与 review）
      const token = resolveToken({ repoPath: '', owner: '' }).token || '';
      return pullAction({
        action: args.action || 'list', repo: args.repo, token,
        number: args.number, title: args.title, head: args.head, base: args.base,
        body: args.body, draft: args.draft === true, state: args.state, limit: args.limit,
      });
    }
    case 'git_tag': {
      // tag 管理：打/推/列/删。所有写操作 dryRun 默认开（与 rename / visibility 口径一致）；
      //   删除再叠一层 confirm——它会动别人的发布引用，不可逆。
      const tagRepoPath = args.repo || env.workspaceRoot;
      if (!tagRepoPath) return { ok: false, error: 'repo 必填（或用会话工作区）' };
      const tagAction = String(args.action || 'create');

      if (tagAction === 'list') {
        const local = listLocalTags({ repoPath: tagRepoPath, pattern: args.tag || '' });
        if (!local.ok) return local;
        if (args.remoteTags !== true) return { ok: true, local: local.tags, count: local.tags.length };
        const parsed = resolveOwnerRepo(tagRepoPath);
        if (!parsed) return { ok: true, local: local.tags, remote: null, note: '未解析出 owner/repo，已跳过远端列表' };
        const remote = await listRemoteTags({
          owner: parsed.owner, repo: parsed.repo,
          token: resolveToken({ repoPath: tagRepoPath }).token,
        });
        return {
          ok: true, local: local.tags, count: local.tags.length,
          remote: remote.ok ? remote.tags : null,
          ...(remote.ok ? {} : { remoteError: remote.error }),
        };
      }

      if (!args.tag) return { ok: false, error: `action=${tagAction} 时 tag 必填` };

      if (tagAction === 'delete') {
        return deleteTag({
          repoPath: tagRepoPath, tag: args.tag,
          dryRun: args.dryRun !== false, confirm: args.confirm === true,
          deleteRemote: args.deleteRemote !== false,
        });
      }
      if (tagAction === 'push') {
        return pushTag({
          repoPath: tagRepoPath, tag: args.tag,
          dryRun: args.dryRun !== false, annotated: Boolean(args.message),
        });
      }
      if (tagAction !== 'create') {
        return { ok: false, error: `不支持的 action：${tagAction}（可用 create / push / list / delete）` };
      }
      return createTag({
        repoPath: tagRepoPath, tag: args.tag, sha: args.sha || '', message: args.message || '',
        annotated: Boolean(args.message), dryRun: args.dryRun !== false,
        force: args.force === true, push: args.push === true,
      });
    }
    case 'git_remote_rename':
      // 改名不可逆：dryRun 默认 true，并把「旧名在仓库里出现的位置」逐条列出
      if (!args.repo || !args.newName) return { ok: false, error: 'repo 与 newName 必填' };
      return renameRepo({
        repoPath: args.repo, newName: args.newName,
        dryRun: args.dryRun !== false, updateRemotes: args.updateRemotes !== false,
      });
    case 'io_scan': {
      // IO 风险扫描：实现在审计包（AST 四级分级，与 robustness/io-risk 同一份）
      const root = args.repo || env.workspaceRoot;
      if (!root) return { ok: false, error: 'repo 必填（或用会话工作区）' };
      return withAuditPackage(() => auditClient.ioScan({ root, writeOnly: args.writeOnly === true }));
    }
    case 'git_clone_preview': {
      if (!args.target) return { ok: false, error: 'target 必填' };
      return previewClone({
        target: args.target,
        branch: args.branch,
        token: resolveToken({ workspaceRoot: env.workspaceRoot }).token,
        maxFileMB: resolveMaxCloneFileMB(cfg),
      });
    }
    case 'link_check': {
      const path = args.path || env.workspaceRoot;
      return withAuditPackage(() => auditClient.linkCheck({ path }));
    }
    case 'git_account_check': {
      if (args.sshPub) persistSshPub(String(args.sshPub), { workspaceRoot: env.workspaceRoot });
      const accountInfo = await checkGithubAccount({ workspaceRoot: env.workspaceRoot, token: String(args.token || '') });
      return { ok: true, ...accountInfo, block: formatGithubAccountBlock(accountInfo) };
    }
    case 'git_cred_env': {
      // 凭据传递——输出环境变量前缀（SSH 私钥路径 / HTTPS askpass 脚本），
      //   AI 执行任意外部 git 命令时粘贴使用，全程不输出 token/私钥明文。
      const { buildCredEnv } = await import('../git/cred-env.js');
      const r = buildCredEnv({ workspaceRoot: env.workspaceRoot });
      return { ok: true, ...r };
    }
    case 'git_filemode': {
      // 权限位变动（CIFS 常见）：查看 or 写 core.filemode
      const { readFilemode, setFilemode, filemodeHint } = await import('../git/filemode.js');
      const repoPath = String(args.repo || '').trim();
      if (!repoPath) return { ok: false, error: MSG_REPO_REQUIRED };
      // 只读：不传 apply，或显式 check:true（后者优先，避免「既 apply 又 check」时误写）
      if (args.apply !== true || args.check === true) {
        const r = readFilemode({ repoPath: repoPath });
        if (!r.ok) return { ok: false, error: r.error };
        return {
          ok: true,
          applied: false,
          repo: repoPath,
          effective: r.effective,
          local: r.local,
          global: r.global,
          modeOnlyChanges: r.modeOnly.count,
          modeOnlyFiles: r.modeOnly.files.slice(0, 50),
          hint: filemodeHint(r.effective),
          next: r.effective === false ? null : 'apply=true 可写入（默认 value:false = 忽略权限位）',
        };
      }
      const scope = (args.global === true || args.scope === 'global') ? 'global' : 'local';
      // 缺省 = false（忽略权限位，这是本工具存在的目的）；value:true 或 compare:true 才恢复「比较权限位」
      const value = args.value === true || args.compare === true;
      const w = setFilemode({ repoPath: repoPath, scope: scope, value: value });
      if (!w.ok) return { ok: false, error: w.error };
      return {
        ok: true,
        applied: true,
        repo: repoPath,
        scope: scope,
        effective: w.effective,
        modeOnlyChanges: w.modeOnly.count,
        via: w.via,
        ...(w.backup ? { backup: w.backup } : {}),
        note: w.via === 'direct-.git/config'
          ? '标准写入路径失败（CIFS 上 config.lock 的 chmod 会 EPERM），已直接改写 .git/config（已留备份）'
          : '已通过 git config 写入',
      };
    }
    case 'git_gen_ssh_key': {
      const r = generateSshKey(String(args.email || ''), { workspaceRoot: env.workspaceRoot, force: args.force === true });
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, email: r.email, privateKey: r.privateKey, pubFile: r.pubFile, pub: r.pub, note: '公钥已写入插件配置目录 *.pub，可复制粘贴到 GitHub → Settings → SSH and GPG keys' };
    }
    case 'git_sluice': {
      // 浅包装 git 透传——AI 直接调用任意 git 命令（凭据自动注入）。
      //   args 参数串按 shell 规则拆分（引号包裹的路径含空格不受影响），
      //   与 CLI git-sluice git <参数> 同实现（lib/git/wrapped-git.js runWrappedGitCapture）。
      const { runWrappedGitCapture } = await import('../git/wrapped-git.js');
      const argv = shellSplit(String(args.args || ''));
      if (argv.length === 0) return { ok: false, error: 'args 必填：git 参数串（如 "status --short"）' };
      const r = runWrappedGitCapture(argv, { workspaceRoot: env.workspaceRoot });
      return { ok: r.ok, status: r.status, stdout: r.stdout, stderr: r.stderr, command: ['git', ...argv].join(' ') };
    }
    case 'git_api': {
      // 直接调用本插件 HTTP API（28 条）——与浏览器/CLI 走**同一条代码路径**（handleHttp），
      //   不另写一份实现：避免"工具版与 HTTP 版行为分叉"（同一事实两份实现 = 必然分叉）。
      //   不传 path 时列出全部接口（从分发器 case 现读，即路由真相）。
      const { handleHttp } = await import('./http-handlers.js');
      const fs = await import('node:fs');
      const src = fs.readFileSync(new URL('./http-handlers.js', import.meta.url), 'utf8');
      const endpoints = [...new Set(src.match(/case '\/api\/git-push\/[A-Za-z0-9/_-]+'/g) || [])]
        .map((s) => s.replace("case '/api/git-push/", '').replace(/'$/, ''))
        .sort();
      // path 三种写法都认（AI 面契约：短名不写死前缀，也别让调用方记全路径）：
      //   ① 短名 `rule-slots`              → 走 /api/git-push/rule-slots（git/共享侧）
      //   ② 前缀相对 `preprocess/rule-slots` → /api/preprocess/rule-slots（预处理侧，推荐写法）
      //   ③ 完整路径 `/api/preprocess/rule-slots` → 原样
      const rawPath = String(args.path || '').trim();
      const ep = rawPath.replace(/^\/+/, '').replace(/^api\//, '');
      if (!ep) return { ok: true, count: endpoints.length, endpoints, note: '传 path 调用具体接口（如 path=status；预处理接口推荐 path=preprocess/audit）' };
      const method = String(args.method || 'GET').toUpperCase();
      let query = {};
      let body;
      try {
        if (args.query) query = JSON.parse(String(args.query));
        if (args.body) body = JSON.parse(String(args.body));
      } catch (e) {
        return { ok: false, error: `query/body 不是合法 JSON: ${e?.message || e}` };
      }
      const qs = new URLSearchParams(query).toString();
      const bodyText = body === undefined ? '' : JSON.stringify(body);
      const out = await handleHttp({
        method,
        // 已带前缀（preprocess/… 或 git-push/…）就用它；短名默认走 git-push（git/共享侧）
        url: `/api/${/^(preprocess|git-push)\//.test(ep) ? ep : `git-push/${ep}`}${qs ? '?' + qs : ''}`,
        origin: 'http://localhost', // 内部调用 = 本机同源（写类接口的 CSRF 门禁据此放行）
        headers: { host: 'localhost', 'content-length': String(bodyText.length) },
        body: bodyText,
      }, env, cfg);
      return { ok: out?.status === 200 && out?.body?.ok !== false, status: out?.status, endpoint: ep, result: out?.body };
    }
    case 'scope_check': {
      // 拼接产物作用域撞名：判定（ast/scope-collisions）+ 契约（engine/scope-policy）都在审计包，
      //   本处只做参数映射与错误包装。
      return withAuditPackage(() => auditClient.scopeCheck({
        repo: String(args.repo || env.workspaceRoot || process.cwd()),
        files: args.files,
        prefix: String(args.prefix || ''),
        allowlist: args.allowlist,
        ...(typeof args.topLevelMustBeEmpty === 'boolean' ? { topLevelMustBeEmpty: args.topLevelMustBeEmpty } : {}),
      }));
    }
    default:
      return { ok: false, error: `未知工具: ${toolName}` };
  }
}

/**
 * 调审计包的统一包装：把「包加载失败」变成工具可见的 `{ ok:false, error }`。
 * 为什么不在每处 try/catch：五个工具用同一份错误格式，AI 才能一致地判读失败原因。
 * @param {Function} call 实际调用（返回 Promise 或值）
 * @returns {Promise<object>}
 */
async function withAuditPackage(call) {
  try {
    return await call();
  } catch (e) {
    return { ok: false, error: `审计包不可用：${e?.message || e}` };
  }
}

/** 按 shell 规则拆分参数串（支持单双引号包裹含空格的路径）。 */
function shellSplit(input) {
  const out = [];
  let cur = '';
  let quote = ''; // '' | '"' | "'"
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ' ' || ch === '\t') {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** 读文件（失败返回空串，link_check 用）。 */
function readTextSafe(path = '') {
  try {
    return readFileSync(path, 'utf8');
  } catch { return ''; }
}
