// 「提交工具参数」不再由宿主定义：实现自己的参数按次走 `preprocessStages[].args`
//   （自由字典，宿主原样透传；键名→CLI 参数的映射由 provider 的 manifest 声明）。
//   本文件只保留「是否有预处理实现在位」这一个判据（CLI 用法展示用）。
import { resolveGateProvider } from '../preprocess/providers.js';

/**
 * 当前是否有预处理实现在位（决定 CLI 是否展示「提交前预处理」相关用法）。
 * @param {object} [cfg] 插件配置
 * @param {boolean} [hasBuiltinEngine] 仅供测试注入
 * @returns {boolean}
 */
function preprocessAvailable(cfg = {}, hasBuiltinEngine) {
  if (cfg && cfg.preCommit && cfg.preCommit.command) return true;
  const available = resolveGateProvider().ok;
  return typeof hasBuiltinEngine === 'boolean' ? hasBuiltinEngine : available;
}

export { preprocessAvailable };

/**
 * 解析注册表条目的 params（支持数组与函数两种形态）。
 * 函数形态用于「参数按当前配置动态组装」——本意是 git 侧不写死审计层参数。
 * @param {{params: Array|Function}} entry
 * @param {object} [cfg] 当前插件配置（函数形态时传入）
 * @returns {Array} 参数 schema 数组
 */
export function resolveEntryParams(entry, cfg, hasBuiltinEngine) {
  const raw = entry && entry.params;
  // 第三个参数只为「测试可注入内置引擎可用性」而存在：生产调用不传 ⇒ 走真实文件存在性判断
  return typeof raw === 'function' ? (raw(cfg || {}, hasBuiltinEngine) || []) : (raw || []);
}

/**
 * 工具命令注册表（方案 B——命令注册表元数据驱动，免维护 CLI）
 *
 * 单一规则源：CLI 命令、宿主工具 schema、帮助文档三处同源生成——
 *   新增/改工具只改本注册表一处，CLI 自动对齐（CLI 独立于 DSH 运行：本地 lib 直调 callTool）。
 *
 * 条目字段：
 *   name        插件工具名（宿主注册用）
 *   cli         CLI 命令名（缺省 = name 去下划线）
 *   description 工具说明（帮助/注入文本）
 *   params      参数 schema：{ flag, type: string|boolean, positional?: 位置索引,
 *                required?, default?, enum?, desc }
 *   无 cli 的命令 = 仅工具（宿主用），CLI 不生成命令。
 */

export const TOOL_REGISTRY = [
  {
    name: 'git_scan', cli: 'scan', description: '扫描 git 仓库（分支/remote/未提交/未推送/最近活动）。root=扫描根目录、paths=额外仓库（逗号分隔）、extraReposFile=仓库清单文件——查「哪些仓库有改动/未推送」用它',
    params: [
      { flag: 'root', type: 'string', positional: 0, desc: '扫描根目录（默认取配置 defaultScanRoot）' },
      { flag: 'paths', type: 'string', desc: '额外仓库绝对路径（逗号分隔）' },
      { flag: 'extraReposFile', type: 'string', desc: 'extraRepos 配置文件路径（每行一个仓库）' },
    ],
  },
  {
    name: 'git_commit_push', cli: 'commit', description: '一键提交并推送：一次调用 = 审计（blocker 拦截，可关）→ 有改动才 commit → 有可推内容才 push。零改动是**正常成功路径**：返回 ok:true + committed:false（job 状态 completed，不是失败）；远端已最新则 ok:true + pushed:false；本地领先远端的已提交内容照样会推。message 必填（零改动时用不到）；push=false 只提交；dryRun 只模拟',
    // params 用函数形态：按当前配置求值。实现自己的参数不进签名——按次覆盖走 preprocessStages[].args
    params: (cfg, hasBuiltinEngine) => [
      { flag: 'repo', type: 'string', positional: 0, required: true, desc: '仓库绝对路径' },
      { flag: 'message', type: 'string', required: true, desc: 'commit message（字符串，必填）：可写整条提交信息；要传结构化多条目请用 messageItems（它会作为要点与正文）' },
      // ⚠️ 数组/对象形态**必须走独立参数**：宿主在进插件之前先按工具 JSON schema 校验参数，
      //   而它对 message 这类标量参数只认 type:'string'（实测 anyOf 与「类型数组」两种写法
      //   都被读成 string ✗，报 invalid arguments: "message" must be a string ⇒ 非字符串根本到不了插件 ✓）
      { flag: 'messageItems', type: 'array', desc: '结构化条目数组：元素为字符串，或 {what,type?,scope?,why?,verify?,refs?}；仅 what 必填，type/scope/why/verify/refs 可空' },
      { flag: 'push', type: 'boolean', default: true, desc: '是否推送（默认 true）' },
      { flag: 'dryRun', type: 'boolean', desc: 'dry-run 只模拟不写入' },
      { flag: 'force', type: 'boolean', desc: 'force 强推（谨慎）' },
      { flag: 'ignorePatterns', type: 'string', desc: '自定义忽略 pattern（追加 .gitignore）' },
      { flag: 'pushConfirmed', type: 'boolean', desc: '推送门禁放行' },
      { flag: 'paths', type: 'string', desc: '精确 add 路径（逗号分隔）' },
      // 本次调用的预处理链（覆盖配置文件里的 preCommit.stages）。
      //   元素两种形态：{command,args?,onFail?,timeoutMs?} 跑任意脚本，或 {provider,onFail?,timeoutMs?} 走 provider 解析。
      { flag: 'preprocessStages', type: 'array', desc: '本次调用的预处理阶段链（数组顺序即执行顺序，覆盖配置）。**空数组 = 这一次不跑任何预处理**；不传 = 按配置文件走。元素两种：① {provider, args?, onFail?, timeoutMs?} —— provider 走注册表解析，args 是**该实现自己的参数**（自由字典，宿主原样透传，键名见该实现的 manifest，如 audit 的 exemptPaths/reason）；② {command, args?, onFail?, timeoutMs?} —— 跑任意脚本，args 是字符串数组且支持占位符 {repo}/{filesFile}/{filesCount}/{stage}。onFail=block|warn|skip（缺省 block）' },
      { flag: 'remote', type: 'string', desc: '推送目标 remote（多 remote / fork 场景；缺省 origin）。推送与核验使用同一 remote' },
      { flag: 'waitCi', type: 'boolean', desc: '推送后等 CI 结果（默认不等）：按推送的 sha 查 GitHub Actions，全绿=通过、任一失败=ciFailed、超时/无 CI 如实回报' },
      { flag: 'ciTimeoutSec', type: 'number', desc: '等 CI 的上限秒数（默认 900）' },
      // 注意：**不再从 provider 收集顶层参数**。实现自己的参数走 `preprocessStages[].args`
      //   （自由字典，宿主原样透传、按 manifest 的 cliFlagMap 翻 CLI flag）——
      //   工具签名因此不含任何实现专名。
    ],
  },
  {
    name: 'audit_ignore', description: '审计忽略清单（.auditignore）读写：集中声明「这条规则在这个文件/目录上不算问题」。action=add/remove/list/check/migrate；**默认 dryRun，真写传 dryRun=false**。文件名由工具固定（别自己拼：写成 .adultignore 会静默失效且不报错）。add 时 rule 留空 = 整个文件/目录豁免；给了 rule = 只免那条规则（逗号分隔，如 readability/magic-number-smart）。check 会校验格式并列「没写理由」的条目',
    params: [
      { flag: 'action', type: 'string', required: true, enum: ['add', 'remove', 'list', 'check', 'migrate'], desc: 'add 加 / remove 删 / list 列 / check 校验 / migrate 把误拼文件名搬进标准名' },
      { flag: 'repo', type: 'string', desc: '仓库根（缺省当前工作目录）' },
      { flag: 'path', type: 'string', desc: '相对仓库根的路径（add/remove 必填）' },
      { flag: 'rule', type: 'string', desc: '细粒度规则名（逗号分隔）；留空 = 整文件/目录豁免' },
      { flag: 'reason', type: 'string', desc: '理由（建议写：没有理由的豁免半年后无法判断能否删除）' },
      { flag: 'dryRun', type: 'boolean', desc: '默认 true 只预演；真写传 false' },
    ],
  },
  {
    name: 'exempt', description: '注释豁免工具：给文件加/删 dsh-skip-* 豁免注释（自动选标记、校验真生效）。action=add/remove/list/check；path 相对仓库根（支持数组）；scope=header|line；rule 用于推导标记（写错会拒绝并给正确标记）',
    params: [
      { flag: 'action', type: 'string', required: true, enum: ['add', 'remove', 'list', 'check'], desc: '动作：add 加 / remove 删 / list 盘点 / check 校验' },
      { flag: 'repo', type: 'string', desc: '仓库根（缺省当前工作目录）' },
      { flag: 'path', type: 'array', desc: '目标文件（相对仓库根；数组支持多文件，多文件时不允许 line）' },
      { flag: 'line', type: 'number', desc: '1-based 行号（scope=line 且单文件时必填）' },
      { flag: 'scope', type: 'string', enum: ['header', 'line'], desc: 'header=文件头前 3 行 / line=该行行尾' },
      { flag: 'rule', type: 'string', desc: '规则名（如 maintainability/max-complexity），用于推导正确标记' },
      { flag: 'marker', type: 'string', desc: '显式指定 dsh-skip-*（与 rule 推导冲突时报错）' },
      { flag: 'reason', type: 'string', desc: '写进注释的理由（可选）' },
      { flag: 'dryRun', type: 'boolean', desc: '只预览不写盘' },
    ],
  },
  {
    // code_audit 不给 CLI 命令（cli 缺省）——CLI audit 用 lib/cli（完整 findings，独立于 DSH）；
    //   工具 code_audit 输出 API 指引（宿主场景有聚合 API）。CLI 独立审计不能依赖宿主 API。
    name: 'code_audit', description: '审计仓库：L0 静态检查+10 维度评分（0-100）。默认返回全量 findings+yaml（可直接读问题明细）；includeFindings=false 或 summaryOnly=true 只要评分与摘要；scope=full|diff；history=历史提交审计',
    params: [
      { flag: 'repo', type: 'string', positional: 0, required: true, desc: '仓库绝对路径' },
      { flag: 'scope', type: 'string', enum: ['full', 'diff'], default: 'full', desc: '审计范围' },
      { flag: 'rulesetDir', type: 'string', desc: '自定规则目录' },
      { flag: 'llm', type: 'boolean', desc: '追加 LLM 深度审查' },
      { flag: 'includeIgnored', type: 'boolean', desc: '含 .gitignore 忽略文件' },
      { flag: 'history', type: 'boolean', desc: '历史提交审计' },
      { flag: 'since', type: 'string', desc: 'history 起始提交' },
      { flag: 'until', type: 'string', desc: 'history 结束提交' },
      { flag: 'outDir', type: 'string', desc: 'history 报告目录' },
      { flag: 'json', type: 'boolean', desc: 'JSON 输出（完整返回）' },
      { flag: 'includeFindings', type: 'boolean', desc: '默认 true：返回全量审计结果（findings+yaml）；传 false 精简为评分/摘要/API 指引' },
      { flag: 'summaryOnly', type: 'boolean', desc: '只要评分与摘要（等价 includeFindings=false 的语义，更直观）' },
    ],
  },
  {
    name: 'git_clone', cli: 'clone', description: '从 GitHub clone 仓库（Git Data API，不直连 github.com）。target=owner/repo 或完整 URL、dest=目标目录（缺省 workspaceRoot，已存在非空拒绝防覆盖）、branch=分支、history=重建真实提交历史（可推回远端；默认开，传 false 退回整树快照）',
    params: [
      { flag: 'target', type: 'string', positional: 0, required: true, desc: 'owner/repo 或完整 URL' },
      { flag: 'dest', type: 'string', desc: '目标目录（缺省 workspaceRoot）' },
      { flag: 'branch', type: 'string', desc: '分支名' },
      // 真实历史模式（**默认开**）：用 git fetch 取回原始对象，克隆结果与远端逐字节一致；
      //   传 history=false 可退回整树快照（与远端无祖先、不能推回）。
      { flag: 'history', type: 'boolean', default: true, desc: '重建真实提交历史（默认开；传 false 退回整树快照）' },
      { flag: 'historyDepth', type: 'number', desc: 'history 模式拉链深度上限（不传=全量历史）' },
    ],
  },
  {
    name: 'git_remote_create', cli: 'remote-create', description: '按项目文件夹创建 GitHub 远端仓库（缺省 private；dryRun 只探测预演不创建）',
    params: [
      { flag: 'repo', type: 'string', positional: 0, required: true, desc: '本地 git 仓库绝对路径' },
      { flag: 'visibility', type: 'string', enum: ['public', 'private'], default: 'private', desc: '可见性' },
      { flag: 'pushInitial', type: 'boolean', desc: '建仓后做首次推送（本地无提交时先本地提交，再走 Git Data API 上传；CIFS 上不需 git remote add）' },
      { flag: 'dryRun', type: 'boolean', desc: '只探测预演' },
    ],
  },
  {
    name: 'github_issue', cli: 'issue', description: 'GitHub Issue：list（列 issue，自动排除 PR）/ create（新建）/ comment（评论）/ close（关闭）。**刻意不提供删除**——破坏性操作不开口子。repo=owner/repo、number=issue 编号、title/body/labels 按动作需要。**create/comment/close 默认 dryRun**：只返回将要发出的 method/path/body，不碰远端；确认无误后传 dryRun:false 才真正提交',
    params: [
      { flag: 'action', type: 'string', enum: ['list', 'create', 'comment', 'close'], default: 'list', desc: '动作' },
      { flag: 'repo', type: 'string', positional: 0, required: true, desc: 'owner/repo' },
      { flag: 'number', type: 'number', desc: 'issue 编号（comment/close 必填）' },
      { flag: 'title', type: 'string', desc: '标题（create 必填）' },
      { flag: 'body', type: 'string', desc: '正文 / 评论内容' },
      { flag: 'labels', type: 'array', desc: '标签（create 用）' },
      { flag: 'state', type: 'string', enum: ['open', 'closed', 'all'], default: 'open', desc: 'list 过滤' },
      { flag: 'limit', type: 'number', desc: 'list 条数（默认 30，上限 100）' },
      { flag: 'dryRun', type: 'boolean', default: true, desc: '写操作（create/comment/close）默认只预览将发出的请求；真写需显式关闭' },
      { flag: 'json', type: 'boolean', desc: 'JSON 输出（完整返回）' },
    ],
  },
  {
    name: 'github_pr', cli: 'pr', description: 'GitHub Pull Request：list / create / comment / files（改动文件清单）/ commits（提交清单）。**刻意不提供 merge 与 review**——合并代码与代行审批都是不可逆的远端状态变更，让用户去网页操作。create 需 repo + title + head（源分支，跨 fork 写 owner:分支）',
    params: [
      { flag: 'action', type: 'string', enum: ['list', 'create', 'comment', 'files', 'commits'], default: 'list', desc: '动作' },
      { flag: 'repo', type: 'string', positional: 0, required: true, desc: 'owner/repo' },
      { flag: 'number', type: 'number', desc: 'PR 编号（comment/files/commits 必填）' },
      { flag: 'title', type: 'string', desc: '标题（create 必填）' },
      { flag: 'head', type: 'string', desc: '源分支（create 必填；跨 fork 写 owner:分支名）' },
      { flag: 'base', type: 'string', desc: '目标分支（create 可选，缺省用仓库默认分支）' },
      { flag: 'body', type: 'string', desc: '正文 / 评论内容' },
      { flag: 'draft', type: 'boolean', desc: '建为草稿 PR' },
      { flag: 'state', type: 'string', enum: ['open', 'closed', 'all'], default: 'open', desc: 'list 过滤' },
      { flag: 'limit', type: 'number', desc: 'list 条数（默认 30，上限 100）' },
      { flag: 'json', type: 'boolean', desc: 'JSON 输出（完整返回）' },
    ],
  },
  {
    name: 'git_remote_rename', cli: 'rename', description: '给 GitHub 远程仓库改名（PATCH /repos/{owner}/{repo} 的 name 字段）。**dryRun 默认开**：只报告当前名→新名、会改哪些本地 remote，并逐条列出旧名在仓库里出现的位置（package.json/README/CI/文档），确认后传 dryRun=false 才真改；真改成功后自动把 origin 等 remote 同步到新地址。改名不可逆（旧地址只做 301 跳转），外部引用需自行更新',
    params: [
      { flag: 'repo', type: 'string', positional: 0, required: true, desc: '本地 git 仓库绝对路径' },
      { flag: 'newName', type: 'string', positional: 1, required: true, desc: '新仓库名（字母数字 . _ -，≤100 字符）' },
      { flag: 'dryRun', type: 'boolean', desc: '只预演不真改（默认 true）' },
      { flag: 'updateRemotes', type: 'boolean', desc: '改完同步本地 remote（默认 true）' },
    ],
  },
  {
    name: 'git_ci_watch', description: 'CI 监控：注册宿主后台 job 一直轮询 GitHub Actions；**CI 失败就把 job 记为 failed**（成功不报，继续盯）。不给 sha = 持续监控该分支的新提交（首轮已有的已完成 run 不追讨）；给 sha = 盯这一次提交，出结果就结束（成功 completed / 失败 failed）。判定字段：status（非 completed = 还在跑）+ conclusion（success/neutral/skipped = 通过，其余 = 失败）。job 可用 job_output 查、job_kill 停',
    params: [
      { flag: 'repo', type: 'string', desc: '本地 git 仓库绝对路径（缺省会话工作区）' },
      { flag: 'sha', type: 'string', desc: '只盯这个提交（缺省=持续监控该分支新提交）' },
      { flag: 'branch', type: 'string', desc: '监控分支（缺省当前分支）' },
      { flag: 'intervalMs', type: 'number', desc: '轮询间隔毫秒（缺省 30000）' },
      { flag: 'workflow', type: 'string', desc: '只监控指定 workflow（名字/yml 文件名/id 都认，如 build.yml）' },
      { flag: 'includeExisting', type: 'boolean', desc: '首轮也判定已完成的 run（缺省 false：不追讨历史失败；给 true 可用已知失败的 workflow 当测试）' },
    ],
  },
  {
    name: 'git_tag', cli: 'tag', description: '仓库 tag 管理：打（create）/ 推（push）/ 列（list）/ 删（delete）。**dryRun 默认开**——create/push/delete 都要显式 dryRun:false 才真做，delete 还要 confirm:true（不可逆）。打 tag 走「GitHub API 优先、git 协议回退」两条通道：API 与插件其它远端操作一致且能精确预演，本地已有 annotated tag 时 git 推送更保真。同名 tag 默认不覆盖，要覆盖传 force（会移动 ref）。sha 缺省取 HEAD',
    params: [
      { flag: 'repo', type: 'string', positional: 0, required: true, desc: '本地 git 仓库绝对路径' },
      { flag: 'action', type: 'string', enum: ['create', 'push', 'list', 'delete'], desc: 'create（缺省）| push | list | delete' },
      { flag: 'tag', type: 'string', positional: 1, desc: 'tag 名（create/push/delete 必填；list 时可作过滤模式）' },
      { flag: 'sha', type: 'string', desc: '目标提交 sha（缺省 HEAD；不猜分支）' },
      { flag: 'message', type: 'string', desc: '说明：给了即建 annotated tag（缺省建轻量 tag）' },
      { flag: 'push', type: 'boolean', desc: 'create 后立即推远端' },
      { flag: 'force', type: 'boolean', desc: '允许覆盖同名 tag（会移动 ref，语义上等于改发布）' },
      { flag: 'confirm', type: 'boolean', desc: 'delete 真删必须传（不可逆）' },
      { flag: 'deleteRemote', type: 'boolean', desc: 'delete 时是否同时删远端（默认 true）' },
      { flag: 'remoteTags', type: 'boolean', desc: 'list 时同时列远端 tag（需要 token）' },
      { flag: 'dryRun', type: 'boolean', desc: '只预演不落盘（默认 true）' },
    ],
  },
  {
    name: 'git_set_visibility', cli: 'set-visibility', description: '切换 GitHub 仓库 public/private（改 public 有敏感信息暴露风险——先确认无凭据/隐私）',
    params: [
      { flag: 'repo', type: 'string', positional: 0, required: true, desc: '本地 git 仓库绝对路径' },
      { flag: 'visibility', type: 'string', enum: ['public', 'private'], required: true, desc: 'public | private' },
    ],
  },
  {
    name: 'io_scan', description: 'I/O 风险扫描（AST 四级分级 high/medium/low/safe——与审计 io-risk 同标准）。repo=目标（默认工作区）、writeOnly=只看写操作',
    params: [
      { flag: 'repo', type: 'string', positional: 0, desc: '扫描目标（默认工作区）' },
      { flag: 'writeOnly', type: 'boolean', desc: '只看写操作' },
    ],
  },
  {
    name: 'npm_unpublish', cli: 'unpublish', description: '从 npm registry 撤包（不可逆）：默认 dryRun 只预检——查版本是否存在、是否被 dist-tag 指向、发布距今是否在 72h 窗口内、是否该包唯一版本，并说明撤掉的后果；真撤需同时传 dryRun:false 与 confirm:true。超出 72h 只有「无依赖者+周下载<300+单一维护者」才允许，不满足请改用 deprecate',
    params: [
      { flag: 'name', type: 'string', positional: 0, required: true, desc: '包名（支持 @scope/name）' },
      { flag: 'version', type: 'string', positional: 1, desc: '要撤的版本（整包撤请改用 wholePackage:true）' },
      { flag: 'wholePackage', type: 'boolean', desc: '撤整个包（所有版本，会给 npm unpublish 加 --force）' },
      { flag: 'dryRun', type: 'boolean', desc: '只预检不真撤（默认 true）' },
      { flag: 'confirm', type: 'boolean', desc: '真撤确认（dryRun:false 时必填）' },
    ],
  },
  {
    name: 'npm_publish', cli: 'npm-publish',
    description: 'npm 发包（后台 job + dryRun）。**网络边界（重要）**：dryRun 预演**会查询真实上游 registry**（GET /<包名> 查版本占用，只读）；但**绝不会写入公共 registry**（发包必须 confirm=true 且 dryRun=false）。想要全程不碰公网，用 localPreview=true（起本地 registry，publish/install/加载全走本机）。dir=目标包目录、tag=发布 tag（默认 latest）、otp=2FA 口令、localPreview=本地 registry 彩排（默认关）。前置体检：private:true 拦截、同名版本占用检测、npm pack 文件清单。凭据由插件托管（config.json 的 npmToken），无需 npm login',
    params: [
      { flag: 'dir', type: 'string', positional: 0, desc: '目标包目录（缺省工作区）' },
      { flag: 'dryRun', type: 'boolean', desc: '只预演（默认 true，不写 registry）' },
      { flag: 'tag', type: 'string', desc: '发布 tag（latest/beta/next/rc/…，默认 latest）' },
      { flag: 'otp', type: 'string', desc: '2FA 一次性口令（可选）' },
      { flag: 'confirm', type: 'boolean', desc: '真发确认（dryRun=false 时必填）' },
      { flag: 'no-dry-run', type: 'boolean', desc: '关闭 dry-run（= dryRun:false；真发还需 --confirm）' },
      { flag: 'waitVisible', type: 'boolean', desc: '发布后等待 registry 可见（默认 false：上传成功即为成功，可见延迟是已知现象；true 时每分钟查一次、最多 5 分钟）' },
      { flag: 'json', type: 'boolean', desc: 'JSON 输出（CLI 用；与其它工具同口径）' },
          { flag: 'skipSmoke', type: 'boolean', desc: '跳过发布前冒烟（默认跑：pack→干净目录安装→import 公开面→解析依赖；关掉会失去“装得上”这层门禁）' },
      { flag: 'localPreview', type: 'boolean', desc: '本地 registry 彩排（默认关）：起本机 registry，publish → install → 加载公开面全走它，**全程不碰公网**（连版本占用查询也不走公网）。分钟级，发版前建议开一次' },
    ],
  },
  {
    name: 'git_clone_preview', cli: 'clone-preview', description: 'clone 预演（不落盘——报告将拉取什么）。target=owner/repo、branch=分支——clone 前先看要拉什么',
    params: [
      { flag: 'target', type: 'string', positional: 0, required: true, desc: 'owner/repo' },
      { flag: 'branch', type: 'string', desc: '分支名' },
    ],
  },
  {
    name: 'link_check', description: '检查文档链接有效性（md/txt 内 URL——只报 warning 不拦截提交）。path=文件或目录（默认工作区）',
    params: [
      { flag: 'path', type: 'string', positional: 0, desc: '文件或目录（默认工作区）' },
    ],
  },
  {
    name: 'git_identity_rewrite', cli: 'identity-rewrite', description: '提交身份历史改写：把仓库里非规范身份（工具/AI 产生的 agent@dsh.local、eightfs@local、v2-clone@local，以及账号 noreply 的旧变体）的作者/committer 统一成登录账号的规范身份。默认 dryRun 只报告；真改写会先建备份引用、自检（提交数/工作树/身份全规范）通过才用 force-with-lease 强推；只处理 origin 属于登录账号的仓库。paths=仓库路径，root=扫描根',
    params: [
      { flag: 'paths', type: 'string', positional: 0, desc: '目标仓库路径（逗号分隔；缺省按 root 扫描工作区）' },
      { flag: 'root', type: 'string', desc: '扫描根目录（缺省取配置 defaultScanRoot）' },
      { flag: 'dryRun', type: 'boolean', desc: '只预演不写入（默认 true；真改写传 false 或用 --write）' },
      { flag: 'write', type: 'boolean', desc: '真正改写（等价 dryRun:false）' },
      { flag: 'push', type: 'boolean', desc: '自检通过后 force-with-lease 强推远端' },
      { flag: 'extraEmails', type: 'string', desc: '额外要统一的邮箱（逗号分隔，如历史里出现过的真实邮箱）' },
      { flag: 'json', type: 'boolean', desc: 'JSON 输出（CLI：git-sluice identity-rewrite --json）' },
    ],
  },
  {
    name: 'git_account_check', cli: 'account-check', description: '校验 GitHub 账号与凭据：token 在线校验 + SSH 公钥指纹——返回登录态/用户名/公钥数/套餐。token 不传自动解析；sshPub 非空顺带持久化',
    params: [
      { flag: 'sshPub', type: 'string', desc: 'SSH 公钥内容（顺带持久化）' },
      { flag: 'token', type: 'string', desc: 'GitHub token（不传自动解析）' },
    ],
  },
  {
    name: 'git_cred_env', cli: 'cred-env', description: '输出插件凭据的环境变量前缀（SSH GIT_SSH_COMMAND / HTTPS GIT_ASKPASS）——任意外部 git 命令前粘贴用，不含明文',
    params: [],
  },
  {
    name: 'git_filemode', cli: 'filemode', description: '查看/设置 core.filemode（忽略权限位变动）：CIFS/SMB 或容器卷上新建文件是 755/777、仓库记录 644 时，git 会把每个新文件都算成改动（内容没变）——把它设为 false 即可让 git 不比权限位。repo 必填；apply=true 才写；scope=local（默认，写本仓 .git/config）|global（写 ~/.gitconfig）',
    params: [
      { flag: 'repo', type: 'string', positional: 0, required: true, desc: '仓库绝对路径' },
      { flag: 'apply', type: 'boolean', desc: 'true=写入设置；缺省只查看（不写盘）' },
      { flag: 'scope', type: 'string', desc: "写入位置：local（默认，本仓 .git/config）| global（~/.gitconfig）" },
      { flag: 'global', type: 'boolean', desc: '等价 scope:"global"（写 ~/.gitconfig，影响所有仓库；显式才生效）' },
      { flag: 'value', type: 'boolean', default: false, desc: '目标值：false=忽略权限位（默认）| true=恢复比较权限位' },
      { flag: 'compare', type: 'boolean', desc: '等价 value:true（反向恢复成「比较权限位」）' },
      { flag: 'check', type: 'boolean', desc: '只读模式（等价不传 apply）：只报告当前值与纯权限变动条数，不写任何配置' },
      { flag: 'json', type: 'boolean', desc: 'JSON 输出（CLI 用）' },
    ],
  },
  {
    name: 'git_gen_ssh_key', cli: 'gen-ssh-key', description: '生成 SSH 密钥对（写入插件配置目录；私钥不出本机——公钥整行回传）。email 必填；force 覆盖（先备份可恢复）',
    params: [
      { flag: 'email', type: 'string', positional: 0, required: true, desc: '邮箱（x@y.z）' },
      { flag: 'force', type: 'boolean', desc: '已存在时强制覆盖（先备份）' },
    ],
  },
  {
    name: 'git_sluice', cli: 'git', description: '浅包装 git 透传：AI 直接调用任意 git 命令（log/diff/branch/tag 等），凭据自动注入（SSH 私钥 / HTTPS token askpass）。args 传与 git 完全一致的参数串（空格分隔；路径含空格用引号包裹，例 status --short 或 log --oneline -5），返回退出码 status + stdout/stderr 原文。高频写操作（提交/推送/clone）仍优先 git_commit_push/git_clone 专用工具（自带审计门禁）。',
    params: [
      { flag: 'args', type: 'string', positional: 0, desc: 'git 参数串（与 git 完全一致，空格分隔）' },
    ],
  },
  {
    name: 'git_api', cli: 'api', description: '直接调用本插件的 HTTP API（36 条接口，与浏览器/CLI 同源实现：内部走 handleHttp 同一条代码路径）。path=接口名：git/共享接口传短名（如 status / settings-get），预处理接口推荐前缀相对写法（如 preprocess/audit、preprocess/rule-slots），也接受完整路径（/api/preprocess/…）；短名形式仍可用（走 /api/git-push/*）；旧审计前缀 /api/git-audit/* 与 /api/git-push/{那5条} 已完全下线（404）；method 默认 GET（**有副作用的接口必须显式传 method: POST**，否则 405 METHOD_NOT_ALLOWED；判据表见 http-handlers.js 的 POST_ONLY_OPS）；query=查询参数 JSON（如 {"mode":"full"}）；body=POST 请求体 JSON；不传 path 则列出全部可用接口。写类接口（settings-set / repo-push 等）内部调用按本机同源放行。',
    params: [
      { flag: 'path', type: 'string', positional: 0, desc: '接口名（缺省 = 列出全部接口）；预处理接口推荐 preprocess/<接口> 前缀相对写法，也接受 /api/preprocess/… 全路径' },
      { flag: 'method', type: 'string', desc: 'HTTP 方法（默认 GET；写操作传 POST）' },
      { flag: 'query', type: 'string', desc: '查询参数 JSON 字符串，如 {"mode":"full"}' },
      { flag: 'body', type: 'string', desc: 'POST 请求体 JSON 字符串' },
    ],
  },
  {
    name: 'scope_check', description: '检查 JS 拼接产物的作用域撞名（多段 JS 拼进同一作用域时，同帧内 var/function 同名会让后者静默顶掉前者、运行时毫无报错线索）。判定按真实作用域帧——两个不同函数里的同名局部变量不算撞名。默认只查「同一函数帧内重名」（通用，任何项目可用）；被查项目在 package.json 的 dshScopeCheck 声明了 files/prefix/allowlist/topLevelMustBeEmpty 时，按**项目自己的契约**追加查「顶层零声明 + 共享作用域命名前缀」，没声明就不查前缀（不拿本项目的 dshgp_ 要求别人）。files 缺省取项目 dshScopeCheck.files',
    params: [
      { flag: 'files', type: 'string', positional: 0, desc: '目标文件（逗号分隔；缺省读项目 package.json 的 dshScopeCheck.files）' },
      { flag: 'repo', type: 'string', desc: '仓库根（缺省当前工作目录）' },
      { flag: 'prefix', type: 'string', desc: '显式前缀（如 dshgp_）：显式给了就对所有目标文件生效，不再按项目契约决定' },
      { flag: 'allowlist', type: 'string', desc: '前缀例外名单（逗号分隔，覆盖项目声明）' },
      // flag 与 package.json 的键同名：一处词汇，不做 CLI/配置两套命名
      { flag: 'topLevelMustBeEmpty', type: 'boolean', desc: '显式要求文件顶层零声明（不给则按项目声明；CLI 写作 --top-level-must-be-empty）' },
      { flag: 'json', type: 'boolean', desc: 'JSON 输出（CLI：git-sluice scope-check --json）' },
    ],
  },
];

/**
 * 注册表驱动参数解析（CLI 与工具同源——schema 通用解析）：
 *   positional 按索引、--flag value/--flag=value、boolean --flag、
 *   default 填充、required/enum 校验。
 * @param {string[]} rest CLI 参数串
 * @param {Array} params 注册表 params
 * @returns {{args?: object, error?: string}}
 */
/**
 * 解析一个 `--flag` token（兼容 `--k=v` 与 `--k v` 两种形态），就地写入 args。
 *
 * 为什么单独成函数：原 parseRegistryArgs 把「flag 取值 / 布尔开关 / 缺值判定 / 越界看下一个 token」
 *   全挤在循环里，圈复杂度 21（阈值 10，自审 max-cyclomatic-complexity 高风险）。
 *
 * @returns {{error?: string, consumedNext?: boolean}} consumedNext=true 表示值来自下一个 token（调用方需 i++）
 */
function applyFlagToken(args, tok, rest, i, byFlag) {
  const eq = tok.indexOf('=');
  const optName = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
  // CLI 用 kebab（--max-file-mb / --extra-emails），注册表参数名用 camelCase（maxFileMb / extraEmails）——
  //   两种写法都认，否则声明了参数却从 CLI 传不进来（实测：--extra-emails 报「未知参数」）。
  const camel = optName.replace(/-([a-z])/g, (m, c) => c.toUpperCase());
  const p = byFlag.get(optName) || byFlag.get(camel);
  if (!p) return { error: `未知参数 --${optName}` };
  if (p.type === 'boolean') {
    args[p.flag] = eq >= 0 ? !['false', '0'].includes(tok.slice(eq + 1)) : true;
    return {};
  }
  const optValue = eq >= 0 ? tok.slice(eq + 1) : rest[i + 1];
  if (optValue === undefined || String(optValue).startsWith('--')) return { error: `--${optName} 需要值` };
  args[p.flag] = optValue;
  return { consumedNext: eq < 0 };
}

/** 必填与枚举约束校验；返回错误文案（空串=通过）。 */
function validateParamConstraints(args, params) {
  for (const p of params) {
    if (p.required && args[p.flag] === undefined) return `缺少必填参数 ${p.flag}`;
    if (p.enum && args[p.flag] !== undefined && !p.enum.includes(args[p.flag])) return `${p.flag} 取值必须为 ${p.enum.join('|')}`;
  }
  return '';
}

export function parseRegistryArgs(rest = [], params = []) {
  const args = {};
  const byFlag = new Map(params.map((p) => [p.flag, p]));
  const positional = params.filter((p) => p.positional !== undefined).sort((a, b) => a.positional - b.positional);
  let pi = 0;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith('--')) {
      const r = applyFlagToken(args, tok, rest, i, byFlag);
      if (r.error) return { error: r.error };
      if (r.consumedNext) i++;
    } else {
      const p = positional[pi++];
      if (!p) return { error: `多余的位置参数：${tok}` };
      args[p.flag] = tok;
    }
  }
  for (const p of params) if (args[p.flag] === undefined && p.default !== undefined) args[p.flag] = p.default;
  const err = validateParamConstraints(args, params);
  return err ? { error: err } : { args };
}

/** 工具名 → 注册表项（快速查找）。 */
export function registryByName(name) {
  return TOOL_REGISTRY.find((t) => t.name === name);
}

/** CLI 命令名 → 注册表项。 */
export function registryByCli(cli) {
  return TOOL_REGISTRY.find((t) => t.cli === cli || (t.cli === undefined && t.name.replace(/_/g, '-') === cli));
}

/** 工具清单注入文本（宿主工具注册 + 帮助——同源生成）。 */
export function buildToolsListText() {
  return TOOL_REGISTRY.map((t) => `${t.name}（${t.description}）`).join(' / ');
}