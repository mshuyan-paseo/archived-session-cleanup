# 归档会话清理 — 原始需求档案

- 插件 ID：`archived-session-cleanup`
- 最后更新：`2026-12-25`（派单 240-J / R102：旧同步清理接口退役，详见 REQ-16；当前基线版本为 `0.7.14`（v0.7.14 已于 2026-12-25 发布，本单不改版本号、不发版、不推送），当前共享脱敏母版为 R76 终审 `shared/private-text-redaction.ts` = `8d87cd8229261e8ac6f418ca1302c677956d0cc1e108b0af4896ad2806face6a`（`8d87cd82…`，560 条向量 `dcb110af…`）；本轮未触碰共享母版、向量与模板脚本。以下为此前开发期记录，其中所述版本号（如 0.7.12/0.7.13/0.7.14 发布前状态）与母版哈希均为当时状态）：2026-12-24 派单 243-R86 R2 收尾（先红后绿，见 REQ-15 第 7 条）：reconciler.auditEphemeral 补传引擎回执 notice，Antigravity zero_step 清理后仍有 brain/annotations 附属数据时，回执与持久 audit-log.jsonl 均保留 deleted_with_ancillary_residue、准确 categories 与相对脱敏位置；新增真实默认审计落盘回归；未改共享脱敏母版，版本保持 0.7.12，不发版。前次 派单 243-R86 独立审查修复（先红后绿，见 REQ-15）：① [必修-1] commitGate 预写 beginAttempts await 后 residual/archived 的同步 isStillAllowed 除 owner 复活/归档态外一并复查 observer.isNativeSessionShared（含 DSH 别名规范化）；新共享者在预写窗口抵达时零 purge、账本 Q→pending。② [修复引入-1] createEphemeralExecutor 的 zero_step_conversation 重新接入正式 Antigravity 生命周期 adapter（getLifecycleAdapter 绑定生产 adapterDependencies、官方 agy conversations clean --yes <uuid>、engine commitGate + 前后 fresh inspect），并用只读 step_count=0 签名闸门保证正常多步会话即使被伪造为空壳也绝不删除。③ [建议-1] reconciler 层 2 执行期对复活/共享受保护 ref 不再静默 continue，产出明确 skipped 结果行、skipped 审计与 processed/skipped 进度；客户端完成提示同步改为 info 说明已跳过，不再显示绿色成功文案。④ [建议-2] 补真实 createResidualGuard/createLiveArchivedGuard 负向分支与账本 enqueue/recordFailure/markNeedsAttention 运行期凭据/路径/邮箱脱敏落盘回归。⑤ [建议-3] 清理旧批量加速注释与需求措辞，如实记录生产为逐目标独立调用、不再合并 Antigravity CLI/共享 SQLite。未触碰 shared/private-text-redaction.ts 母版，版本保持 0.7.12，不发版、不安装/重载插件；证据日志 asc-232/r86-fix/）；前次 232 final 收口（主控核验 A/B/C 后独占仓库并推送 `origin/dev`，版本保持 `0.7.12`，不发版/不改 main/tag/不安装重载插件）：① 主控裁决落地：`server/adapters/antigravity.ts` 对称导出 `deleteJetboxTmpOrphan(sessionId, deps)`，`server/cleanup/runtime.ts` 的 jetbox 空壳分支改调该专门原语；五个适配器旧三态 `deleteNative`/`deleteNativeBatch`、`registry.deleteProviderSession`、`adapters/types.ts` 旧兼容面（旧 `ProviderLifecycleAdapter`、`NativeTarget`、`DirectoryIndex`、`DshSessionsIndex` 与旧注入）删净，`isMissingSessionError` 仅保留供新生命周期 OpenCode purge 的 CLI not-found 判定；`server/` 与 `index.server.ts` 全量（含测试/注释）grep 五个禁用符号零命中；旧三态测试废弃前迁移仍有价值的回归（Antigravity brain/jetbox 专门导出与 fail-closed、Claude 兄弟 rm 失败保留唯一锚点重试、DSH/OpenCode 扫描与 id/root、OpenCode --version 探测缓存、provider launch/cwd 安全、registry），未丢失有效断言。② 生产 `adapterDeps` 显式绑定 `runCommand/launchResolver/env/home`，不裸 PATH 回退。③ `server/rpc-sanitize.ts` 诊断字段新增 `reason`（顶层与 receipt/repair/残余行嵌套）并经共享母版脱敏，结构锁覆盖 8 个 RPC；`npm run build:check`、`tsc --noEmit`、`check-host-compile --managed-install`、`check-ui-contract`、`sync-gates --check`、定向测试与真实无头浏览器 `verify-ui` 全绿；`git status` 干净后正常提交并推送 `origin/dev`，`ls-remote` 回读一致。④ 同步 229-1 母版（见 REQ-14，含四条已知边界）；完整全量 `npm test` 推 dev 后分流远端主机/发版前必跑）；前次派单 232-B（229-5 服务端接线，仅改工作树，不提交/不推送/不发版/不改版本号/不重载插件）：新增 v2 三态残余账本（server/cleanup/ledger.ts + migration.ts，备份原始字节、逐条迁移、recordId+generation CAS、写失败不提交）；唯一 commitGate 接入真实适配器经 RecordEngine 驱动归档批量清理、一致性体检残留/空壳与只读重新检查；session-observer 入队/复活撤销改走账本命令并暴露同步 isStillAllowed；启动只读恢复 purging 记录绝不自动删除；service/reconciler 删除旧取消闸门、逐项回退、字段指纹与双轨；删除 pending-native-cleanup-store 与旧队列令牌；同步 REQUIREMENTS/OVERVIEW；此前同日记录：派单 228-B 阶段二（普通提交并推送 `origin dev`，版本保持 `0.7.12`、SDK `0.22.4`，不改 main/tag/不发版/不重载插件）：仅三仓 `sync-gates --apply` 同步 228-M 定稿母版 `shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`，PEM 私钥整块/未闭合 fail-closed）、`server/local-daemon-connection.ts`（SHA-256 `c779a7e2…`，ASC-2 SDK 诊断 logger 默认 `mode:"all"` 隐藏全部非主目录绝对路径，直接 `redactAndCapLog` 旧契约保留）与 487 条向量（SHA-256 `a494b1f3…`，475 保留 + 12 条 `d228m-*`）；新增 `server/fix228b-stage2-redaction.test.ts` 覆盖 display/display-error/log/直接 redactAndCapLog 的 PEM 整块单占位 `<REDACTED>`、截断 fail-closed 与 SDK logger 对 `/etc`、`/opt`、`C:\\ProgramData`、自定义盘符 `D:\\CorpSecrets`、UNC 共享路径的隐藏（家庭路径 `~`）及 SDK 内 PEM 整块遮蔽；`path-redaction-vectors.test.ts` 计数/标题更新 487、`NON_PATH_VECTOR` 增列 `d228m-`（PEM 为凭据非纯路径，仍由共享权威及显示/日志/RPC 全量覆盖）；本轮按派单只跑定向测试/类型与静态门禁，全量 `npm test` 留待 229 重写后发版前必跑）；前次 派单 228-B 阶段一（仅改工作树，不提交/不推送/不改版本号/main/tag/母版与向量夹具，版本保持 `0.7.12`、SDK `0.22.4`）：ASC-1 OpenCode CLI 重试报 `session not found` 不再早退 `missing` 跳过残留清理，改与 CLI 成功路径统一走只读 DB 行验证（仍存在/不可验证即抛错）→ 清理全部 session-keyed storage（part 目录先删、message 索引最后以支持失败重试续清）→ 全部清净才返回 `missing`/`deleted`；清理再失败继续抛错保留 Paseo 记录与残留队列可重试；同步加固 registry 与 DSH 不做自由文本错误到 missing 的二次改写；新增两轮重试真实回归，旧代码 5 红 → 修后 6 全绿）；前次 派单 224-B 阶段一+阶段二（阶段二仅推 `origin dev`，版本保持 `0.7.12`）：阶段二精准同步 224-M 定稿母版（SHA-256 `615c3d…`）与 475 条共享向量，`warning-throttle` 零窗口 `intervalMs:0` 边界微调并补断言，三仓完整门禁与全量测试通过；阶段一：ASC-01 取消闸门提成 `server/cancellation-gate.ts` 共用实现，reconciler 每处只读复核 await 后启动删除/归档均经闸门，取消后不启动新副作用、不写 repaired/deleted，已启动操作照常收尾审计；ASC-02 残留代际指纹 schema 兼容旧数据空 `provider`/`detectedAt`，补真实迁移条目经 RPC/快照合同解析与不误删回归；ASC-03 复活出队持久化失败按会话+代次节流，首条立即、每 60 秒最多一条带被抑制次数，成功/换代重置，LRU 键有界。前次 220-A 阶段二：同步 220-M 共享脱敏母版与 444 条向量及五出口回归；220-A 阶段一：ASC-Z2-02-R1 取消统一闸门与 ASC-Z2-05-R1 文档字节修复；218-A：217-M 同步与 ASC-Z2-01..05）
- 维护规范：遵循 `paseo-island/requirements-spec.md`；凡需求新增、修改、纠偏或退役，须在同一次改动提交中同步更新本文件及对应自动化测试绑定。

## 需求条目

### REQ-01：已归档会话安全永久清理（provider 先删、三层共享保护、删除前 fail-closed 实时复核）
- 状态：`active`
- 来源：历史提交与文档还原（OVERVIEW.md「Cleanup removes the provider's original session data first」、README.md 三层共享保护段，待用户核对）；删除前实时复核窗口根治为用户原始指令（派单 51-A G1-07，artifacts/goal-zero/r1-audit-G1.md）。
- 原始需求：用户选中已归档会话后应永久删除其底层 provider 原生数据与 Paseo 记录，但绝不能误删仍被其他活跃会话共享的原生会话；删除前必须实时复核目标仍已归档且无活共享者，复核失败一律拒绝删除并保留数据；provider 删除失败时保留 Paseo 记录以便重试。
- 验收场景与真实宿主契约：
  1. 先删 provider 原生数据再删 Paseo 记录（daemon `agent_deleted` ack 后才 resolve）；provider/native id 删除前预提取供审计。
  2. 三层共享保护：layer-1 observer 拒绝 enqueue 共享原生会话；layer-2 审计排除仍共享的残留；layer-3 每次不可逆删除前实时全量复核（family-scoped canonical id 比较）。
  3. refresh 失败/全量列表失败 → fail-closed 拒绝删除（provider_failed）；目标复活（取消归档）→ not_archived 拒绝。
  4. 真实浏览器设置页内勾选→批量删除确认框「取消」保留数据→「确认」删除并写审计、列表刷新；重进页面接管的运行中清理任务被取消后，剩余未处理项保持选中并给出「继续清理剩余 N 项」横幅，继续仅重提剩余项（R26 82-B1 根治：OperationSnapshot.agentIds 采纳）。
  5. （历史派单 100-A G1-01 的批量分片窗口已由 229-5 逐目标模型退役；243-R86 按现状改写）Antigravity zero-step 空壳的共享保护：体检扫描只把 step_count=0 且未被 Paseo 拥有的会话列为 zero_step_conversation；确认后 engine.cleanupEphemeral 先只读生命周期 inspect + 实时守卫，再在 commitGate 内由 runtime 再次核对 zero-step 签名后调用官方 `agy conversations clean --yes <uuid>`；任何新共享者（实时 guard 或预写 await 后 observer 内存复查）→ provider_shared/not_allowed 拒绝，零 CLI、零删除、原生数据保留；fresh inspect clean 才结算。brain/jetbox 各自经专门 guarded 原语且同样拒绝活跃共享者；正常多步会话不出现在审计候选且不可被清理。
  6. （历史派单 102-A F1-01 的“批量 CLI 失败逐项回退”路径已随旧三态接口删除；243-R86 修订）Antigravity 常规/zero-step 目标不再有批级回退旁路：每个目标独立 inspect → 实时 guard → commitGate → 生命周期 purge（仅官方 CLI）→ fresh inspect；guard 读取失败 fail-closed，目标已解归档 not_archived，出现新共享者 provider_shared，均保留原生数据与 Paseo 记录；不存在“批量失败但无共享者时回退删除”的旧路径。
  7. （历史 G1-ASC-01 的 deleteNativeBatch 结算语义随旧接口退役；243-R86 按现状改写）引擎 commitGate 对已提交的执行体只继续其真实结算；取消只阻止启动下一目标（清理的同步墙钟预算已随旧接口在 240-J 删除，见 REQ-16），不把未开始目标伪装为已删除。Antigravity 每个目标独立 attempt（PURGE/DELETE_PASEO）；归档批次入口 cleanupArchivedBatch 只是逐目标循环，不存在把已结算批量结果重新记 Paseo 删除的旧逻辑。
  8. 并发 `inflight` 守卫（`G1-ASC-02`）：`createLiveListReader` 仅在观测健康且 `inflight.seq === guard.getMutationSeq()` 时合并复用在途请求，并防止更旧 `seqBefore` 的晚归请求倒灌缓存。
  9. Windows 环境变量大小写统一（`G1-ASC-03`）：`server/env.ts` 在 `win32` 下按小写键合并 `overlay` 与剔除 `PARENT_SESSION_ENV_VARS`，并大小写不敏感读取 `PATH`/`APPDATA`/`XDG_DATA_HOME`/`OPENCODE_DB`/`CLAUDE_CONFIG_DIR`/`PASEO_HOME`/`COMSPEC`/`SystemRoot`。
  10. 卸载防错位 Toast（`G1-ASC-06`）：`cleanup-screen.tsx` 卸载时递增 `loadGeneration` 并于 `try`/`catch`/`finally` 检查 `alive.current`。
  11. （历史派单 137-A M2 旧批量回退约束由 229-5/243-R86 收口）旧 antigravityAdapter 批量删除/内部逐项回退已删净；zero-step 只走正式生命周期官方 CLI，且每次 purge 前由 runtime 只读复核 step_count=0，正常多步会话即使被伪造为 zero_step 目标也 needs_attention、零 CLI、零删除；brain_orphan 与 jetbox_tmp_orphan 只走各自专门 guarded 导出（UUID/签名/根包含/陈旧校验）并受 engine.commitGate + fresh inspect 约束；不再存在批量失败后的自动回退。
  12. 派单 137-A S1/O7（verify:ui 门禁稳健与移动覆盖）：verify:ui 收尾移植 SW-01 有界模式（每步 5s 超时帽 + SIGKILL 兜底 + `server.closeAllConnections()` + try/catch 故障隔离，不吞主失败、不翻退出码），顶层 setup 抛错同样清理 server/浏览器句柄不泄漏；新增 `390×844` 手机视口真实浏览器用例（真实宿主窄屏 `layout.compact:true` 契约）：document/宿主滚动壳体零横向溢出、内容/行/内联确认框无裁切、真实勾选→内联确认→取消点击流保数据。
  13. **ASC-01 原生残留复活竞态（派单 207-D，先红后绿）**：已归档会话外部删除进入真实 `pendingStore` 队列后，同 `agentId` 经 snapshot/update/open 复活为活跃记录。层 2 审计与干跑预览必须隐藏该残留，不展示为可清理/planned 目标（真正无主的其他残留仍正常显示）；层 3 在紧邻 `deleteNative` 前最后一次 live-list 读取中若 owner `agentId` 重新存在（即使同 id 复活发生在条目快照之后）必须硬拒绝：结果 `skipped` + 明确复活拒绝文案、审计 `skipped`、`deleteNative` 0 次、真实 Claude 转录与附属目录完好、复活 Paseo 记录仍在；以可等待的 `pendingStore.remove` 撤销队列条目（内存与磁盘均移除）。最坏时序均须成立：撤销出队仍排在慢串行队列前序延迟落盘之后（内存条目尚未删除）；写盘失败时 observer 告警已脱敏且内存回滚保持可重试；重启新 store 重新载入旧磁盘条目、或不可读队列恢复合并把旧磁盘条目合并回内存后，层 2 仍隐藏、层 3 仍拒绝并在持久化恢复后撤销旧条目。合法已归档目标（历史记录不在 live list 且无共享者）仍可正常清理；共享判定 `isNativeSessionSharedWithLiveAgents` 不再跳过同 `agentId` 活跃记录。**Z2-211-03（派单 215-A）**：`pendingStore.get()` 返回的条目副本携带不可序列化的代次令牌，`pendingStore.remove(agentId, expected)` 在 store 串行队列内原子核对期望代次——仅当现存条目仍是 `expected` 捕获的那一代（`setError` 保持同代）才删除；observer 的复活出队、失败重试集合与 reconciler 的撤销/成功出队全部携带捕获代次，迟到任务遇到同 id 的新代次残留只静默 no-op 返回 false，内存与磁盘都不触碰新条目。**Z2-211-04（派单 215-A）**：`remove` 失败回滚不再整表恢复合并前内存，只恢复被移除条目并保留 `attemptRecoveryLocked()` 刚从磁盘恢复合并进来的其他独有条目及其代次令牌，下一次写盘不会静默抹掉它们。
- 派单 232-B 更新（229-5，见 REQ-13）：入队/复活改走 v2 账本 CAS 命令；删除唯一出口是 RecordEngine 的 commitGate（先落盘 purging 意图，再同步复核取消/代次/状态/observer 内存 isStillAllowed）；归档清理由 service 把每个目标交引擎，原生清净后仍需第二次实时守卫与 DELETE_PASEO 闸门；旧逐项回退、Antigravity 批量候选回退簿记、cleanupArchivedAgent 与 pendingStore 队列全部移除。 243-R86 更新：commitGate 预写 await 后的同步复查除 owner 复活/归档态外同时复查同原生会话新共享者（residual 与 archived，ephemeral 原有复查保留）；zero_step_conversation 重新接入正式 Antigravity 生命周期官方 CLI 并加只读零步签名闸门；层 2 执行期受保护 ref 产出 audited skipped 行并推进 processed/skipped 进度；运行期账本脱敏与真实 runtime 守卫负向分支补回归。
- 验证级别：`auto`
- 自动化验证：
  - `server/cleanup.test.ts` :: `refresh failure → provider_failed fail-closed`
  - `server/state/session-observer.test.ts` :: `LAYER 1: a native session shared with another live session never enqueues`
  - `tests/ui-browser/verify-ui.mjs` :: `archived selection batch delete: cancel keeps data, confirm deletes with audit and refresh`
  - `tests/ui-browser/verify-ui.mjs` :: `running cleanup task: remount adoption, progress, cooperative cancel and continue`
  - `client/cleanup-screen.test.tsx` :: `adopted running cleanup cancel keeps the remainder continuable`
  - `server/live-list.test.ts` :: `G1-ASC-02: mid-flight mutationSeq bump prevents concurrent read() from reusing stale inflight`
  - `server/live-list.test.ts` :: `G1-ASC-02: late-resolving older fetch (smaller seqBefore) cannot overwrite newer cache`
  - `server/live-list.test.ts` :: `G1-ASC-02: mid-flight unhealthy observation prevents reusing stale inflight`
  - `server/env-windows.test.ts` :: `resolveCommand finds executables using Windows mixed-case Path`
  - `server/env-windows.test.ts` :: `createProviderLaunchResolver merges overlay PATH case-insensitively and strips mixed-case parent session vars on win32`
  - `server/env-windows.test.ts` :: `opencode version probe differentiates Windows mixed-case Path values`
  - `client/cleanup-screen.test.tsx` :: `G1-ASC-06: unmount while list() is in flight suppresses late error toast`
  - `server/adapters/antigravity.test.ts` :: `brain repair refuses when a summary row reappeared (fail-closed)`
  - `server/adapters/antigravity.test.ts` :: `jetbox repair refuses a fresh file and reports missing when gone`
  - `tests/teardown-bounded.test.ts` :: `S1-U1: a never-settling close is rejected by the timeout cap`
  - `tests/teardown-bounded.test.ts` :: `S1-U1b: the default timeout cap is 5s`
  - `tests/teardown-bounded.test.ts` :: `S1-U2: a rejecting close is isolated`
  - `tests/teardown-bounded.test.ts` :: `S1-U4: teardown diagnostics are home-redacted and capped`
  - `tests/teardown-bounded.test.ts` :: `S1-W1 wiring: verify-ui.mjs uses the bounded SW-01 teardown`
  - `tests/ui-browser/verify-ui.mjs` :: `390×844 移动窄屏`
  - `server/cleanup/service-reconciler-232.test.ts` :: `normal loop: inspect → gate → purge → fresh inspect → Paseo delete; receipt carries ancillary notice`
  - `server/cleanup/service-reconciler-232.test.ts` :: `guard refusals (shared / unarchived / vanished) never purge and never delete Paseo`
  - `server/cleanup/service-reconciler-232.test.ts` :: `restored/unarchived while the Paseo delete is about to commit → receipt cancelled, Paseo record kept`
  - `server/cleanup/service-reconciler-232.test.ts` :: `layer 2 also withholds execution: confirming a ref whose native session is now shared never reaches the engine`
  - `server/cleanup/service-reconciler-232.test.ts` :: `ephemeral purge goes through commitGate + fresh inspect; guard refusal and leftover residue are never 'deleted'`
  - `server/state/session-observer.test.ts` :: `LAYER 1: a native session shared with another live session never enqueues (aliases share a namespace, other families do not)`
  - `server/cleanup/runtime-real-232.test.ts` :: `archived cleanup: real DSH adapter bound to temp home purges the synthetic session, fresh inspect completes, then Paseo delete`
  - `server/cleanup/runtime-real-232.test.ts` :: `derived ephemeral DSH shell + Antigravity brain/jetbox orphans: real executor purges only through engine gate and fresh inspect`
  - `server/paseo/gateway-projectless.test.ts` :: `cleanup refuses an archived target shared by a PROJECTLESS active session (provider_shared)`
  - `server/paseo/gateway-projectless.test.ts` :: `repair refuses an ephemeral hard delete shared by a PROJECTLESS active agent (layer 3)`
  - `tests/operation-manager.test.ts` :: `runs a cleanup background task, exposes receipt-bearing results, and enforces single-flight`

### REQ-02：深层孙代保护与并发/批量删除前复核（批中状态切换不漏判）
- 状态：`active`
- 来源：用户原始指令（派单 51-A G1-07/G1-13，artifacts/goal-zero/r1-audit-G1.md、report-51a.md）；归档守卫深层保护另见历史提交与文档还原（archive-guard.ts CL-F11，待用户核对）。
- 原始需求：归档修复与清理批量执行期间，深层后代（含 archived 子代下的活跃孙代）若转为运行中必须阻断祖先归档；并发与批量删除路径在真正删除前（而非分派时）复核目标仍已归档且无活共享者，批中复活或被共享的目标拒绝删除并保留原生数据。
- 验收场景与真实宿主契约：
  1. 归档守卫对共享副本中全部后代（BFS，含孙代与已归档后代）增量 refresh；快照 idle 但 live running 的孙代阻断父归档；批中被复活（取消归档）且运行中的已归档后代同样重新核验并阻断祖先归档；refresh 失败 fail-closed。
  2. 并发 dsh/claude/无 persistence 任务与 Antigravity 批量 slice 在删除前经门控 reader.read()+refresh 复核；分派后复活/出现共享者 → 拒绝（not_archived/provider_shared），原生数据保留。
  3. 归档修复批进行中，目标某后代 D 新建运行中孙代 C 后 D 回到 idle：批首旧快照不含 C，但逐目标经序列门控 liveList.read() 在 mutation 后自动重拉全量列表，守卫发现 C 并阻断祖先 T 归档（静止时命中缓存零额外 RPC；列表读取失败仍 fail-closed 拒归档）。
  4. brain 批量 fail-closed 拒整批（存储锁定/不可读、summary 行复现）时，未 settle 的 brain 项逐项 failed（错误经共享脱敏漏斗）+ 审计，修复任务继续执行 CLI/perItem 类别（与 CLI 批量回退语义对称，派单 100-A G1-02）；fail-closed 判定不变，未通过校验的目录绝不删除。
- 派单 232-B 更新：批量/并发调度仍在 service，但每个目标经引擎自己的实时 guard 与 commitGate；取消只阻止启动下一目标（240-J：清理调度已无同步预算/截断，见 REQ-16），已提交执行体继续结算；Antigravity 经引擎 cleanupArchivedBatch 切片入口，空壳经 engine.cleanupEphemeral 同一闸门。
- 验证级别：`auto`
- 自动化验证：
  - `server/safety/archive-guard.test.ts` :: `G1-13: a grandchild idle in the snapshot but running live blocks the parent`
  - `server/safety/archive-guard.test.ts` :: `R2-G1-03: an archived descendant revived and running mid-batch blocks the ancestor`
  - `server/safety/archive-guard.test.ts` :: `blocks on a live grandchild under an ARCHIVED child`
  - `server/cleanup/service-reconciler-232.test.ts` :: `cancellation between serial items stops starting new ones; results keep input order`
  - `server/cleanup/service-reconciler-232.test.ts` :: `cancellation before any work starts nothing; committed purge still settles`
  - `server/cleanup/service-reconciler-232.test.ts` :: `restored/unarchived while the Paseo delete is about to commit → receipt cancelled, Paseo record kept`
  - `server/cleanup/service-reconciler-232.test.ts` :: `guard refusals (shared / unarchived / vanished) never purge and never delete Paseo`
  - `server/cleanup/runtime-real-232.test.ts` :: `derived ephemeral DSH shell + Antigravity brain/jetbox orphans: real executor purges only through engine gate and fresh inspect`

### REQ-03：启动连接无限退避重试、不重复注册监听、回调异常不断链
- 状态：`active`
- 来源：历史提交与文档还原（OVERVIEW.md v0.7.3「removes the 5-attempt permanent give-up cap」、gateway.ts R16 B1-1，待用户核对）；onError 边缘防御为用户原始指令（派单 51-A G1-12）。
- 原始需求：插件启动时若 daemon 尚未就绪，观察连接应无限退避重试直到成功（不放弃、不静默盲退），重试不重复注册监听；onError 回调抛错或同步停止观察不得中断重试链或产生 unhandledRejection。
- 验收场景与真实宿主契约：
  1. init 失败超过旧尝试预算仍持续重试并最终恢复，部分建立的观察在重试前释放，监听绝不重复；恢复打一条恢复日志。
  2. onError 抛错被包裹、重试链继续；onError 同步 stop 后不再排残留 retryTimer；停止/卸载取消 pending 重试。
  3. server_info resync 失败路径与重连快照恢复路径的 onError 抛错同样被包裹，不产生 unhandledRejection，观察链继续（派单 100-A G1-06，与 runAttempt 路径 G1-12 对齐）。
- 验证级别：`auto`
- 自动化验证：
  - `server/paseo/gateway.test.ts` :: `R16 B1-1: observation init keeps retrying beyond the former attempt budget and recovers without duplicate listeners`
  - `server/paseo/gateway.test.ts` :: `R16 B1-1: a partially-built observation is released before retry so listeners are never duplicated`
  - `server/paseo/gateway.test.ts` :: `G1-12: a throwing onError does not break the retry chain`
  - `server/paseo/gateway.test.ts` :: `G1-12: onError that synchronously stops observation leaves no stray retry timer`
  - `server/paseo/gateway.test.ts` :: `G1-06: a throwing onError on the server_info resync path does not escape as unhandledRejection`
  - `server/paseo/gateway.test.ts` :: `G1-06: a throwing onError on the reconnect snapshot path does not escape as unhandledRejection`

### REQ-04：残留清理队列与审计日志凭据脱敏
- 状态：`active`
- 来源：用户原始指令（派单 51-A G1-05/G1-16，artifacts/goal-zero/r1-audit-G1.md）；审计脱敏基线另见历史提交与文档还原（audit-log.ts P2-A，待用户核对）。
- 原始需求：所有持久化错误文本（残留清理队列 lastError、删除审计日志 error）在落盘前脱敏 Bearer、URL 内嵌凭据、key=value 凭据与长秘密串并限长，原始 CLI stderr 绝不原样进入持久轨迹。
- 验收场景与真实宿主契约：
  1. 残留队列 setError 写入前经 sanitizeAuditError 脱敏；审计日志 error 脱敏 email/Bearer/key=value/长串并限长 500。
  2. URL 内嵌凭据 `scheme://user:pass@host` 脱敏 userinfo 但保留 host；结构化 id 字段不受影响。
  3. 所有 server/client 错误日志出口经仓库脱敏限长门面 `shared/sanitize.ts`（自 144-M 起委托舰队唯一共享模块 `shared/private-text-redaction.ts`，不再自带路径/凭据正则）；原始 Error 对象/未脱敏消息不得进入任何 console/log 调用（审计轨迹契约不变）。
  4. 所有用户可见的错误文本出口（清理/修复结果行错误、操作快照错误、提示条、体检/网关警告）经同一共享脱敏限长核心（sanitizeDisplayError/sanitizeDisplayText → redactPrivateText）；含邮箱/Bearer/api_key/URL 内嵌凭据的 provider CLI stderr 绝不原样呈现给用户，保留可读诊断摘要（与 residuals 结果行 G1-05 口径一致；错误文本的实际渲染由 REQ-01/REQ-06 的真实浏览器用例覆盖）。
  5. 出口边界结构守卫（派单 93 / R4-A-01）：任何离开 `server/service.ts` `settle()` 或 `server/cleanup.ts` `result()` 的 `CleanupResult.error` 非空即经 `sanitizeDisplayText` 脱敏且**严格 ≤500 字（截断标记计入上限）**，与构造点无关（覆盖 Antigravity 批量 `paseo_failed`、前缀拼接拒绝路径与未来新增构造点）；静态拒绝文案不被误伤；漏斗双重应用幂等。
  6. **主目录/全部绝对路径脱敏边界收口（ASC-A2，派单 140-B；144-M 统一到共享模块）**：诊断文本绝不暴露私有主目录路径（OS 用户名）或任何其它绝对路径。① 适配器扫描警告与 dsh SQLite 后端拒绝错误/拒绝删除错误在构造点经 `redactAbsolutePaths`（`shared/sanitize.ts` 门面 → 共享 `redactPaths` mode `all`，遮罩全部绝对路径，占位符 `〔路径已脱敏〕`；`redactHomePath` 仅保留为 mode `home` 的兼容辅助，生产出口不再使用）脱敏后再呈现给用户（实际渲染由 REQ-01/REQ-06 的真实浏览器用例与 144-M 真实出口回归覆盖）；② `pending-native-cleanup-store` 日志嵌入的队列/备份/legacy 路径经共享 `redactAbsolutePaths`（原始 filePath 仍用于全部 fs 操作与路径比较，Windows 临时目录位于主目录下不破坏依赖路径文本的逻辑）；③ 全部 7 个 RPC 经 `server/rpc-sanitize.ts` `handleSanitized` 注册边界统一包装：抛错脱敏 message 但保留 Error 实例/name/code 与固定中文文案（取消类不降级），成功返回仅脱敏诊断字段（error/detail/lastError/message/warnings），功能字段（agentId/cwd/title/nativeSessionId/targetId 等用于操作或回传的路径与 id）原样保留；先脱敏后限长 500。契约级泄漏测试对每个 RPC 抛错/返回注入私有路径标记，功能字段外出现标记即失败；结构锁断言 index.server.ts 无裸 `server.handle(`、7 个 RPC 全经 `handleSanitized`，未来新增未包装 RPC 自动变红。
  7. **全部绝对路径脱敏 + 统一样例验收（ASC-A2 补充，派单 140-B / 139 §5；144-M 升级为共享向量（218-A 起同步 217-M 母版，220-A 阶段二同步 220-M 母版 444 条））**：诊断文本不仅主目录，**任何绝对路径**（含非主目录如 `E:\私有目录\文件`）都不得出现在错误/告警文本。`shared/sanitize.ts` 的 `redactAbsolutePaths`（客户端安全、零 node 导入）委托共享 `redactPaths` mode `all` 并接入 `sanitizeDisplayText`/`sanitizeDisplayError`/`sanitizeErrorForLog`/`sanitizeAuditError` 与 RPC 诊断边界（`redactPrivateText` 依次绝对路径 → 凭据 → 邮箱 → 限长）：引号/无引号撇号路径整段遮（`O'Brien` 不截断）、冒号紧邻 POSIX 路径与 `file:/` 单斜杠、词后盘符路径均遮；Windows 盘符正反斜杠、UNC `\\srv\share`、扩展 `\\?\C:\`、POSIX `/home//Users//opt//srv/`；无引号含空格路径在 `: `/`; ` 等句子边界或全角标点/引号/控制符停止，真实告警保留 `EACCES: permission denied`/`scandir`/SQLite 拒绝删除说明；正常 URL（含带引号 `https://`）、MIME（`audio/mpeg`）、含 `/` 普通词（`and/or`、`n/a`）与命令保持原样；占位符 `〔路径已脱敏〕` 使处理后的英文告警保留可读细节并附中文说明。构造点（antigravity/dsh 扫描警告与拒绝错误、pending-store 日志）经 `redactAbsolutePaths`。用户可见错误/告警出口（reconciler.ts:331 审计告警经 audit-section.tsx:389 / archived-list.tsx:171 渲染，cleanup-screen.tsx:533/547/552/595/597 的 snapshot.error 与 failures[0].error）均渲染服务端漏斗产出字符串，故服务端收口即覆盖（实际渲染由 REQ-01/REQ-06 真实浏览器用例覆盖）；archived-list 会话 hint 的 `cwd` 为功能字段（用于识别/操作）原样保留。夹具 `path-redaction-vectors.json` 已同步为共享母版 353 条合成样例（入仓 `server/__fixtures__/`，运行时不引用仓外文件）：逐条验证共享权威 `redactPrivateText(input, options)` 契约，并在本仓展示/日志/RPC 三漏斗按本仓占位符映射（凭据 `<REDACTED>`、邮箱 `<EMAIL>`、路径 `〔路径已脱敏〕`；本仓始终遮罩邮箱，故 `email-default-kept` 期望为 `<EMAIL>`）断言 mustNotContain/mustContain/幂等，且加长前缀使路径跨越本仓 500 截断边界仍无残留（先脱敏后限长）。日志漏斗同样启用全部绝对路径遮罩（选择更严口径，主目录类样例在日志中亦达标）。
  9. **生产漏斗普通邮箱脱敏回归（派单 207-D）**：`shared/sanitize.ts` 的生产配置已启用 `redactEmails:true` 与 `emailPlaceholder:"<EMAIL>"`；新增普通地址 `alice@example.com` 回归（不依赖凭据/URL 上下文）：展示错误/文本、日志、持久审计日志、残留队列 `setError` 落盘与 RPC 注册边界（抛错 + 返回诊断字段）全部遮蔽该地址为 `<EMAIL>`，保留原因可读、占位符幂等、严格 ≤500，功能字段（agentId/nativeSessionId 等）原样保留；不削弱既有凭据/路径断言。**EMAIL-01（派单 215-A，同步 213-M 母版）**：`redactEmailsLinear` 先裁出尾部 `.`/`-` 再校验 TLD，`alice@example.com.`/`...`/`-`、Markdown/反引号/中文紧邻、长本地部或长域名标签在 `sanitizeDisplayText`/`sanitizeErrorForLog`/`sanitizeDisplayError`/`sanitizeAuditError` 均整封遮为 `<EMAIL>` 并保留句末标点；先遮后 500 截断，任意边界无 local/domain 残片；`icon@2x.webp`、`assets/icon@2x.png`、`left-pad@1.3.0-rc`、`mypkg@1.2.3-rc.1` 保持可读；同步 444 条共享向量（`EXPECTED_VECTORS=444`；217-M 新增的 61 条 `d217-*` 与 220-M 新增的 91 条 `d220m-*` 专属邮箱/资源向量由共享权威/显示/日志/RPC 漏斗全量验收，path-only `redactAbsolutePaths` 按其非路径清单排除）。
  10. **Z2-211-05 跨主机回收主机级结果不静默（派单 215-A）**：`createCrossHostReclaimer` 在每批回收结束时把主机/目录级 `warnings`（本地 API/hosts.list 失败、远端主机 `hosts.client` 不可达、远端全量扫描失败、批次兜底失败/中途 dispose）与 `hostsSkipped`（停用/非 online/不可达）经共享 `sanitizeErrorForLog` 脱敏限长后写结构化日志（`[cross-host-reclaim] reclaim warning` / `host skipped`），并按主机级类别 `crossHostReclaimHost` 追加 `source:"cross_host_reclaim"` 的审计记录（warning 为 `failed`，跳过为 `skipped`，`provider`/`nativeSessionId` 为 null）；同一合批多父会话只记录一次共享主机事件，逐子项守卫失败仍只走子级审计不重复。路径/邮箱/凭据哨兵不出现在日志或审计（`<EMAIL>`/`〔路径已脱敏〕`/`<REDACTED>` 占位），审计写入失败仍只记录既有脱敏告警不阻断回收。
- 派单 232-B 更新：v1 队列迁移逐条转换为 v2（完整→pending、缺字段/空 provider/损坏→needs_attention，不再静默跳过）；损坏 v2 先按原始字节隔离备份再持久化空账本；lastError/U reason/residue 标签落盘前经共享脱敏，旧队列原始内容不回显到告警。 跨路同步补漏：`server/rpc-sanitize.ts` 的 DIAGNOSTIC_STRING_KEYS 新增 `reason`，对顶层以及嵌套在 RecordReceipt / RepairResult / 残余审计行（uncleanedNativeResiduals[].reason）内的拒绝/未知 schema 文本统一走共享脱敏+限长；机器令牌与普通固定文案原样保留；handleSanitized 结构锁同步覆盖新增的 recheckResidualRpc（8 个 RPC）。
- 验证级别：`auto`
- 自动化验证：
  - `server/audit/audit-log.test.ts` :: `G1-16: sanitizeAuditError redacts URL-embedded credentials but keeps the host`
  - `server/audit/audit-log.test.ts` :: `redacts emails, credentials and secret-like text before persisting`
  - `server/error-log-sanitization.test.ts` :: `archive-guard refresh failure logs a sanitized string`
  - `server/error-log-sanitization.test.ts` :: `cleanup provider_failed result.error is redacted, never the raw CLI stderr`
  - `server/error-log-sanitization.test.ts` :: `operation-manager failed snapshot.error is redacted, never the raw engine error`
  - `server/error-log-sanitization.test.ts` :: `audit report.warnings embed a redacted agent-list failure, never the raw error`
  - `server/error-log-sanitization.test.ts` :: `batch paseo_failed after confirmed native delete is redacted and strictly capped at the settle exit`
  - `server/error-log-sanitization.test.ts` :: `pre-delete refresh refusal prefix path is redacted and strictly capped at the result exit`
  - `server/error-log-sanitization.test.ts` :: `static refusal strings pass the exit guards unchanged`
  - `server/error-log-sanitization.test.ts` :: `display funnel is idempotent and capText counts the marker within the cap`
  - `server/asc-a2-leak.test.ts` :: `a corrupt queue isolation log never carries the home username`
  - `server/asc-a2-leak.test.ts` :: `an unreadable queue log never carries the home username`
  - `server/asc-a2-leak.test.ts` :: `the SQLite-backend scan warning never carries the home username`
  - `server/rpc-sanitize.test.ts` :: `a thrown marker error is sanitized and keeps its code; the handler is marked`
  - `server/rpc-sanitize.test.ts` :: `a returned marker in diagnostic fields is redacted; functional fields survive`
  - `server/rpc-sanitize.test.ts` :: `229-5 redacts reason at the top level and nested in receipts, repair rows and residual audit rows; machine tokens stay intact`
  - `server/rpc-sanitize.test.ts` :: `229-5 handler boundary: reason inside recheck receipt / cleanup result / repair row is redacted before leaving the RPC`
  - `server/rpc-sanitize.test.ts` :: `index.server.ts has no bare server.handle and wraps all seven RPCs (240-J removed the legacy synchronous cleanup RPC)`
  - `server/path-redaction-vectors.test.ts` :: `the copied fixture carries all 560 shared vectors`
  - `server/path-redaction-vectors.test.ts` :: `win-unquoted-space: an unquoted space path is fully redacted in the display funnel`
  - `server/path-redaction-vectors.test.ts` :: `unc-quoted-space: a quoted UNC segment with spaces is fully redacted`
  - `server/path-redaction-vectors.test.ts` :: `win-home-quoted-cjk: a long prefix across the 500 cap leaves no path fragment`
  - `server/path-redaction-vectors.test.ts` :: `keep-url: a remote https URL is preserved verbatim`
  - `server/path-redaction-vectors.test.ts` :: `a redacted English warning keeps readable detail plus a Chinese note`
  - `server/private-redaction-adoption.test.ts` :: `ASC01: apostrophe paths with spaces and unquoted apostrophe paths are fully redacted`
  - `server/private-redaction-adoption.test.ts` :: `ASC02: colon-adjacent POSIX paths, file:/ and drive paths after a word are redacted while URLs survive`
  - `server/private-redaction-adoption.test.ts` :: `ASC03: real adapter diagnostics keep EACCES/scandir/SQLite reasons and quoted normal URLs stay intact`
  - `server/private-redaction-adoption.test.ts` :: `ASC03 construction point: the real dsh SQLite-backend warning keeps its refusal guidance`
  - `server/private-redaction-adoption.test.ts` :: `144-M: the durable audit trail redacts apostrophe/spaced paths and prefixed-env credentials while keeping the reason`
  - `server/private-redaction-adoption.test.ts` :: `E2E log exit: archive-guard refresh failure log drops spaced/apostrophe paths and PGPASSWORD while keeping the refusal reason`
  - `server/private-redaction-adoption.test.ts` :: `E2E UI/result exit: a real cleanup provider failure keeps its reason while dropping spaced/apostrophe paths and PGPASSWORD`
  - `server/private-redaction-adoption.test.ts` :: `E2E RPC exit: a thrown real RPC failure is redacted at the registration boundary while keeping its code and reason`
  - `server/email-redaction-regression.test.ts` :: `display error/text and log funnels replace alice@example.com with <EMAIL> and stay idempotent`
  - `server/email-redaction-regression.test.ts` :: `the sanitized RPC registration boundary masks alice@example.com on thrown errors and returned diagnostic fields`
  - `server/email-redaction-regression.test.ts` :: `EMAIL-01 (215-A): sentence-final/dash/ellipsis/Markdown/CJK-adjacent and long-label addresses are fully masked by every shared funnel`
  - `server/email-redaction-regression.test.ts` :: `EMAIL-01 (215-A): redaction precedes the strict 500-char cap for display/log/audit exits at every straddling boundary`
  - `server/email-redaction-regression.test.ts` :: `229-1 U2/P2: asset multipliers and clip@2x.mov mask whole by default; package coordinates with numeric final labels stay readable`
  - `server/state/cross-host-reclaim.test.ts` :: `Z2-211-05: offline/disabled host skips are no longer silent — each lands in a sanitized cross_host_reclaim audit record and a structured log line`
  - `server/state/cross-host-reclaim.test.ts` :: `Z2-211-05: unreachable host, directory failure and child-scan failure warnings are persisted and logged through the redaction funnel`
  - `server/state/cross-host-reclaim.test.ts` :: `Z2-211-05: merged multi-parent pass reports a shared host-level failure once, not once per parent`
  - `server/state/residual-ledger.test.ts` :: `migrates the v1 queue entry-by-entry behind a byte-exact backup; complete→pending, invalid→needs_attention`
  - `server/state/residual-ledger.test.ts` :: `corrupt v2 is isolated byte-exact once, an empty v2 is persisted immediately and later restarts do not re-backup`
  - `server/private-redaction-adoption.test.ts` :: `ASC04: a parsed-but-invalid legacy item is preserved as needs_attention; warning and persisted diagnostics never leak its cwd, credentials or e-mail`
  - `server/email-redaction-regression.test.ts` :: `a durable audit entry and persisted residual lastError redact alice@example.com before persisting`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `persistent ledger write failure warns immediately, then at most once per 60s with the suppressed count`

### REQ-05：卸载/停止彻底清理（订阅、定时器、在途任务、连接）
- 状态：`active`
- 来源：历史提交与文档还原（OVERVIEW.md「dispose() aborts any running task and AWAITS settlement」、gateway.ts P2-D，待用户核对）。
- 原始需求：插件卸载或停止观察时彻底释放订阅、定时器与连接，中止并等待在途后台任务 settles，绝不把执行器留在已死客户端上继续删除，也不留 dangling promise 或 unhandledRejection。
- 验收场景与真实宿主契约：
  1. stop 释放订阅；dispose 停观察并关闭连接，关闭一次后再调 fail-closed；in-flight connect 期间 dispose 关闭实例并使 pending 调用 fail-closed。
  2. operationManager.dispose 中止在途任务并 AWAITS settlement；无任务时立即 resolve；取消保留已产生的部分结果。
  3. **ASC-02 观察停止期 SDK 生命周期（派单 207-D，先红后绿）**：真实 `@getpaseo/client` 0.22.4 `createPaseoApi` 的 agents/events 观察句柄 `release()` 延迟或拒绝时，`stop()` 返回可等待的 settlement promise，`dispose()` 等待全部 release 结算（有界超时，默认 5s）后才 `close()` 连接；插件不再把可中止 `AbortSignal` 交给 SDK 并 `abort()`，零裸 `console.error`、零 `AggregateError` 栈；拒绝/超时被吞并为最多一条经共享脱敏限长的单行告警（节流）；`index.server.ts` 卸载 await 观察停止后再关闭 gateway。托管 lean client 注入共享 `createSanitizedSdkLogger`（SDK 诊断自身脱敏/限长/节流，健康连接后 `reset()`）。既有释放/重试/分页停止行为保持。
- 派单 232-B 更新：operationManager.dispose 取消未提交工作，对已提交执行体最多等待 5 秒；超时只告警并保留落盘 purging 意图，不杀子进程、不写伪终态，重启只读核实。
- 验证级别：`auto`
- 自动化验证：
  - `server/paseo/gateway.test.ts` :: `stop releases subscriptions; dispose also stops observation and closes`
  - `server/paseo/gateway.test.ts` :: `dispose closes once and later calls fail closed`
  - `server/paseo/gateway-lifecycle.test.ts` :: `stop() and dispose() are awaitable and wait for delayed handle.release settlement before closing`
  - `server/paseo/gateway-lifecycle.test.ts` :: `a rejecting handle.release is swallowed as one sanitized warning: no bare console.error/AggregateError, close still after settlement`
  - `server/paseo/gateway-lifecycle.test.ts` :: `the managed connection injects the shared sanitized SDK logger and resets it when a healthy connect is established`
  - `server/paseo/gateway-lifecycle.test.ts` :: `a directly rejecting API dispose is reduced to one redacted warning before close (secrets never logged)`
  - `server/paseo/gateway-lifecycle.test.ts` :: `a wedged observation dispose is bounded by the shutdown timeout, then close proceeds`
  - `tests/operation-manager.test.ts` :: `dispose aborts and awaits cooperative settlement of in-flight work`
  - `tests/operation-manager.test.ts` :: `dispose waits at most OPERATION_DISPOSE_WAIT_MS for committed work; timeout leaves the task truthful, never faked`
  - `server/cleanup/observer-ledger-232.test.ts` :: `cancellation during the prewrite await never calls purge and leaves the record pending`

### REQ-06：四类一致性体检与预览确认硬删除（dry-run 不改数据）
- 状态：`active`
- 来源：历史提交与文档还原（OVERVIEW.md「consistency audit across four classes」、README.md 预览确认段，待用户核对）。
- 原始需求：用户可只读体检四类一致性问题（孤儿工作区会话、跨主机孤儿子会话、临时空壳孤儿、未清理原生残留），干跑预览不改任何数据；不可逆硬删除必须先预览并显式确认目标，每次删除写入脱敏审计；列表不可用时 fail-closed 拒绝硬删除。
- 验收场景与真实宿主契约：
  1. 无 confirmTargetIds 的不可逆修复即使队列为空也拒绝；dry-run 仅报告 planned 不改数据。
  2. 实时列表不可用 → 硬删除 fail-closed 拒绝；残留删除 deleted/missing 出队并写审计，失败保留队列带 lastError。
  3. 真实浏览器忠实 PageLayout 壳体内：体检→干跑预览断言数据零变更→硬删除确认框真实点击「取消」保留目标→「确认删除」执行并写审计、自动复检计数归零；205 条长列表在宿主滚动容器内可滚动触底、确认按钮像素可见（getBoundingClientRect）；设置屏内部 0 嵌套 ScrollView（宿主负责滚动）。
  4. ANTIGRAVITY_HOME 覆盖根 parity（派单 100-A G1-03；243-R86 按现状更新）：注入 env 权威 → 注入 home 沙箱不逃逸真实 env → 真实 process.env → homedir 默认；ephemeral 扫描、zero-step 官方生命周期 inspect/purge 解析、brain/jetbox 专门 guarded 导出与归档生命周期均跟随覆盖根，默认根 fixture 行为不变（与 dsh/claude/opencode 的 *_HOME 镜像同构）；旧批量预探针路径已退役。
  5. projectless 一致性（派单 100-A G1-05，宿主 0.22.0 COMPAT 门控）：托管 lean 连接 opt-in projectless_workspaces；完整性关键的全量活跃列表与工作区状态读取统一路由同一 opted-in 连接（createPaseoApi(leanClient)），context.paseo 保留给 hooks/config/hosts/单目标 refresh；未 opt-in 客户端收 remove 降级/过滤、opt-in 收完整 upsert（替身忠实宿主 compat 源码）；projectless 活跃会话进入共享保护（layer-2 残留排除、layer-3 硬删拒绝、清理 provider_shared），归档 projectless 会话可观察并可清理；跨主机 hosts.client 远端读取为宿主控制的上游边界（如实注明，不自建绕行）。
  6. 宿主底线 >=0.22.4（派单 207-D ASC-04/X-01 抬升，原 137-A C1 >=0.22.2 / 100-A >=0.22.0）：0.22.4/0.23.0/1.0.0 可用，0.22.3 及以下拒绝（`paseo-plugin.json requirements.paseo`、compatibility 测试与 OVERVIEW 现时态同步；SDK 三包及传递 relay 精确锁定 0.22.4）。
  7. 首个硬删目标不饿死（G1-ASC-04；243-R86 按逐目标现状更新）：reconciler 将 hardDeletesStarted 递增放在实际调用 engine.cleanupEphemeral/cleanupResidual 前，预算/批量只挡后续新目标，首个 brain/jetbox/zero-step 目标必被尝试；每目标独立 guard + commitGate + fresh inspect，已无批量 CLI 分片或共享一次 SQLite 的生产加速。
  8. 派单 137-A S8（brain 根符号链接/junction 防逃逸，audit-136-z1）：scan/delete 前 `lstat(<root>/brain)` 拒绝任何符号链接/junction，且 `realBrainDir` 必须严格包含于 `realpath(baseDir)` 内；指向数据根外部的链接根 → 扫描拒报 brain_orphan 并带 escape guard 警告、确认式手动修复 fail-closed 拒绝且外部用户数据完好；指向数据根内部的链接亦一律拒绝（fail-closed）；正常真实 brain 根扫描/删除行为不变。
- 派单 232-B 更新：残留确认以 confirmResidualRefs（recordId+generation）为唯一权威集合，旧 confirmTargetIds/字段指纹不再用于挑选记录；干跑仅 pending 行可确认，purging/needs_attention 为跳过并带原因/位置；执行回执与审计携带引用/attemptId/verdict；审计列表含全部未被共享/复活排除的账本记录；新增只读重新检查 RPC，启动恢复只读 inspect。
- 验证级别：`auto`
- 自动化验证：
  - `tests/ui-browser/verify-ui.mjs` :: `hard delete: dry-run preview changes nothing, cancel keeps targets, confirm deletes with audit`
  - `tests/ui-browser/verify-ui.mjs` :: `205-item long list scrolls in the host container and confirm buttons stay pixel-visible`
  - `tests/ui-browser/verify-ui.mjs` :: `settings screen renders in the host PageLayout with zero nested ScrollView`
  - `server/adapters/antigravity-root.test.ts` :: `scanEphemeralOrphans finds all three classes in the override root`
  - `server/adapters/antigravity-root.test.ts` :: `lifecycle purge resolves the official CLI and fresh inspect through the override root (never the sandbox home)`
  - `server/adapters/antigravity-root.test.ts` :: `RED LINE: an explicit home sandbox is never polluted by the host ANTIGRAVITY_HOME`
  - `server/paseo/gateway-projectless.test.ts` :: `the managed lean connection advertises projectless_workspaces`
  - `server/paseo/gateway-projectless.test.ts` :: `listLocalAgents reads the FULL list through the opted-in managed connection (projectless included)`
  - `server/paseo/gateway-projectless.test.ts` :: `observation on the opted-in connection receives projectless upserts intact`
  - `server/paseo/gateway-projectless.test.ts` :: `resolveWorkspaceStatuses classifies projectless workspaces through the opted-in connection`
  - `server/paseo/gateway-projectless.test.ts` :: `cleanup refuses an archived target shared by a PROJECTLESS active session (provider_shared)`
  - `server/paseo/gateway-projectless.test.ts` :: `an archived PROJECTLESS session is observable and cleanable`
  - `server/paseo/gateway-projectless.test.ts` :: `repair withholds a residual shared by a PROJECTLESS active agent (layer 2, queue intact)`
  - `server/paseo/gateway-projectless.test.ts` :: `repair refuses an ephemeral hard delete shared by a PROJECTLESS active agent (layer 3)`
  - `shared/compatibility.test.ts` :: `rejects clients below the >=0.22.4 requirement`
  - `server/adapters/antigravity-brain-escape.test.ts` :: `S8-U1: scan refuses a junction/symlink brain root pointing outside`
  - `server/adapters/antigravity-brain-escape.test.ts` :: `S8-U2: confirmed manual repair refuses a junction/symlink brain root`
  - `server/adapters/antigravity-brain-escape.test.ts` :: `S8-U3: even a junction pointing INSIDE the data root is refused fail-closed`
  - `server/adapters/antigravity-brain-escape.test.ts` :: `S8 control: a regular brain root still scans and deletes its stale orphan`
  - `server/cleanup/service-reconciler-232.test.ts` :: `lists every non-excluded record (pending / purging / needs_attention) with ref/state/reason/locations`
  - `server/cleanup/service-reconciler-232.test.ts` :: `dry-run plans only pending rows with their ref/state; purging and needs_attention rows are non-confirmable skips`
  - `server/cleanup/service-reconciler-232.test.ts` :: `rejects old-client confirmations (agentId only / legacy fingerprint only) and missing confirmTargetIds`
  - `server/cleanup/service-reconciler-232.test.ts` :: `confirmResidualRefs is the authoritative target set; results/audit carry ref+receipt; other records stay untouched`
  - `server/cleanup/service-reconciler-232.test.ts` :: `purge success but residue still present is a retryable failure, never completion; retry after manual clean completes without another purge`
  - `server/cleanup/service-reconciler-232.test.ts` :: `repair executes ephemeral orphans via the engine receipt, audits category rows, and preview never purges`
  - `server/cleanup/service-reconciler-232.test.ts` :: `layer 2 also withholds execution: confirming a ref whose native session is now shared never reaches the engine`
  - `server/cleanup/service-reconciler-232.test.ts` :: `purge refusal with residue → needs_attention (U) with reason/locations; read-only recheck reopens without purging`
  - `server/cleanup/service-reconciler-232.test.ts` :: `startup recovery only inspects purging records: clean → removed; present → pending; unknown → pending/U; zero purge`
  - `server/state/residual-ledger.test.ts` :: `migrates the v1 queue entry-by-entry behind a byte-exact backup; complete→pending, invalid→needs_attention`

### REQ-07：派单 218-A 217-M 母版同步与 ASC-Z2-01..05 终轮收敛根治
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 218-A，依据 `artifacts/self-check-204/final-zero-216-z2.md` Z2-SHARED-01/02/03、ASC-Z2-01..05）。**未发版**：仅推 `origin dev`，不改 `main`、不打 tag、不改版本号（保持 `0.7.12`）。
- 原始需求：同步 217-M 共享脱敏母版（353 条向量）并补新邮箱形态回归；残留硬删除只能删除用户预览/确认的那一代队列条目（`provider+nativeSessionId+detectedAt` 指纹 + pendingStore 不透明代次 token），同 id 新代次必须拒绝并提示重新预览，`setError` 同样按代次条件写入；后台清理分片复核 await 期间取消后不得再启动整片 `deleteNativeBatch`；设置页切换 `host.id` 必须立即清旧 operation/audit/results/hardConfirm/cleanupIds 并以 host generation 隔离全部异步响应；Claude 原生清理必须先删除并校验 sibling/file-history/tasks 附属数据，最后删除唯一 `<sid>.jsonl` 锚点；文档同步 353 计数与 Unreleased 记录。
- 验收场景与真实宿主契约：
  1. `shared/private-text-redaction.ts` 与 `server/__fixtures__/path-redaction-vectors.json`（353 条）同步；`sanitizeDisplayText`/`sanitizeDisplayError`/`sanitizeErrorForLog`/`sanitizeAuditError`/`redactDiagnosticFields` 对连字符后缀、ASCII 二级域+IDN TLD、CJK 紧邻、atext 标点与引号本地部整封遮为 `<EMAIL>`、幂等、零残片且资产/版本号可读；`path-redaction-vectors.test.ts` 的 path-only 子集按 `d217-` 仅邮箱向量排除但共享权威/显示/日志/RPC 漏斗仍对全部 353 条逐条验收。
  2. **ASC-Z2-01**：`runConsistencyRepair` 输入新增可选 `confirmResidualGenerations`（preview 输出 `residualGenerations`，客户端 `HardDeleteConfirm` 携带并由确认请求回传）；每个残留目标执行前核验确认指纹与审计快照一致、快照 `provider/nativeSessionId/detectedAt` 与 `pendingStore.get` 当前条目严格一致；await live guard 返回后再次 `get` 并要求与捕获条目同代 token 与同快照代次，任何不一致以 `RESIDUAL_GENERATION_CHANGED_ERROR`（含“重新预览”）跳过且不调用 `deleteNative`/不触碰新代次；`deleteNative` 使用捕获代次条目、`remove(agentId, entry)` 与 `setError(agentId, message, entry)` 均带 expected 代次；`PendingNativeCleanupStore.setError` 增加可选 `expected` 并在代次不一致时静默 no-op。
  3. **ASC-Z2-02**：`server/service.ts` Antigravity 分片复核每次 `await recheckLiveBeforeDelete` 返回后、内层循环结束后与调用 `deleteNativeBatch` 前均检查 `dependencies.signal?.aborted`；取消落在复核 await 中时立即跳出且 `deleteNativeBatch` 调用次数为 0、未处理目标保留 remainingIds。
  4. **ASC-Z2-03**：`client/cleanup-screen.tsx` 新增 `hostGeneration` ref；`host.id` effect 立即清 `operation`/`operationRef`/audit/repairResults/results/hardConfirm/cleanupIds/remainingCleanupIds/confirming/selection 与 poll timer；`load`/`schedulePoll`/`beginOperation`/`cancelRunningOperation` 与探针全部按捕获的 hostGen 守卫，探针返回 null 或非 running 显式 `applyOperation(null)`。
  5. **ASC-Z2-04**：`server/adapters/claude.ts` 在确认唯一 transcript 锚点并找到后，先 `rm` 并校验 sibling 目录与 `file-history/<sid>`/`tasks/<sid>` 附属数据，全部成功并确认消失后才删除并校验 `transcriptPath`；仅 sibling 无 transcript 时仍返回 `missing` 且不触碰。
  6. **ASC-Z2-05**：本文件活动条目计数与向量测试标题更新为 353，历史条目保留；`OVERVIEW.md` `### Unreleased` 补齐 215-A 与本轮 218-A 摘要并更新 Claude 清理顺序现时态描述。
- 派单 232-B 更新：旧 provider+nativeSessionId+detectedAt 指纹与 pendingStore 不透明代次令牌已被 recordId（含随机段）+generation 取代；账本损坏重建从 generation 1 重来也因 recordId 随机段而绝不匹配旧确认；旧 confirmResidualGenerations 仅保留为兼容展示字段，服务端确认必须带 confirmResidualRefs。
- 验证级别：`auto`（客户端真实渲染器交互 + 服务端单元/集成；真实浏览器既有 `verify:ui` 覆盖）
- 自动化验证：
  - `server/fix218a-redaction.test.ts` :: `display, display-error, log, audit and RPC diagnostic funnels`
  - `server/fix218a-redaction.test.ts` :: `asset multipliers mask whole under 229-1; allowed P2 package coordinates stay readable`
  - `server/path-redaction-vectors.test.ts` :: `the copied fixture carries all 560 shared vectors`
  - `client/cleanup-screen.test.tsx` :: `ASC-Z2-03 (218-A): rerender with a new host.id clears the old running operation when the new host probe returns null`
  - `client/cleanup-screen.test.tsx` :: `ASC-Z2-03 (218-A): rerender with a new host.id clears the old running operation when the new host probe returns a terminal snapshot`
  - `server/adapters/claude.test.ts` :: `ASC-Z2-04 (218-A): sibling rm failure keeps the unique transcript anchor so the retry finds it and cleans sibling + byproducts + transcript`
  - `tests/ui-browser/verify-ui.mjs` :: `running cleanup task: remount adoption, progress, cooperative cancel and continue`
  - `server/cleanup/r3-core.test.ts` :: `r3-5 recordId random component rejects stale confirmations after corrupt rebuild`
  - `server/cleanup/observer-ledger-232.test.ts` :: `external deletion enqueues a generation through the ledger and persists pending`
  - `server/cleanup/service-reconciler-232.test.ts` :: `a previewed ref superseded by a newer generation never deletes or removes the new generation`
  - `server/cleanup/service-reconciler-232.test.ts` :: `duplicate refs in one request execute once; ledger-less targets are never invented`

### REQ-08：派单 220-A 阶段一 清理取消统一闸门与文档字节完整性
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 220-A 阶段一，依据 `artifacts/self-check-204/final-zero-219-z2.md` ASC-Z2-02-R1、ASC-Z2-05-R1）。**未发版**：仅改 dev 工作树，不提交/不推送，不改版本号（保持 `0.7.12`）。
- 原始需求：清理服务不得逐处零散补 if，须抽出统一取消闸门，使每个“await 复核之后、启动新的不可逆删除或派发新任务之前”的位置都必经它，覆盖全部分派前/并发任务/批量前/逐项回退复核；取消后不得再启动新的原生删除，已实际开始删除的目标仍正常收尾；OVERVIEW 218-A 条目恢复完整文字且四仓 Markdown 无控制字节损坏。
- 验收场景与真实宿主契约：
  1. `server/service.ts` 新增 `cancellationGate.isCancelled()/recheck(record)` 唯一闸门：`recheck` 在启动前与 `await recheckLiveBeforeDelete` 返回后均检查 `dependencies.signal?.aborted`，返回 cancelled/refused/ok 三态；主循环分派前、无持久化并发任务、Claude/DSH 并发任务、Antigravity 分片批前复核、批量未结算逐项回退共 5 处复核全部经该闸门；批量切片/批前/逐项回退/分发前的新删除前检查也统一经其 isCancelled；已由 `deleteNativeBatch` 实际结算目标不经过回退闸门，继续完成 Paseo 删除、settle 与审计（G1-ASC-01 既有测试保持绿）。
  2. 最坏时序①：Claude/DSH/外部 CLI/Antigravity 非批量（注入 `deleteProviderSession` 实际路由 registry）在首个分派前复核 await 中取消并返回 ok，断言 adapter `deleteNative` 调用 0、`deleteAgent` 0、结果未处理且 remainingIds 保留；Antigravity 批量在分片批前复核 await 中取消断言 `deleteNativeBatch` 与 `deleteNative` 均 0。
  3. 最坏时序②：Antigravity `deleteNativeBatch` 返回未结算触发逐项回退，在回退复核 await 中取消并返回 ok，断言逐项 `deleteNative` 0、无逐项 CLI 调用、原生文件与 SQLite 摘要行及 Paseo 记录保留、结果未处理；`server/service-cancel-gate.test.ts` 6 条 + `server/service-batch-fallback-guard.test.ts` 新增真实磁盘 1 条，旧代码 6 条红→修后全绿。
  4. `OVERVIEW.md` 218-A Unreleased 条目重写为完整 UTF-8 文本（恢复 `residualGenerations`、`remove/setError`、`file-history/tasks`、`artifacts/self-check-204/fix-218a/`）并与 `### v0.7.12` 之间保留空行；四仓全部 Markdown 字节扫描 31 文件，游离 CR 0、除 LF/TAB 外 C0 控制字符 0（既有 CRLF 成对换行保留）。
- 派单 232-B 更新：旧 service/reconciler 散落取消检查与内存令牌已删除；取消只置 AbortSignal，是否执行由 commitGate 在预写 await 后同步判定；已提交原生删除继续结算，但在归档的 DELETE_PASEO 新闸门看见取消时保留 Paseo 记录。
- 验证级别：`auto`
- 自动化验证：
  - `server/cleanup/observer-ledger-232.test.ts` :: `cancellation during the prewrite await never calls purge and leaves the record pending`
  - `server/cleanup/service-reconciler-232.test.ts` :: `cancellation before any work starts nothing; committed purge still settles`
  - `server/cleanup/service-reconciler-232.test.ts` :: `restored/unarchived while the Paseo delete is about to commit → receipt cancelled, Paseo record kept`
  - `server/cleanup/service-reconciler-232.test.ts` :: `cancel before the gate: zero purge, record stays pending; cancel after commit settles clean`
  - `server/cleanup/service-reconciler-232.test.ts` :: `ephemeral purge goes through commitGate + fresh inspect; guard refusal and leftover residue are never 'deleted'`
  - `tests/operation-manager.test.ts` :: `cancel aborts cooperatively: committed first item still settles truthfully, unstarted next item never reaches the engine`

### REQ-09：派单 220-A 阶段二 220-M 共享脱敏母版同步、444 向量与真实出口回归
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 220-A 阶段二；母版 `private-text-redaction.ts` SHA-256 `f165b1e5…`、`path-redaction-vectors.json` SHA-256 `a711ddcb…` 共 444 条）。**未发版**：仅推 `origin dev`，不改 main/tag/版本号（保持 `0.7.12`）。
- 原始需求：同步 220-M 共享母版与 444 条向量，当前向量计数与 path-only 分类更新到 444；真实生产出口 `sanitizeDisplayText`/`sanitizeDisplayError`/`sanitizeErrorForLog`/`sanitizeAuditError`/`redactDiagnosticFields` 对五类 220-M 输入精确且幂等输出；旧 217-M 副本先红后同步转绿。
- 验收场景与真实宿主契约：
  1. `shared/private-text-redaction.ts` 与 `server/__fixtures__/path-redaction-vectors.json`（444 条）经 `sync-gates --apply --repos archived-session-cleanup` 同步；`server/path-redaction-vectors.test.ts` 的 `EXPECTED_VECTORS` 当前计数与标题更新 444，`NON_PATH_VECTOR` 增列 `d220m-`（91 条专属邮箱/资源向量仍由共享权威与显示/日志/RPC 漏斗全量验收，不进入 path-only 函数）；历史 218-A/217-M 的 353 记录保留。
  2. 既有脱敏测试 `server/fix218a-redaction.test.ts` 补 220-M 组：经显示、显示错误、日志、持久审计、RPC 诊断五个真实出口覆盖 `"alice@example.com"@example.org` → `<EMAIL>`、`user@[192.168.1.1]` → `<EMAIL>`、`alice@example.网站优化` → `<EMAIL>优化`（保留“优化”）、`alice@example.mov` → `<EMAIL>`、`clip@2x.mov` 原样保留；逐出口精确输出与幂等、无地址片段泄漏。
  3. 旧 217-M `shared/private-text-redaction.ts` 副本上 220-M 用例红（引号本地部只遮内层 `"<EMAIL>"@example.org`），恢复 220-M 副本后绿（`fix218a-redaction` 3/3、`path-redaction-vectors` 2301/2301）；阶段一取消闸门与文档修复随全套门禁回归。证据 `artifacts/self-check-204/fix-220a/stage2/`（不入 Git）。
- 验证级别：`auto`
- 自动化验证：
  - `server/fix218a-redaction.test.ts` :: `229-1 display, display-error, log, audit and RPC diagnostic funnels mask quoted-@, domain-literal, Chinese tail, .mov and clip@2x.mov exactly`
  - `server/path-redaction-vectors.test.ts` :: `the copied fixture carries all 560 shared vectors`

### REQ-10：派单 224-B 阶段一+阶段二 一致性修复取消闸门、旧残留指纹合同、复活出队告警节流与 224-M 母版同步
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 224-B 阶段一/阶段二，依据 `artifacts/self-check-204/final-zero-224-z2.md` ASC-01/02/03、224-M 定稿母版与本仓 `fix-224b` 红绿证据）。**未发版**：阶段二仅提交并推送 `origin dev`，不改 main/tag/版本号（保持 `0.7.12`），不安装或重载插件。
- 原始需求：一致性修复的每个“只读复核 await 之后启动新删除或归档”位置必须与清理服务共用同一取消闸门，取消落地后不得启动新的副作用，也不得为未开始的工作写 repaired/deleted 或已删审计，已经实际开始的删除/归档仍允许收尾结算与审计；残留代际指纹 schema 必须兼容真实旧数据中的空 `provider`（v0.2.0 账本迁移）与空 `detectedAt`，且空 provider 条目不得因此被过滤或误删；复活出队持久化持续失败时告警必须按“会话 + 代次”节流，首条立即、之后每 60 秒最多一条并带被抑制次数，成功或代次变化重置，节流键表有界。
- 验收场景与真实宿主契约：
  1. **ASC-01**：抽出共用 `createCancellationGate(signal)`（`isCancelled` + `recheck(operation)`：await 前已取消直接 cancelled，await 返回后再查 aborted），`service.ts` 原 220-A 统一闸门改为组合该共用实现且既有 6 条取消回归保持绿；`reconciler.ts` 的残留删除、`deleteAndAudit`（非批量、perItem、CLI 批量失败与未结算回退共用）、非批量外层复核、brain/CLI 批前复核、两个归档分支的 `readArchiveList` 复核全部经闸门；取消恰好落在 guard 的 live-list await 内时 `deleteNative`/`deleteNativeBatch` 新调用为 0、队列条目不撤销不改错、结果无 repaired/deleted、审计 0 条；已启动的 archiveAgent/deleteNative 在调用中取消仍 repaired 并写审计；CLI 批量已发出的 `deleteNativeBatch` 允许收尾，仅未结算回退被闸门拦住。
  2. **ASC-02**：`residualGenerationSchema` 的 `provider` 与 `detectedAt` 改为普通非空校验宽松的 `z.string()`（与 `uncleanedNativeResidualSchema` 一致），`agentId`/`nativeSessionId` 保留 `.min(1)`（真实迁移均要求非空）；真实 v0.2.0 `ledger.json` 的 `pending_retry` 条目迁移后 `provider:""` 在 dry-run 输出 `residualGenerations` 中保留原值，经 `consistencyRepairRpc.output.parse`、`operationSnapshotSchema.parse` 与确认输入 `consistencyRepairRpc.input.parse` 全部成功；执行确认时空 provider 条目因无适配器报 `Provider deletion unsupported` 并留在真实队列/磁盘，不被误删，正常 dsh 条目指纹与原删除行为不削弱；手写旧队列 `detectedAt:""` 同样 dry-run 并解析通过。
  3. **ASC-03**：`server/state/warning-throttle.ts` 新增按 (agentId, 代次) 的有界 LRU 告警节流（默认 64 键、60 秒窗口，优先使用 store 代次令牌比较，无令牌时按代次字段），`session-observer.ts` 持久化 remove 失败仅在允许时 `log.warn("[session-observer] resurrection dequeue failed", ...)`，首条无后缀，窗口到期输出 `[throttled: N suppressed, total M]`，窗口内被抑制的告警不落日志；remove 成功或捕获代次不再是当前队列代次时清除该状态，新代次首次失败立即告警；70 个不同会话持续失败时最旧键被淘汰、最近键仍被节流，内存有界。
  4. **阶段二 224-M 精准同步与零窗口边界**：`warning-throttle.ts` 的发散条件改为 `nowMs - existing.lastEmittedAt >= intervalMs`，`intervalMs:0` 时同一毫秒的连续失败也逐条 `emit:true`（不再被 `intervalMs > 0` 误抑制）；`fix224b-asc-warning-throttle.test.ts` 新增零窗口断言（旧条件红 → 修后绿）。仅经 `node scripts/sync-gates.mjs --apply --repos archived-session-cleanup,ctrl-click-explorer,paseo-mobile-file-open` 精准同步 224-M 定稿母版 `shared/private-text-redaction.ts`（SHA-256 `615c3d…`）与 475 条共享向量（SHA-256 `728c35…`，新增 31 条 `d224-*` 混合文字 IDN/punycode/版本前缀/com1 类末标签/非邮箱预发布版本向量）；`server/path-redaction-vectors.test.ts` 计数/标题更新 475、`NON_PATH_VECTOR` 增列 `d224-`，旧断言在 475 向量母版上先红 28 项（计数与 31 条中 27 条被 path-only 误跑）→ 更新后 2453/2453 绿；既有 `fix218a-redaction`、`email-redaction-regression`、`private-redaction-adoption` 及全部生产出口对 224-M 契约零修改通过，确认新收紧仅整封遮蔽邮箱、未误伤正常业务文本（`d224-nonemail-*` 非邮箱预发布版本与既有 `icon@2x.webp`/`left-pad@1.3.0-rc` 保持可读）。
- 派单 232-B 更新：旧残留指纹合同与 pendingStore 代次删除；复活撤销为账本 revokeForAgent（仅移除该 agentId 的 pending/needs_attention，purging 永不撤；写失败保持原状且实时 guard 继续拒绝）；告警节流改为按会话的账本撤销写失败，成功清零，LRU 64 键不变。
- 验证级别：`auto`
- 自动化验证：
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `the throttle key table is bounded: the oldest session is evicted while recent sessions stay throttled`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `intervalMs: 0 never suppresses a repeated failure, even within the same millisecond`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `persistent ledger write failure warns immediately, then at most once per 60s with the suppressed count`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `a successful revoke resets the streak so a later failure warns immediately again`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `a different throttle key does not inherit an old failure streak`
  - `server/state/residual-ledger.test.ts` :: `migrates the v1 queue entry-by-entry behind a byte-exact backup; complete→pending, invalid→needs_attention`
  - `server/state/residual-ledger.test.ts` :: `missing v2 adopts historical v0.2.0 pending_retry entries; provider:'' becomes needs_attention; legacy file untouched`
  - `server/cleanup/r3-core.test.ts` :: `r3-6 commitGate rechecks isStillAllowed after prewrite await and withdraws intent`
  - `server/cleanup/service-reconciler-232.test.ts` :: `rejects old-client confirmations (agentId only / legacy fingerprint only) and missing confirmTargetIds`
  - `server/cleanup/service-reconciler-232.test.ts` :: `prewrite ledger write failure: zero purge, record stays pending on disk, receipt says persistence`
  - `server/cleanup/service-reconciler-232.test.ts` :: `purge success but residue still present is a retryable failure, never completion; retry after manual clean completes without another purge`

### REQ-11：派单 228-B 阶段一 ASC-1 OpenCode 重试报 not found 仍必须验证 DB 行并清理全部 storage 残留
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 228-B 阶段一，依据 `artifacts/self-check-204/final-zero-227-z2.md` ASC-1 必修缺陷终审立项）。**阶段一仅改工作树**：不提交、不推送、不改版本号/main/tag、不发版、不安装或重载插件、不改 `scripts/` 与共享脱敏母版/向量夹具/local-daemon-connection 副本（保持 `0.7.12` / `0.22.4`）；ASC-2 留待阶段二。
- 原始需求：OpenCode 适配器不得在 CLI 报 session not found 时直接返回 `missing` 跳过原生残留清理。CLI 成功与 CLI 报不存在统一走「只读验证 DB 行确已不存在（仍存在则抛错，绝不报 missing）→ 执行 `cleanupOpenCodeSessionStorage` 清理全部 session-keyed storage 残留 → 全部清净后才返回 `deleted`/`missing`」；清理再次失败继续抛错以保留 Paseo 记录与残留队列可重试。仅当 DB 确实不存在且无 storage 残留时才允许返回 `missing`；仅保留 CLI 可执行文件缺失且 `openCodeDbAbsent` 证明全部候选 DB 与 storage 均无残留的快速 `missing`。
- 验收场景与真实宿主契约：
  1. **统一闭环**：`server/adapters/opencode.ts` `deleteNative` 捕获 `isMissingSessionError(error)` 时只记 `cliOutcome="missing"` 并继续执行 `verifyOpenCodeSessionRowGone(dependencies, sessionId, cliOutcome)` 与 `cleanupOpenCodeSessionStorage`；CLI 成功为 `deleted`，CLI not found 且全部清净返回 `missing`；`verifyOpenCodeSessionRowGone` 对所有现有候选 DB（OPENCODE_DB override、标准 opencode.db、opencode-<channel>.db）只读 `SELECT id FROM session WHERE id = ?`，missing 声称下仍有行则抛错文案含 `still present`/`refusing to report missing` 且从不含缺失类短语以免被二次分类；无法打开/查询/缺 node:sqlite 仍抛 `unverified`；storage 清理任何失败继续抛原始拒绝/IO 错误，Paseo 记录不删、残留队列保留可重试。
  2. **全部 session-keyed storage 残留与可重试顺序**：清理 `storage/session_diff/<sid>.json`、`storage/session/<layout>/<sid>.json`、`message/<sid>/<msgId>.json` 对应的 `part/<msgId>/` 目录及 `message/<sid>/` 本体，其他会话/外部符号链接目标不动；228-B 起 part 目录先删、`message/<sid>/` 索引目录最后删，使任一部分删除失败时索引仍在，重试可重新枚举并续清全部 part，避免中途失败留下永久孤儿 part。
  3. **真实两轮重试回归**：真实 SQLite DB 行 + 真实 `opencodeAdapter`/`deleteProviderSession`/`cleanupArchivedAgent`/目录/文件系统：首次 CLI 成功并真实删除 DB 行，但 `storage/message/<sid>` 为真实 junction/符号链接被拒绝 → `provider_failed`、Paseo 记录与外部载荷保留、session_diff 已删；第二次重试真实 CLI 报 `Session not found` → 仍执行只读验证与 storage 清理，同一障碍仍在 → 继续抛错 `provider_failed`、Paseo 记录不删；移除障碍后第三次重试返回 `missing`、全部残留清净后才删 Paseo 记录并 `deleted`。另覆盖：CLI not found 但 DB 行/损坏 DB 仍存在 → 抛 `still present`/`unverified` 且零清理零删记录；DB 已无行且清理成功 → 删除全部 session 残留（含 part）并保留其他会话残留后返回 `missing`；中途 part 障碍 → message 索引保留 → 清理后重试仍失败 → 移除障碍后第三轮清净返回 `missing`。
  4. **其余 provider 适配器横扫**：Codex/Antigravity 仅调用 provider CLI 删除自身全部原生数据，无插件自管附属残留，CLI 明确 not found 时返回 `missing` 属最终成功；Claude 不调用 CLI，`missing` 由实际磁盘枚举（零匹配且无未验证符号链接）得出，subagent/衍生目录与 byproduct 先删、唯一 transcript 锚点最后删，任一副产物失败时锚点仍在、重试仍可定位续清；DSH 不调用 CLI，原先把 try 内任意文件系统错误按自由文本 `isMissingSessionError` 改写成 `missing` 的兜底已移除（改为原样抛错保留记录可重试）；registry facade 不再把适配器抛出的任意错误按自由文本改写成 `missing`（适配器是唯一分类者）。结论：除已修的 OpenCode 外无同类「重试报 not found 早退跳过自管附属残留清理」缺陷；DSH/registry 的文本重分类隐患一并加固。
- 验证级别：`auto`
- 自动化验证：
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `1. two failed retries keep the Paseo record and all residue; only the clean third retry deletes Paseo`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `2. CLI says not found but the DB row survives: storage cleanup may run, yet fresh inspect stays present, purge reports no clean, and the Paseo record is retained`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `3. CLI says not found, DB row is really gone and storage cleanup succeeds: purge returns {} only after removing all residue, inspect is clean, engine then deletes Paseo`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `4. CLI says not found while the DB cannot be verified: terminal unknown, zero CLI calls, zero Paseo deletion`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `5. a part/<msgId> symlink obstacle refuses with message/<sid> kept as the retry index; retry still refuses, and after the obstacle is cleared every part is removed before the index`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `6. a thrown storage error whose text contains 'not found' is never re-typed: purge rejects, engine re-inspects and keeps the record failed, retry after clearing succeeds`

### REQ-12：派单 228-B 阶段二 同步 228-M 母版（PEM 私钥整块脱敏、SDK 诊断日志隐藏非主目录路径）与 487 向量
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 228-B 阶段二；228-M 定稿母版与 `fix-228m/report-228m.md`，在本仓 228-B 阶段一已审核通过的工作树上普通提交推送 `origin dev`）。**不发版**：不改版本号/main/tag，不安装或重载插件，保持 `0.7.12` / `0.22.4`。
- 原始需求：只对 `archived-session-cleanup,ctrl-click-explorer,paseo-mobile-file-open` 执行 `node scripts/sync-gates.mjs --apply --repos ...` 同步 228-M 母版，不改其他仓；更新受影响向量计数与文档；本仓补 PEM 私钥整块遮蔽与 SDK 诊断日志隐藏非主目录绝对路径回归；不削弱旧断言；本轮按派单只跑 typecheck、build:check、check-requirements、check-docs、check-log-sanitize、sync check 与受影响定向测试，全量 `npm test` 留待派单 229 整体重写后、发版前必跑。
- 验收场景与真实宿主契约：
  1. **母版/连接模块/夹具精准同步**：`shared/private-text-redaction.ts` SHA-256 `13a1fb2628dffe8560e439c0331f41fac309b2d61801c3f612d5d7a80b76587e`、`server/local-daemon-connection.ts` SHA-256 `c779a7e20c00c7bd9b59f1c09259a84ff4f0a5e669f47e98c0c6619fff747cf8`、`server/__fixtures__/path-redaction-vectors.json` SHA-256 `a494b1f3b19b2a2e1f578bc606237b9482c13d98a497c1cb6b6255358661255a` 均与顶层模板逐字节一致；向量 487 条（既有 475 保留 + 12 条 `d228m-*`）；`sync-gates.mjs --check --repos <三仓>` 全绿。
  2. **PEM 私钥整块脱敏（ASC 生产出口）**：新增 `server/fix228b-stage2-redaction.test.ts`，全合成假 RSA 私钥（头、多行体、仅 12 字符短末行 `YXRlcmlhbC4=`、尾；解码仅说明 NOT a real private key）经 `sanitizeDisplayText`、`sanitizeDisplayError(new Error(...))`、`sanitizeErrorForLog`（字符串与 Error）、直接 `redactAndCapLog` 后，头/全部体行/短末行/尾整体替换为**单个** `<REDACTED>`，前后文保留（换行折叠语义按各出口既有契约），恰好一个占位、≤500、幂等、零残片；未闭合截断 `BEGIN OPENSSH PRIVATE KEY` 头及 PEM 形状负载按母版 fail-closed 吞并至首个非 PEM 形状诊断行（含连字符的诊断行保留），显示与日志出口均无头/体行/短尾外泄。`redactAbsolutePaths` 仍是纯路径函数，PEM 凭据遮蔽由共享权威凭据阶段与所有生产出口承担（新 `d228m-*` 不进入 path-only 子集）。
  3. **ASC-2 SDK 诊断日志隐藏非主目录绝对路径**：`createSanitizedSdkLogger({homeDir:"C:\\Users\\alice",sink})` 默认 `pathMode:"all"`；PEM 与未闭合内容从共享母版继承。实测 4 条 warn：错误含 `/etc/acme/ledger.db` 与 `/opt/corp/secret.env`、`C:\\ProgramData\\Paseo\\secret` 与 `D:\\CorpSecrets\\acme\\keys\\prod.json`、UNC `\\\\fileserver\\finance\\2026\\budget.xlsx` 分别进入 sink 后，行内不含任何上述目录/文件名/共享路径片段，非主目录段为 `[路径已隐藏]`；主目录 `C:\\Users\\alice\\project\\secret.txt` 归一为 `~` 且不含 `alice`/`C:\\Users`/隐藏占位；SDK `Error.message` 中的合成 PEM 整块替换为 `<REDACTED>`。导出函数 `redactAndCapLog(value,maxLen?,homeDir?)` 签名与默认 `mode:"home"` 诊断行为保留（直接调用仍可读 `/etc/acme/ledger.db`），显式 `pathMode:"home"` 才恢复旧 SDK 诊断可见性。
  4. **向量计数与回归**：`server/path-redaction-vectors.test.ts` `EXPECTED_VECTORS` 与标题按新契约更新为 487、`NON_PATH_VECTOR` 增列 `d228m-`；新 12 条 PEM/公钥向量由共享权威 parity 与 display/log/RPC 漏斗全量验收，path-only `redactAbsolutePaths` 仅跑原路径子集。既有 `fix218a-redaction`、`email-redaction-regression`、`private-redaction-adoption`、`error-log-sanitization` 断言零修改全绿；原绑定名 3 处同步更新。
- 验证级别：`auto`
- 自动化验证：
  - `server/fix228b-stage2-redaction.test.ts` :: `display, display-error, log and legacy redactAndCapLog replace header/body/short final line/footer with one <REDACTED>`
  - `server/fix228b-stage2-redaction.test.ts` :: `truncated/unclosed private-key header is fail-closed while surrounding diagnostics survive`
  - `server/fix228b-stage2-redaction.test.ts` :: `POSIX /etc and /opt, C:\\ProgramData, custom-drive secrets and UNC share paths never reach the sink; home stays ~`
  - `server/fix228b-stage2-redaction.test.ts` :: `SDK logger masks PEM private-key blocks whole (even inside Error.message) and keeps legacy direct redactAndCapLog diagnostics-only`
  - `server/path-redaction-vectors.test.ts` :: `the copied fixture carries all 560 shared vectors`

### REQ-13：派单 232-B（229-5 服务端接线）——v2 三态残余账本、唯一 commitGate 与引擎化归档清理/一致性修复
- 状态：`active`
- 来源：派单 232（artifacts/self-check-204/redesign-229/dispatch-232-asc.md）、design-229-5.md §2–§5、review-229-5-r2/r3 必改项；用户原始指令：B 路负责服务端接线并以完整证明任何删除都只经过 commitGate。
- 原始需求：把已实现的 229-5 核心（server/atomic-write.ts、server/cleanup/**）接入 archived-session-cleanup 服务端；所有原生 purge 与 Paseo 删除只能由唯一 commitGate 发起；取消、写盘失败、重启、重复确认四种情况下都不误删，也不把没清干净的记录当完成；严格遵守文件边界、不触碰真实会话数据。
- 验收场景与真实宿主契约：
  1. 账本：旧 pending-native-cleanups.json 先逐字节备份再写 v2（完整条目→pending，缺字段/空 provider/单条损坏→needs_attention 占位且不丢弃兄弟条目）；历史 v0.2.0 pending_retry 只读迁移；v2 损坏按原始 Buffer 隔离备份一次后立即持久化空账本；写盘复用 atomic-write，写失败 reject 且 committed 不变（仅 enqueue 保留内存待写重试）。
  2. 命令与身份：入队/复活撤销/开始尝试/清净完成/转需处理/记录失败/撤销尝试/重开全部是 recordId（r-<generation>-<uuid>）+generation 条件事务；不存在按裸 agentId 的删除；损坏重建后旧引用一律 not_found；同 id 新代取代 pending/U，purging 不被撤销或误删。
  3. observer：外部删除经 ledger enqueue 入队；snapshot/update/create/open 观察到存活只撤销该 id 的 revocable 记录且零 purge；一次性 markOwnDeletion/clearOwnDeletion 回执替换 suppression 集合；启动 reconcileResurrected 在 ledger.load 后撤销先到快照中的复活条目；成功撤销或删除才清理告警节流，写失败保持记录且实时 guard 拒绝。
  4. commitGate 与 isStillAllowed：闸门在 beginAttempts 落盘 await 之后同步复查取消与 observer 内存状态；预写期间目标恢复/取消归档/重新运行时 PURGE/PURGE_BATCH/DELETE_PASEO 都不调用 run，ledger-backed 意图 abortAttempts 退回 pending（若 observer 撤销先落盘则记录被撤销移除，同样零 purge）；已提交原生 purge 继续结算，但归档记录在 DELETE_PASEO 新闸门被取消/恢复时保留 Paseo 记录。
  5. 引擎化归档清理：cleanupArchived 只读 inspect → 实时 guard（refresh + 全量 listLocalAgents + 共享/身份/归档校验，失败 fail-closed）→ commitGate(PURGE) → 无条件重新 inspect → clean 才 completeClean/进入第二次 guard 与 commitGate(DELETE_PASEO)；报告成功/异常永不作为清净结论；阻断残留仍在时 failed 或 refused→needs_attention，不删 Paseo；仅附属数据仍 clean 且回执/审计带 deleted_with_ancillary_residue notice「会话已删除，仍有附属数据」与体检提示。
  6. service：调度器保留并发的有界池（4）/输入顺序/即时 onResult 与进度/协作取消；240-J 后只由后台操作驱动，已删除只为旧同步清理 RPC 服务的 20 秒预算、`truncated`/`remainingIds` 与 `budgetMs`/`now` 注入参数（被取消或停用的未启动排队目标不进入引擎，剩余项由 `OperationSnapshot.agentIds` 与已结算 `cleanupResults` 推导）；所有目标交引擎（Antigravity 走 cleanupArchivedBatch 25 项分片入口），移除 cancellationGate 散落检查、agCandidates/verified/batchSettled 回退与 cleanupArchivedAgent；结果行继续携带旧 client 兼容字段与权威 receipt。
  7. reconciler：快照唯一来源为已提交账本，列出全部未被共享/复活排除的 pending/purging/needs_attention 记录及 ref/state/reason/residueLocations；干跑仅 pending 行 planned 并带 ref；执行以 confirmResidualRefs 为权威集合且先经层 2 实时共享/复活预过滤再到引擎；拒绝缺 refs 的旧确认；层 3 由引擎实时 guard fail-closed；空壳经 engine.cleanupEphemeral 同一闸门与重新 inspect；归档修复保留既有 fail-closed 守卫、取消闸门、共享排除与跨主机回收；U 的只读重新检查只 inspect/记账绝不 purge。
  8. 启动恢复与运维：index.server 启动只做 ledger.load → observer.reconcileResurrected → recoverInterrupted（只读 inspect：clean→verified_absent 且 providerDeleted=false 移除；present→pending 记中断；unknown 终态→U/可重试→pending）；不自动 purge/删除；recheckResidual RPC 只读；operation-manager dispose 最多等已提交 5 秒、超时不写伪终态；engine 审计行携带 recordId/generation/attemptId/verdict/notice/residues；引擎回执错误经共享脱敏与严格上限；RPC 注册边界同样脱敏新增诊断字段 reason（含 receipt/repair/残余行嵌套），并覆盖新增 recheckResidualRpc。
  9. 清理旧实现：pending-native-cleanup-store.ts 与旧警告令牌合同删除，全仓零代码引用；旧断言逐条映射于 asc-232/B/assertion-map.md；红基线日志在 asc-232/B/logs/red-baseline-*.log，绿日志在 green-b-targeted.log。
  10. 边界与遗留（232 final 收口更新）：B 阶段未改冻结 server/cleanup/types.ts，测试全部使用 os.tmpdir() 合成夹具、不触碰真实会话。主控核验后授权 final 收口：Antigravity `brain_orphan` 与 `jetbox_tmp_orphan` 分别经专门导出的 guarded 原语在 engine.cleanupEphemeral 的 commitGate + fresh inspect 内执行；五个适配器旧三态接口与旧兼容类型已删净，服务端不再有任何旧 deleteNative/deleteNativeBatch/deleteProviderSession 依赖；生产绑定的 runCommand/launchResolver 防止裸 PATH 回退。完整全量 npm test、真实宿主 RPC/真实删除不在本轮已跑范围，推 dev 后分流远端主机/发版前必跑。
- 派单 240-J 更新：第 6 条中的同步 20 秒预算/截断参数已随旧同步清理 RPC 删除，后台 `operation-manager.ts` 是调度器唯一调用方；取消或停用后排队目标不启动由 REQ-16 的回归锁定。
- 验证级别：`auto`
- 自动化验证：
  - `server/cleanup/r3-core.test.ts` :: `r3-6 commitGate rechecks isStillAllowed after prewrite await and withdraws intent`
  - `server/cleanup/observer-ledger-232.test.ts` :: `external deletion enqueues a generation through the ledger and persists pending`
  - `server/cleanup/observer-ledger-232.test.ts` :: `a live upsert revokes pending / needs_attention for the same agent id, never purging records`
  - `server/cleanup/observer-ledger-232.test.ts` :: `startup reconciliation revokes records loaded after the first live snapshot (no I/O before load)`
  - `server/cleanup/observer-ledger-232.test.ts` :: `one-shot own-deletion receipt absorbs only this plugin's echo and is cleared on failure`
  - `server/cleanup/observer-ledger-232.test.ts` :: `residual restored/unarchived while the purging intent is being persisted never reaches purge`
  - `server/cleanup/observer-ledger-232.test.ts` :: `gate withdrawal returns the intent to pending when only the synchronous memory verdict turned negative`
  - `server/cleanup/observer-ledger-232.test.ts` :: `archived target restored during/after purge is never deleted from Paseo (DELETE_PASEO gate)`
  - `server/cleanup/observer-ledger-232.test.ts` :: `cancellation during the prewrite await never calls purge and leaves the record pending`
  - `server/state/residual-ledger.test.ts` :: `migrates the v1 queue entry-by-entry behind a byte-exact backup; complete→pending, invalid→needs_attention`
  - `server/state/residual-ledger.test.ts` :: `missing v2 adopts historical v0.2.0 pending_retry entries; provider:'' becomes needs_attention; legacy file untouched`
  - `server/state/residual-ledger.test.ts` :: `corrupt v2 is isolated byte-exact once, an empty v2 is persisted immediately and later restarts do not re-backup`
  - `server/state/residual-ledger.test.ts` :: `write failure rejects transact and leaves committed state + disk unchanged; enqueue intent is retried later`
  - `server/state/residual-ledger.test.ts` :: `unreadable v2 (path occupied by a directory) rejects load without clobbering or guessing`
  - `server/cleanup/service-reconciler-232.test.ts` :: `normal loop: inspect → gate → purge → fresh inspect → Paseo delete; receipt carries ancillary notice`
  - `server/cleanup/service-reconciler-232.test.ts` :: `already-clean native side skips purge yet still goes through the DELETE_PASEO gate`
  - `server/cleanup/service-reconciler-232.test.ts` :: `purge reports success but blocking residue remains → failed, record/Paseo untouched, never counted deleted`
  - `server/cleanup/service-reconciler-232.test.ts` :: `explicit purge refusal with residue → needs_attention receipt, no Paseo delete`
  - `server/cleanup/service-reconciler-232.test.ts` :: `purge throws a transient error but the fresh inspect is clean → clean wins (report is not the conclusion)`
  - `server/cleanup/service-reconciler-232.test.ts` :: `guard refusals (shared / unarchived / vanished) never purge and never delete Paseo`
  - `server/cleanup/service-reconciler-232.test.ts` :: `restored/unarchived while the Paseo delete is about to commit → receipt cancelled, Paseo record kept`
  - `server/cleanup/service-reconciler-232.test.ts` :: `cancellation before any work starts nothing; committed purge still settles`
  - `server/cleanup/service-reconciler-232.test.ts` :: `lists every non-excluded record (pending / purging / needs_attention) with ref/state/reason/locations`
  - `server/cleanup/service-reconciler-232.test.ts` :: `layer 2 also withholds execution: confirming a ref whose native session is now shared never reaches the engine`
  - `server/cleanup/service-reconciler-232.test.ts` :: `dry-run plans only pending rows with their ref/state; purging and needs_attention rows are non-confirmable skips`
  - `server/cleanup/service-reconciler-232.test.ts` :: `rejects old-client confirmations (agentId only / legacy fingerprint only) and missing confirmTargetIds`
  - `server/cleanup/service-reconciler-232.test.ts` :: `confirmResidualRefs is the authoritative target set; results/audit carry ref+receipt; other records stay untouched`
  - `server/cleanup/service-reconciler-232.test.ts` :: `a previewed ref superseded by a newer generation never deletes or removes the new generation`
  - `server/cleanup/service-reconciler-232.test.ts` :: `duplicate refs in one request execute once; ledger-less targets are never invented`
  - `server/cleanup/service-reconciler-232.test.ts` :: `prewrite ledger write failure: zero purge, record stays pending on disk, receipt says persistence`
  - `server/cleanup/service-reconciler-232.test.ts` :: `purge success but residue still present is a retryable failure, never completion; retry after manual clean completes without another purge`
  - `server/cleanup/service-reconciler-232.test.ts` :: `cancel before the gate: zero purge, record stays pending; cancel after commit settles clean`
  - `server/cleanup/service-reconciler-232.test.ts` :: `purge refusal with residue → needs_attention (U) with reason/locations; read-only recheck reopens without purging`
  - `server/cleanup/service-reconciler-232.test.ts` :: `ephemeral purge goes through commitGate + fresh inspect; guard refusal and leftover residue are never 'deleted'`
  - `server/cleanup/service-reconciler-232.test.ts` :: `repair executes ephemeral orphans via the engine receipt, audits category rows, and preview never purges`
  - `server/cleanup/service-reconciler-232.test.ts` :: `startup recovery only inspects purging records: clean → removed; present → pending; unknown → pending/U; zero purge`
  - `server/cleanup/runtime-real-232.test.ts` :: `archived cleanup: real DSH adapter bound to temp home purges the synthetic session, fresh inspect completes, then Paseo delete`
  - `server/cleanup/runtime-real-232.test.ts` :: `observer enqueue → real DSH engine purge → ledger removed; unknown DSH root fails closed to U without purge`
  - `server/cleanup/runtime-real-232.test.ts` :: `derived ephemeral DSH shell + Antigravity brain/jetbox orphans: real executor purges only through engine gate and fresh inspect`
  - `server/service.test.ts` :: `runs independent dsh/claude/no-persistence targets with at most CLEANUP_CONCURRENCY active and returns input order`
  - `server/service.test.ts` :: `Antigravity targets go through the engine batch entry in slices of 25; receipts settle into input slots`
  - `server/service.test.ts` :: `maps engine receipts onto legacy status fields without hiding needs_attention/cancelled/failed`
  - `tests/operation-manager.test.ts` :: `validates the residual confirmation gate at start (no snapshot is created on refusal)`
  - `tests/operation-manager.test.ts` :: `forwards confirmResidualRefs to the repair executor and settles a receipt-bearing row`
  - `tests/operation-manager.test.ts` :: `dispose waits at most OPERATION_DISPOSE_WAIT_MS for committed work; timeout leaves the task truthful, never faked`
  - `server/state/session-observer.test.ts` :: `IRON RULE: snapshots, updates, hooks, pruning and archive transitions perform zero ledger/disk I/O`
  - `server/state/session-observer.test.ts` :: `LAYER 1: a native session shared with another live session never enqueues (aliases share a namespace, other families do not)`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `persistent ledger write failure warns immediately, then at most once per 60s with the suppressed count`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `a successful revoke resets the streak so a later failure warns immediately again`
  - `server/paseo/gateway-projectless.test.ts` :: `repair withholds a residual shared by a PROJECTLESS active agent (layer 2, queue intact)`
  - `server/paseo/gateway-projectless.test.ts` :: `repair refuses an ephemeral hard delete shared by a PROJECTLESS active agent (layer 3)`
  - `server/asc-a2-leak.test.ts` :: `a corrupt queue isolation log never carries the home username`
  - `server/private-redaction-adoption.test.ts` :: `ASC04: a parsed-but-invalid legacy item is preserved as needs_attention; warning and persisted diagnostics never leak its cwd, credentials or e-mail`
  - `server/private-redaction-adoption.test.ts` :: `E2E UI/result exit: a real cleanup provider failure keeps its reason while dropping spaced/apostrophe paths and PGPASSWORD`
  - `server/error-log-sanitization.test.ts` :: `cleanup provider_failed result.error is redacted, never the raw CLI stderr`
  - `server/error-log-sanitization.test.ts` :: `session-observer resurrection dequeue failure logs a sanitized string`
  - `server/error-log-sanitization.test.ts` :: `batch paseo_failed after confirmed native delete is redacted and strictly capped at the settle exit`
  - `server/email-redaction-regression.test.ts` :: `a durable audit entry and persisted residual lastError redact alice@example.com before persisting`

### REQ-14：派单 232 final 收口——旧三态接口删净、Antigravity 对称空壳导出、229-1 母版（`70c3f6ab…`）接入与四条已知边界
- 状态：`active`
- 来源：主控核验 A/B/C 三路产出后的 232 final 授权裁决、C `coordination-needed.txt`、A `adapters-ready.txt`、`artifacts/self-check-204/redesign-229/impl-229-1/IMPLEMENTATION-229-1.md`、`template-ready.txt`；用户显式要求版本保持 `0.7.12`、不发版、不改 main/tag、不安装或重载插件，仅同步母版并推送 `origin/dev`。
- 原始需求：独占仓库完成最后收口。旧三态接口彻底删净且不丢有效回归；`jetbox_tmp_orphan` 与 `deleteBrainOrphanBatch` 对称使用专门导出，不再借道旧适配器分支；同步 229-1 脱敏母版与 560 条向量，绝不删减或弱化任何隐私 `mustNotContain` 断言，文档追加接入记录与四条已知边界；全部门禁、定向测试与真实无头浏览器通过后正常提交并推送 `origin/dev`，完整全量 `npm test` 留待推 dev 后分流远端主机/发版前必跑。
- 验收场景与真实宿主契约：
  1. `deleteJetboxTmpOrphan(sessionId, deps)` 与 `deleteBrainOrphanBatch(ids, deps, hooks)` 均为 Antigravity 正式导出；引擎 `cleanupEphemeral` 的注入执行器只调用这两个专门原语或真实 DSH 新面，仍先过 `commitGate` 再 fresh inspect，绝不调用 `agy` CLI 清 brain/jetbox 无行空壳。
  2. `server/adapters/{antigravity,claude,codex,dsh,opencode}.ts` 不再声明 `deleteNative`/`deleteNativeBatch`；`server/adapters/registry.ts` 不再导出 `deleteProviderSession`；`server/adapters/types.ts` 不再包含旧三态兼容面、旧 `NativeTarget`、`DirectoryIndex`、`DshSessionsIndex`、`claudeProjects`/`dshSessions` 注入；`LifecycleAdapter` 只保留新 inspect/purge 与 observer/registry/reconciler 所需的非破坏性元数据/扫描能力；`OpenCodeVersionProbe` 与新 purge 实际使用的 `isMissingSessionError` 保留。
  3. 全 `server/` 与 `index.server.ts`（含测试、注释、非测试生产源码）对 `deleteNative|deleteNativeBatch|deleteProviderSession|cleanupArchivedAgent|pending-native-cleanup-store` grep 零命中；证据写入 `asc-232/final/grep-legacy.txt`。旧测试退役前迁移的回归全部实跑通过：Antigravity brain/jetbox fail-closed 与 rm handle-retry、brain 根逃逸、override root、共享 SQLite 批与 staleness；Claude sibling rm 失败保留唯一 transcript 锚点再重试；DSH/OpenCode 的 id 形状、root 沙箱红线、ephemeral 扫描；OpenCode --version 探测缓存三例；provider launch resolver（含 Antigravity 真实会话夹具）与 moved/missing cwd 的真实无害子进程启动；registry 归一化。
  4. `server/cleanup/runtime.ts` 经 `getLifecycleAdapter(provider, adapterDependencies)` 绑定依赖；`index.server.ts` 生产注入 `env`、`defaultRunCommand`、`launchResolver`（旧的目录索引注入已删除），只读引擎同样绑定 `env`+`defaultRunCommand`，杜绝裸 PATH/未注入 runner 回退。
  5. 229-1 母版由父目录唯一授权命令 `node scripts/sync-gates.mjs --apply --repos archived-session-cleanup` 同步：`shared/private-text-redaction.ts` SHA-256 `70c3f6abe7fc12ebbf4ea32269afcc7ed1c73404fdad4809de2a7cce48f0ba8f`（76,101 B），`server/__fixtures__/path-redaction-vectors.json` SHA-256 `dcb110af748cc42c63794c2e4fc6e9cf71c2c0580aa26a21a2a2e4971685524d`（560 条 = 旧 487 条 + 73 条 `d229-*`）；`server/local-daemon-connection.ts`、仓库内 `scripts/` 由 sync-gates 模板统一，父目录 `scripts/` 与其他仓未改。
  6. 229-1 语义：e-mail/`@` 默认整段遮蔽且 `redactEmails:false` 不再关闭；闭集分隔符内保留标点，`-`、`.`、通配 `*` 及左侧反引号不作停止符；中文直接粘连随地址整段遮蔽；P2 只放行形如 `[@scope/]name@v?MAJOR.MINOR.PATCH[-prerelease][+build]` 且带 `+build` 或末点标签为全数字/含数字且非 `xn--` 的包坐标；资源名、`clip@2x.mov`、非标准/字母末标签版本默认按邮箱遮蔽；`network` 默认关闭且本仓不声明 per-repo network，显式 network/custom emailPlaceholder 向量只走共享权威 `vector.options` 精确校验，不冒充仓库默认漏斗；仓库显示/日志/RPC 漏斗用本仓占位符并保留全部 mustNotContain 断言；新增共享 parity `expectedOutput` 精确输出与幂等断言。
  7. 脱敏回归测试与文档同步：`path-redaction-vectors.test.ts` 计数/标题 560、fixture integrity、共享 parity 全部 560 条 `mustNotContain/mustContain/expectedOutput/幂等`、path-only 排除 `d213-nonemail-`/`d229-`，display/log/RPC 对适用默认向量逐条脱敏并保留 expected 片段；`email-redaction-regression.test.ts` 与 `fix218a-redaction.test.ts` 旧向量保留隐私断言并把精确期望对齐 229-1（连字符/句点/中文尾/资源乘数/clip@2x.mov 整体遮蔽，允许的 P2 坐标原样）；`private-redaction-adoption`、`rpc-sanitize`、`error-log-sanitization` 等出口全绿。`REQUIREMENTS.md`/`OVERVIEW.md` 追加接入与边界记录。
  8. 最终门禁直跑、不走旧 suite-lock：`npx tsc --noEmit`、`npm run build:check`、`node scripts/check-host-compile.mjs --managed-install`、`npm run check:requirements`、`npm run check:docs`、`npm run check:log-sanitize`、前端契约静态检查脚本、`node scripts/sync-gates.mjs --check --repos archived-session-cleanup` 0 violations；全套定向测试、真实无头渲染验证脚本（真实无头宿主容器）均全绿；证据日志存 `asc-232/final/` 不入 Git。
  9. 交付：`git status` 干净无临时文件，版本号仍 `0.7.12`；正常提交（无 `--no-verify`）推送 `origin/dev`，`git ls-remote origin refs/heads/dev` 回读与本地 HEAD 一致；不发版、不改 main/tag、不安装或重载插件。
- 四条已知边界（229-1 评审明确本轮不扩改，旧新版均漏；不得把新母版当作覆盖这四类的证明，若后续批准扩展应另开派单并同步测试/文档）：
  1. `alice%40example.com`（百分号编码的本地部）不保证识别/遮蔽；
  2. 全角 `＠` 分隔的地址不保证识别/遮蔽；
  3. `alice(comment)@example.com`（RFC 5322 CFWS 注释形式）不保证识别/遮蔽；
  4. `alice@10.0.0`（非点分四段且非标准版本域的尾标签）不保证识别/遮蔽。
- 其他如实记录：U8 仅空白分隔的 `@`（`alice @example.com`、`alice@ example.com`）不覆盖；中文正文直接粘在地址左右且无闭集标点时随地址一起遮蔽（评审接受并向量锁定）；冒号是闭集分隔符，SCP remote 的隐私由专用结构化格式化器负责。以上口径与 229-1 母版/报告一致。
- 派单 240-J 文档更正：REQ-14 记录的是 232 final 当时落地的 229-1 母版字节版本（`70c3f6ab…`）；此后 v0.7.14 已同步 R76 终审母版 `8d87cd82…`（仍为 560 条向量 `dcb110af…`）取代之，当前母版哈希以顶栏「最后更新」与 OVERVIEW v0.7.14 R76 条目为准。
- 验证级别：`auto`
- 自动化验证：
  - `server/path-redaction-vectors.test.ts` :: `the copied fixture carries all 560 shared vectors`
  - `server/email-redaction-regression.test.ts` :: `229-1 U2/P2: asset multipliers and clip@2x.mov mask whole by default; package coordinates with numeric final labels stay readable`
  - `server/email-redaction-regression.test.ts` :: `EMAIL-01 (215-A): sentence-final/dash/ellipsis/Markdown/CJK-adjacent and long-label addresses are fully masked by every shared funnel`
  - `server/fix218a-redaction.test.ts` :: `229-1 display, display-error, log, audit and RPC diagnostic funnels mask quoted-@, domain-literal, Chinese tail, .mov and clip@2x.mov exactly`
  - `server/rpc-sanitize.test.ts` :: `229-5 redacts reason at the top level and nested in receipts, repair rows and residual audit rows; machine tokens stay intact`
  - `server/rpc-sanitize.test.ts` :: `index.server.ts has no bare server.handle and wraps all seven RPCs (240-J removed the legacy synchronous cleanup RPC)`
  - `server/adapters/antigravity.test.ts` :: `brain repair refuses when recent activity appeared`
  - `server/adapters/antigravity.test.ts` :: `jetbox repair refuses a fresh file and reports missing when gone`
  - `server/adapters/claude.test.ts` :: `ASC-Z2-04 (218-A): sibling rm failure keeps the unique transcript anchor so the retry finds it and cleans sibling + byproducts + transcript`
  - `server/adapters/provider-launch-integration.test.ts` :: `resolves agy through the provider id and prepends the launch prefix`
  - `server/adapters/opencode.test.ts` :: `one successful probe serves a whole batch: two purges, one --version`
  - `server/provider-delete-cwd.test.ts` :: `preserves an existing project directory`

### REQ-15：派单 243-R86 独立审查修复——预写 await 后共享复查、Antigravity zero_step_conversation 正式生命周期清理、层 2 显式 skipped 结果与运行期脱敏/真实守卫回归
- 状态：`active`
- 来源：`artifacts/self-check-204/redesign-229/review-r86-diff.md`（对 `a1d9b71..269c9e6` 的独立只读审查：1 项必修 + 1 项修复引入 + 3 项建议）；主控/用户派单 `243-R86`。
- 原始需求：一轮集中先红后绿修净两项阻断（commitGate 预写 await 后漏复查同原生会话新共享者；Antigravity zero_step_conversation 空壳在 createEphemeralExecutor 漏接），并顺手修净低风险建议：层 2 受保护 ref 不再静默吞掉、补真实 runtime 守卫负向与账本运行期脱敏回归、清理过期的批量加速注释与需求措辞。暂不触碰共享脱敏母版，版本保持 `0.7.12`，不发版、不安装重载插件；正常提交并推送 `origin/dev`。
- 验收场景与真实宿主契约：
  1. **必修-1 预写共享复查**：`server/state/session-observer.ts` 的 `isStillAllowed` residual 分支 owner 不在索引时，若目标携带 provider/nativeSessionId 必须调用 `isNativeSessionShared(provider, nativeSessionId, agentId)`，archived 分支在仍为归档态时同样复查共享；`server/cleanup/runtime.ts` 的 `deps.isStillAllowed` residual 显式复查后返回共享判定，archived 从归档记录提取原生 id 并复查，ephemeral 原有全索引共享复查保持。新 live 记录（不同 agentId，同原生会话含 DSH `session-` 别名）在 `beginAttempts` 落盘 await 期间进入 observer 时，commitGate 必须拒绝提交：`adapter.purge` 0 次、receipt `skipped/not_allowed`、nativeClean/providerDeleted/paseoDeleted 均 false、账本在内存与磁盘都回到 `pending`/activeAttemptId null（绝不回滚成伪删除或误删共享原生会话）。归档目标在真实异步 guard 返回后、同步 commitGate 前出现新共享者同样零 purge/零 Paseo 删除并返回 `skipped/not_allowed`。
  2. **修复引入-1 zero-step 清理**：`runtime.createEphemeralExecutor` 对 `provider:"antigravity", reason:"zero_step_conversation"` 的 inspect 与 purge 均复用 `getLifecycleAdapter("antigravity", adapterDependencies)` 的正式新生命周期面：inspect 仅只读；present 时额外经 `probeAntigravityZeroStepConversation` 只读核对 `conversation_summaries.step_count === 0` 才允许作为空壳继续；purge 在调用正式 `lifecycle.purge` 前再次只读核对正式 inspect=present 且零步签名仍成立，只走官方 `agy conversations clean --yes <uuid>`（经绑定 runCommand/launchResolver），绝不降级为本地 rm，不在 runtime 内绕过 engine.commitGate/fresh inspect。正常多步会话（step_count>0）不被扫描列为 zero_step；即使直接伪造 zero_step 目标也返回 needs_attention、reason 指出 zero-step 签名已变化、零 CLI、原生文件与数据库行保留。
  3. **建议-1 层 2 显式跳过**：reconciler 执行 `confirmedRefs` 时若 owner 已 live 或原生会话与任一 live 记录共享（含 projectless），仍绝不调用 engine、保持账本 pending；但每个受保护 ref 必须产出明确 `skipped` RepairResult（含 ref、state、reason=`resurrected` 或 `provider_shared`、中性中文说明 error），并 appendDeletionAuditEntry 写 `source:"consistency_repair", status:"skipped", verdict:"skipped", recordId, generation, provider, nativeSessionId`，同时推进 processed/skipped 计数，确保调用方不会把空结果误报为全部修复完成。客户端完成提示同步把非 stale 且非需处理的 skipped 结果行计入 info 提示：全为跳过时显示「N 项已跳过，未执行不可逆操作，请查看原因」，混合已修复+跳过时同时报告两者，不再落入绿色「修复完成」成功分支；新增客户端交互回归。纯干跑排除逻辑不变。
  4. **建议-2 真实守卫与账本运行期脱敏回归**：直接测试真实 `createResidualGuard`/`createLiveArchivedGuard`（非注入假 guard）：owner 复活 resurrected、family canonical 别名共享 provider_shared、跨 family 同 raw id 不共享、实时列表失败 failed/live_list_unavailable、归档未归档 not_archived、消失 not_found、refresh 异常/列表异常 failed/fail_closed、共享 provider_shared（purge 与 paseoDelete 两阶段）、身份漂移 stale、正常归档无共享 ok。`residual-ledger.test.ts` 新增真实账本落盘：enqueue.lastError 的 token/邮箱、recordFailure.lastError 的 api_key/PGPASSWORD、markNeedsAttention.reason 的 Bearer/邮箱/绝对路径与 residues[].location 的绝对路径带 token 全部在 committed、磁盘原始 JSON 与重开加载后不含秘密原值，保留 `<REDACTED>`/`<EMAIL>`/`〔路径已脱敏〕` 占位；不修改共享母版与向量。
  5. **建议-3 如实措辞**：Antigravity 旧批量加速注释、service 的 Antigravity slice 注释、REQUIREMENTS 的旧批量/回退/zero-step 条款更新为逐目标独立 inspect/guard/commitGate/purge/fresh inspect；明确 25 项只是调度分组，生产不再合并 CLI、brain 批只对多 id 直接调用者保留共享 SQLite/并发优化，REQ-01/06 当前状态与 OVERVIEW 同步。
  6. **先红后绿与最终门禁**：新增回归在旧生产代码上实跑 5 处红（residual 预写共享、archived 预写共享、zero-step 官方清理、层 2 两处静默 []），修复后全绿；红/绿日志落 `asc-232/r86-fix/`（不入 Git）。末次改动后直跑 `npx --no-install tsc --noEmit --pretty false`、`npm run build:check`、`node scripts/check-host-compile.mjs --managed-install`、`npm run check:requirements`、`npm run check:docs`、`npm run check:log-sanitize`、前端契约静态检查脚本、受影响 Vitest 与真实无头渲染验证脚本；不执行 `sync-gates --apply`。旧三态禁用词 grep `server/` + `index.server.ts` 仍 0 matches；工作树干净、版本 0.7.12；正常提交无 `--no-verify` 推送 `origin/dev` 并 ls-remote 回读一致。完整 `npm test`/真实宿主/发版前检查仍按主控分流。
  7. **R2 [必修-2] ephemeral 审计 notice 持久化**：`reconciler.auditEphemeral` 把 `receipt?.notice` 原样展开进持久审计行（与既有 attemptId/residues/verdict 并存），严格遵守设计 I10：删除成功但仍有 ancillary 时回执与审计必须同时带 `deleted_with_ancillary_residue`。回归用真实 Antigravity 临时根构造 `step_count=0` 会话 + 存活 `brain/<uuid>/` 与 `annotations/<uuid>.pbtxt`，经真实扫描/构造回执/确认执行/官方 CLI 模拟/正式 fresh inspect（clean 且带 ancillary）后，从默认 `appendDeletionAuditEntry` 实际落盘的 `PASEO_HOME/plugin-data/archived-session-cleanup/audit-log.jsonl` 读取审计行：必须含与 receipt 相同的 notice（code、固定 message/hint、categories=`antigravity.brain`,`antigravity.annotations`、residues 相对位置），status=deleted、verdict=deleted、error=null；notice 位置仅为适配器相对脱敏标签，持久行不得出现沙箱绝对根、原生目录绝对路径或附属文件正文。旧生产代码（`464d213`）缺 notice 必红，补传后必绿。
- 验证级别：`auto`
- 自动化验证：
  - `server/cleanup/r86-blocking-regressions.test.ts` :: `[必修-1] residual shared by another live agent arriving during beginAttempts prewrite is refused after the await; purge stays at zero and the intent returns to pending`
  - `server/cleanup/r86-blocking-regressions.test.ts` :: `[必修-1 archived] archived target gets a new live sharer in observer memory after the async guard but before commitGate; DELETE/PURGE stays at zero`
  - `server/cleanup/r86-blocking-regressions.test.ts` :: `[修复引入-1] zero_step_conversation: real scan → preview → confirmed repair calls official agy clean only for the zero-step orphan, fresh inspect is clean, and a normal multi-step conversation is never deleted even if forged as zero-step`
  - `server/cleanup/runtime-guards-r86.test.ts` :: `allows only an absent owner with no live sharer; refuses resurrection, provider-family alias sharing, cross-family same-id non-sharing, and fails closed when the live list is unavailable`
  - `server/cleanup/runtime-guards-r86.test.ts` :: `allows the normal archived-unshared case and refuses unarchive, vanish, refresh/list failures, canonical sharing and identity drift`
  - `server/state/residual-ledger.test.ts` :: `R86 runtime ledger redaction: enqueue lastError, recordFailure lastError and markNeedsAttention reason/residue location are sanitized in memory and on disk`
  - `server/cleanup/service-reconciler-232.test.ts` :: `layer 2 also withholds execution: confirming a ref whose native session is now shared never reaches the engine, but yields an audited skipped row and advances progress`
  - `server/paseo/gateway-projectless.test.ts` :: `repair withholds a residual shared by a PROJECTLESS active agent (layer 2, queue intact)`
  - `client/cleanup-screen.test.tsx` :: `243-R86 suggestion-1: a confirmed residual protected by layer 2 is shown as an explicit skipped row and never produces the green completion message`
   - `server/cleanup/r86-blocking-regressions.test.ts` :: `R2 [必修-2] zero_step cleanup with surviving ancillary residue persists the same deleted_with_ancillary_residue notice in audit-log.jsonl (categories + relative sanitized locations), not only in the receipt`

### REQ-16：派单 240-J（R102）旧同步清理接口退役与后台排队取消确认
- 状态：`active`
- 来源：派单 240-J（R102，`artifacts/self-check-240/240-J-asc-legacy-rpc.md`）与公共约束 `common.md`；方案已定，因涉及不可逆清理流程须仔细确认全部调用方。
- 原始需求：查清旧同步清理接口 `archived-cleanup.cleanup` / `cleanupArchivedSessions` 的全部调用方（本仓客户端、测试、其他插件仓、文档）；没有真实调用方就删除旧接口及只为它服务的代码，共用逻辑保留；仅被测试使用不算调用方，把仍有价值的行为断言迁到后台方式并列出迁移对照，不得直接丢弃；若仍有真实调用方则停手回报。确认后台方式没有同类问题：取消或停用插件后，排队任务不再启动。更正 `REQUIREMENTS.md:4`、`OVERVIEW.md:31` 中过期的版本与母版描述。只在 `archived-session-cleanup` 的 `dev` 本地提交，不推送、不发版。
- 验收场景与真实宿主契约：
  1. 调用方核查（2026-12-25）：本仓客户端只用 `archived-cleanup.list`、`archived-cleanup.op.start/status/cancel`、`archived-cleanup.residual.recheck`；`shared/contracts.test.ts`、`server/rpc-sanitize.test.ts`、`server/email-redaction-regression.test.ts` 对旧契约/返回形状的引用为测试专用；`paseo-plugins-repos` 其余插件仓、`paseo-island`、`docs`、`scripts`、`packages`、`automation` 与工作区入口文档均无 `archived-cleanup.cleanup` / `cleanupArchivedSessions` 的真实调用，只有本仓文档的描述性提及。结论：无真实调用方，按方案删除。
  2. 契约与注册：`shared/contracts.ts` 不再导出 `cleanupArchivedSessions` RPC，`index.server.ts` 不再 import/注册 `archived-cleanup.cleanup`；保留的七个 RPC 全部经 `handleSanitized`；`server/service.ts` 的 `cleanupArchivedSessions` 调度函数、`cleanupResultFromReceipt`、`index.server.ts` 的 `appendCleanupResultAudit`/`taskEngine` 等共用逻辑保留，后台 `server/operation-manager.ts` 是清理调度唯一调用方。
  3. 专属代码删除：`DEFAULT_CLEANUP_BUDGET_MS`、`budgetMs`/`now` 依赖、20 秒墙钟预算判断、`truncatedAt`/`remainingIds`/`truncated` 输出以及 `client/batch.ts` 的 `callInBatches`/`BatchResponse`（只为旧同步清理截断语义服务）删除；`MAX_BATCH_SIZE` 仍用于同步 consistency-repair RPC 与 `submitInBatches`，`MAX_OPERATION_TARGETS` 仍约束 `op.start` cleanup。
  4. 断言迁移对照：`contracts.test.ts` 旧同步 cleanup 的截断输出与 200/201/空输入断言中，输入上限价值已由既有 `op.start` cleanup 的 `MAX_OPERATION_TARGETS` 2000 上限与空列表拒绝断言覆盖，240-J 新断言旧 cleanup RPC 与旧 unarchive 均不在契约；`rpc-sanitize.test.ts` 与 `email-redaction-regression.test.ts` 把“返回诊断 error 脱敏、功能字段保留”的处理器断言从旧 cleanup RPC 迁到 `getOperationStatusRpc` 的 `operation.cleanupResults` 快照；`server/cleanup/service-reconciler-232.test.ts` 的 20 秒预算截断用例迁移为真实引擎串行通道在项间取消后不再启动后续项并保留输入顺序；`tests/operation-manager.test.ts` 旧有 cancel/dispose 回归保留并新增 dsh 并发池满时 cancel 与 dispose 两例；`client/batch.test.ts` 保留 `submitInBatches` 的同步修复 RPC 断言，删除只测已退役 `callInBatches` 的截断用例（剩余项语义改由后台快照断言）。
  5. 后台排队确认：6 个 dsh 目标共享并发池 4；`cancel` 或 `dispose`（插件停用入口）触发 abort 后，仅已获名额的 a1..a4 进入引擎并如实结算，等待名额的 a5/a6 被唤醒后只观察 abort 即返回、零引擎调用，`engine.cleanupArchived` 恰 4 次；snapshot 状态为 `cancelled`，`cleanupResults` 仅含已结算四项，`agentIds` 保留完整六项供客户端推导剩余；dispose 等待在飞工作结算后返回，此后 `start` 抛「插件已停止」。两例在未改旧代码上即通过，证明后台路径原本无同类缺陷，作为防回归断言保留。
  6. 文档：`REQUIREMENTS.md:4` 顶栏最后更新改为 `2026-12-25` 并写明当前基线 `0.7.14`、R76 终审母版 `8d87cd82…`（560 条向量 `dcb110af…`），此前开发期记录明确标注版本号与母版为当时状态；`OVERVIEW.md:31` 当前母版更正为 `8d87cd82…`（取代 232 final 当时落地的 229-1 字节版 `70c3f6ab…`），并同步清理接口现时态说明、RPC 数量 7、`### Unreleased（dev）` 记录与共享母版零改动声明。
  7. 验收证据：旧代码红基线 `artifacts/self-check-240/evidence/asc240-j-red-baseline.log`（新断言 2 失败：旧 RPC 仍在契约、结构锁期望 7 实为 8；同跑 88 通过含 operation-manager 10 例）；实现后定向 9 文件 148/148 绿与 typecheck 通过；全部门禁通过，经统一测试调度器完整 `npm test` 通过；工作树只含本单范围，报告/证据不入 Git，`dev` 本地提交带 `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`，不推送、不发版、不触碰线上插件、共享母版/向量/模板脚本及其他仓库。
- 验证级别：`auto`
- 自动化验证：
  - `shared/contracts.test.ts` :: `the legacy cleanupArchivedSessions RPC and the retired unarchive RPC are absent from the contract`
  - `shared/contracts.test.ts` :: `op.start caps cleanup agentIds and repair confirmTargetIds at MAX_OPERATION_TARGETS`
  - `server/rpc-sanitize.test.ts` :: `index.server.ts has no bare server.handle and wraps all seven RPCs (240-J removed the legacy synchronous cleanup RPC)`
  - `server/rpc-sanitize.test.ts` :: `a returned marker in diagnostic fields is redacted; functional fields survive`
  - `server/email-redaction-regression.test.ts` :: `the sanitized RPC registration boundary masks alice@example.com on thrown errors and returned diagnostic fields`
  - `server/cleanup/service-reconciler-232.test.ts` :: `cancellation between serial items stops starting new ones; results keep input order`
  - `server/cleanup/service-reconciler-232.test.ts` :: `cancellation before any work starts nothing; committed purge still settles`
  - `tests/operation-manager.test.ts` :: `240-J cancel while the dsh concurrency pool is full: queued targets never reach the engine and the snapshot keeps the remainder`
  - `tests/operation-manager.test.ts` :: `240-J plugin deactivation (dispose) aborts queued dsh targets: only the admitted four ever start`
  - `client/batch.test.ts` :: `submits serial bounded batches and aggregates results in order`

## 非目标与显式取舍

- 不恢复（unarchive）已归档会话：v0.6.0 起按用户决定移除恢复流程，Paseo 核心负责 unarchiving（OVERVIEW.md 批注 5）。
- 不删除工作目录：清理只删 provider 原生会话数据与 Paseo 记录，工作目录永不删除（OVERVIEW.md「Working directories are never deleted」）。
- 退役/未知 provider 报 unsupported 并保留：Devin adapter 已于 2026-12-16 移除；不做无硬删除能力 provider 的原生删除。
- DSH rc.3 可选 SQLite 会话后端（sessions/.segments/sessions.sqlite）存在时生命周期 purge fail-closed 拒绝、扫描暂缓并带 warning，不猜测删除（CL-F5）。

## 需求变更记录

- `2026-12-25`（派单 240-J / R102，基线 dev `44b1f31` / v0.7.14，仅 `archived-session-cleanup` dev 本地提交，不推送、不发版、不改版本号）：旧同步清理接口 `archived-cleanup.cleanup` 无真实调用方，删除 `shared/contracts.ts` 契约与 `index.server.ts` 注册处理器，以及只为它服务的 20 秒预算/`truncated`/`remainingIds`/`budgetMs`/`now`/`DEFAULT_CLEANUP_BUDGET_MS` 与 `client/batch.ts` 的 `callInBatches`；保留 `cleanupArchivedSessions` 调度服务、RecordEngine、后台 `op.*` 单飞操作与同步修复 RPC 能力。旧代码红基线 2 failed / 88 passed（旧契约仍在、结构锁 8≠7），新增的后台 cancel/dispose 排队任务不启动用例在旧代码上已绿；实现后定向 9 文件 148/148 绿、typecheck 通过，全部门禁与调度器完整 `npm test` 结果见 `artifacts/self-check-240/report-240-J.md`。同步更正 REQUIREMENTS 顶栏与 OVERVIEW.md:31 的当前版本/母版描述，新增 REQ-16 与迁移对照。

- `2026-12-24`（派单 228-B 阶段二，基线 dev `957edee` / v0.7.12，普通提交并推送 `origin dev`，不改版本号/main/tag、不发版/不重载插件）：经 `node scripts/sync-gates.mjs --apply --repos archived-session-cleanup,ctrl-click-explorer,paseo-mobile-file-open` 精准同步 228-M 定稿母版 `shared/private-text-redaction.ts`（`13a1fb26…`，PEM 私钥整块脱敏/未闭合 fail-closed）、`server/local-daemon-connection.ts`（`c779a7e2…`，ASC-2 SDK logger 默认 `pathMode:"all"`）与 `server/__fixtures__/path-redaction-vectors.json`（`a494b1f3…`，487 条，新增 12 条 `d228m-*`）。新增 `server/fix228b-stage2-redaction.test.ts` 4 条：合成假 RSA PEM 经 display/display-error/log/直接 redactAndCapLog 整块单占位 `<REDACTED>`、幂等零残片；截断未闭合 OPENSSH fail-closed 且非 PEM 诊断保留；SDK logger 对 `/etc`、`/opt`、`C:\\ProgramData`、自定义盘符 `D:\\CorpSecrets`、UNC `\\\\fileserver\\finance` 全部隐藏为 `[路径已隐藏]`、主目录为 `~`、SDK 内 PEM 整块 `<REDACTED>`，直接 `redactAndCapLog` 旧 diagnostics-only 契约保留。`server/path-redaction-vectors.test.ts` 旧计数/标题按新契约更新为 487、`NON_PATH_VECTOR` 增列 `d228m-`（PEM 为凭据非纯路径；仍由共享 parity/display/log/RPC 全量覆盖），原 3 处绑定名同步；旧计数/路径子集断言在同步后新母版上先红（count 475≠487 + d228m 被误跑 path-only）→ 更新后 2513/2513 及定向合计 2552/2552 绿。按派单本轮只跑 typecheck/build:check/check-requirements/check-docs/check-log-sanitize/sync check 与受影响定向测试；全量 `npm test` 明确留待派单 229 整体重写后、发版前必跑，本轮未跑。同步 OVERVIEW Unreleased 与本文件 REQ-12/最后更新；证据 `artifacts/self-check-204/fix-228b/stage2/`（不入 Git）。

- `2026-12-24`（派单 228-B 阶段一，基线 dev `957edee` / v0.7.12，仅改工作树，不提交/不推送/不发版/不改版本号/main/tag/母版与向量夹具）：**ASC-1（必修，先红后绿）** `server/adapters/opencode.ts` CLI `isMissingSessionError` 不再直接 `return "missing"`，与成功路径统一走只读 DB 行证明（missing 声称下仍有行专门抛 `still present`，绝不返回 missing）→ storage 残留清理 → 清净后才返回 `missing`/`deleted`；storage 清理内将 `part/<msgId>` 改为先删、`message/<sid>` 索引最后删以支持中途失败后的重试续清。横扫并加固：`server/adapters/registry.ts` 删除 `deleteProviderSession` 泛化 catch-to-missing，`server/adapters/dsh.ts` 删除 try 内自由文本 missing 改写，均只让适配器显式结果表示最终缺失、抛出错误原样传播；Codex/Antigravity（仅 CLI 自身数据）与 Claude（真实磁盘枚举、锚点最后删）确认无同类问题。新增 `server/adapters/fix228b-asc-opencode-retry.test.ts` 6 条真实 SQLite/真实 adapter/真实 cleanupArchivedAgent 回归（含 junction 障碍两轮重试、DB 行仍存在、missing+成功清理、DB 不可验证、part 中途失败续清、registry 自由文本反例）：旧代码首轮 5 条 5 失败（提前返回 missing 导致 Paseo 记录被删/残留保留等）→ 修后 6/6 全绿；相关既有 7 文件 172 通过/1 平台跳过。同步 OVERVIEW Unreleased 与本档案 REQ-11/最后更新；证据 `artifacts/self-check-204/fix-228b/asc/`（不入 Git）。

- `2026-12-24`（派单 224-B 阶段二，基线 dev `7f3de4e` + 阶段一未提交改动 / v0.7.12，仅推 `origin dev`，不发版、不改版本号/main/tag）：① 边界微调 `server/state/warning-throttle.ts` 去掉 `intervalMs > 0` 门控改 `nowMs - existing.lastEmittedAt >= intervalMs`，`fix224b-asc-warning-throttle.test.ts` 补 `intervalMs:0` 同毫秒连续失败逐条告警断言（旧代码 1 failed/4 passed 红 → 修后 5/5 绿）。② 经精准 `sync-gates.mjs --apply --repos archived-session-cleanup,ctrl-click-explorer,paseo-mobile-file-open` 同步 224-M 定稿母版 `shared/private-text-redaction.ts`（SHA-256 `615c3d…`）与 `server/__fixtures__/path-redaction-vectors.json`（SHA-256 `728c35…`，475 条）；`server/path-redaction-vectors.test.ts` 的 `EXPECTED_VECTORS`/标题更新 475、`NON_PATH_VECTOR` 增列 `d224-`（31 条 224-M 专属邮箱/IDN/版本前缀向量由共享权威及展示/日志/审计/RPC 漏斗全量验收）；更新后 `path-redaction-vectors` 2453/2453 绿。③ 同步更新本文件 REQ-10 与变更记录、顶栏摘要及 `OVERVIEW.md` Unreleased；证据 `artifacts/self-check-204/fix-224b/archived-session-cleanup/stage2-*.log`（不入 Git）。
- `2026-12-24`（派单 224-B 阶段一，基线 dev `7f3de4e` / v0.7.12，仅改工作树，不提交/不推送/不发版/不改版本号）：**ASC-01（先红后绿）** 新增 `server/cancellation-gate.ts` 共用取消闸门，`service.ts` 原闸门改为组合共用实现，`reconciler.ts` 全部 8 处只读复核 await 经 `recheck`（残留/deleteAndAudit 内层/非批量外层/brain 批前/CLI 分片批前/两个归档读取）；旧代码新回归 8 红（取消落在 guard await 仍调用 deleteNative/archiveAgent 并写 repaired/deleted）→ 修后 18/18 新回归绿、227/227 既有定向回归绿。**ASC-02（先红后绿）** `shared/contracts.ts` `residualGenerationSchema` 的 `provider/detectedAt` 放宽为 `z.string()`；真实旧账本迁移条目经 RPC 输出/输入与 `operationSnapshotSchema` 解析、空 provider 保留且不误删；旧代码 3 红 → 修后绿。**ASC-03（先红后绿）** 新增 `server/state/warning-throttle.ts`（60s、LRU 64 键），`session-observer.ts` 失败告警经节流带 `[throttled: N suppressed, total M]`，成功/换代重置；旧代码 9 次失败打 9 条、有界用例 2485 条 → 修后首条+两心跳共 3 条且键表有界。证据 `artifacts/self-check-204/fix-224b/archived-session-cleanup/`（不入 Git）。
- `2026-12-24`（派单 220-A 阶段二，基线 dev `955025c` / v0.7.12，仅推 `origin dev`、不发版、不改版本号）：经 `sync-gates --apply --repos archived-session-cleanup` 同步 220-M 共享母版 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 `server/__fixtures__/path-redaction-vectors.json`（SHA-256 `a711ddcb…`，444 条）；`server/path-redaction-vectors.test.ts` 当前计数与标题更新 444、`NON_PATH_VECTOR` 增列 `d220m-`；`server/fix218a-redaction.test.ts` 补 220-M 组经显示/显示错误/日志/审计/RPC 五出口验证五类输入精确输出与幂等。旧 217-M 副本先红，同步后 `fix218a-redaction` 3/3、`path-redaction-vectors` 2301/2301 绿；历史 218-A 的 353 记录保留。新增 REQ-09 与绑定、`OVERVIEW.md` Unreleased 同步；证据 `artifacts/self-check-204/fix-220a/stage2/`（不入 Git）。


- `2026-12-24`（派单 220-A 阶段一，基线 dev `955025c` / v0.7.12，仅改工作树不提交/不推送、不发版、不改版本号）：**ASC-Z2-02-R1** `server/service.ts` 新增 `cancellationGate`（`isCancelled` + `recheck`，await 前后复核 signal，返回 cancelled/refused/ok）；主循环分派前、无持久化并发任务、Claude/DSH 并发任务、Antigravity 分片批前复核、批量未结算逐项回退 5 处 `recheckLiveBeforeDelete` 全部改经闸门，批前/回退/分发门控统一使用 isCancelled；已由 deleteNativeBatch 结算目标仍完成 Paseo 删除与审计。新增 `server/service-cancel-gate.test.ts` 6 条覆盖 Claude/DSH/external CLI/Antigravity 非批量/批量/逐项回退取消后新删除调用为 0，并在 `server/service-batch-fallback-guard.test.ts` 新增真实磁盘+SQLite 最坏时序②（批量未结算→回退复核 await 中取消→逐项 deleteNative 0、仅失败批量 CLI 1 次、原生文件/摘要行/Paseo 记录保留）；旧代码 6 红→修后 16/16 绿。**ASC-Z2-05-R1** 重写 `OVERVIEW.md` 218-A Unreleased 条目，恢复 residualGenerations/remove/setError/file-history/tasks/artifacts 原文并补 `### v0.7.12` 前空行；四仓 Markdown 字节扫描 31 文件 0 违规（游离 CR 0、非 LF/TAB C0 0，既有 CRLF 成对保留）。REQ-08 与绑定、`OVERVIEW.md` Unreleased 220-A 条目同步；证据 `artifacts/self-check-204/fix-220a/archived-session-cleanup/` 与 `artifacts/self-check-204/fix-220a/red-markdown-byte-scan.log`（不入 Git）。


- `2026-12-24`（派单 218-A / 阶段二终轮收敛根治，基线 dev `9549569` / v0.7.12，只推 dev、不发版、不改版本号、不打 tag、不安装/重载线上插件）：① **217-M 母版同步** `sync-gates --apply --repos archived-session-cleanup` 同步 `shared/private-text-redaction.ts` 与 353 条向量；新增 `server/fix218a-redaction.test.ts` 覆盖连字符后缀、ASCII+IDN 域、CJK 紧邻、atext 与引号本地部经显示/错误/日志/审计/RPC 脱敏漏斗整封遮蔽、幂等、零残片且资产/版本号可读；`server/path-redaction-vectors.test.ts` 计数与标题更新 353，`NON_PATH_VECTOR` 增加 `d217-`（61 条仅邮箱向量仍由共享权威/显示/日志/RPC 漏斗逐条验收）。② **ASC-Z2-01（必修）** `shared/contracts.ts` 新增 `residualGenerationSchema`/预览输出 `residualGenerations`/确认输入 `confirmResidualGenerations`；`server/operation-manager.ts` 透传；`server/audit/reconciler.ts` 导出 `RESIDUAL_GENERATION_CHANGED_ERROR`/`isSameResidualGeneration`，残留删除逐项绑定确认指纹、快照与当前 `pendingStore.get` 代次，live guard await 后再次复核 token/字段，换代即 skipped/resume-preview 且不删除；`setError` 两处传捕获条目；`PendingNativeCleanupStore.setError(agentId,lastError,expected?)` 代次条件写入；`client/audit-section.tsx`/`client/cleanup-screen.tsx` 预览后确认回传指纹。新增 `server/audit/fix218a-asc-z2-01-generation-binding.test.ts` 4 条对抗回归：旧代码红（B 被误删/误出队/误写 lastError），修复后绿。③ **ASC-Z2-02** `server/service.ts` 复核 await 后/循环后/批量删除前复查取消信号；`server/service.test.ts` 最坏时序回归旧代码 `deleteNativeBatch` 被调 1 次红 → 修复后 0 次绿。④ **ASC-Z2-03** `client/cleanup-screen.tsx` host generation 隔离与状态重置/探针显式清空；`client/cleanup-screen.test.tsx` 切 host 旧 running→新 null/终态两条回归旧代码红 → 修复后绿。⑤ **ASC-Z2-04** `server/adapters/claude.ts` 先删并校验 sibling/file-history/tasks、最后删唯一 transcript 锚点；`server/adapters/claude.test.ts` sibling 首次失败→重试完整清理回归旧代码红（transcript 已丢）→ 修复后绿。⑥ **ASC-Z2-05** 本文件/OVERVIEW 文档补齐。证据日志 `artifacts/self-check-204/fix-218a/red-218a-asc-z2-01..04.log`（8 项旧代码红）及全套门禁日志；REQ-07 与绑定入档。

- `2026-12-24`（派单 215-A / 阶段二收敛根治，基线 dev `1b859ec` / v0.7.12，只推 dev、不发版、不改版本号、不打 tag、不安装/重载线上插件）：① **EMAIL-01** `sync-gates --apply` 同步 213-M 母版 `shared/private-text-redaction.ts` 与 292 条向量；`server/email-redaction-regression.test.ts` 新增句末 `.`/`-`/省略点/Markdown/反引号/中文紧邻/长本地部/长域名标签/数字域邮箱与 500 截断边界、资产版本号不误伤回归，旧共享件上 3/3 红（`artifacts/self-check-204/fix-215a/14-asc-email01-red-old-shared.log`），同步后 6/6 绿（`16-asc-email01-green.log`）；`server/path-redaction-vectors.test.ts` 向量计数同步 292。② **Z2-211-03（必修）** `PendingNativeCleanupStore` 新增不可序列化代次令牌与 `isSamePendingCleanupGeneration`，`remove(agentId, expected?)` 在 store 串行队列内原子比对代次（`setError` 保代、任何实际 `add` 换新代）；observer 复活出队改按代次捕获与去重（`queuedDequeues`/`failedDequeues` 均按代），新代次到达时旧任务静默 no-op；reconciler 残留撤销与成功出队均传捕获的 `entry`。对抗测试：迟到复活任务遇第二次外部删除写入的新代次不吞（observer 真实队列）、守卫读取期间新入队不被旧撤销删除、`deleteNative` 在途新入队不被成功出队删除、store 旧令牌不能删新代次而同代 `setError` 后可删；旧代码 4 条全红（`10-asc-red-baseline.log`），修复后定向 111/111 绿（`13-asc-green-targeted.log`）。③ **Z2-211-04** `remove` 失败回滚从合并后内存出发仅恢复被移除条目与先前/合并代次，保留 `attemptRecoveryLocked` 并入的磁盘独有条目；带 `[victim, hand-repaired]` + 内存 `newcomer` 的恢复合并失败/重试回归旧码红、修复绿，磁盘独有条目不再被下次写盘抹掉。④ **Z2-211-05** `cross-host-reclaim.ts` 每批以 `HostOutcomeReporter` 去重上报主机/目录级 warnings 与 hostsSkipped：共享漏斗脱敏后 `logger.warn` 结构化行 + `appendAudit` 写 `category:"crossHostReclaimHost"`、`source:"cross_host_reclaim"` 审计（warning `failed`/skip `skipped`），多父合并只记一次，主机级失败与被跳过的离线/停用主机不再静默；旧代码 3 条新回归红、修复绿。⑤ **Z2-211-07** `server/paseo/gateway.ts` 模块契约注释底线由 `>=0.22.0` 更新为 `>=0.22.4`（注明沿革）。全部证据日志在 `artifacts/self-check-204/fix-215a/`（不入 Git）。
- `2026-12-24`（派单 207-D，基线 dev
 `cb34f959` / v0.7.12，仅推 dev 不发版、不改版本号/不打 tag、不提交）：① **ASC-01（先红后绿）**——原生残留复活竞态根治：`reconciler.ts` 层 2 隐藏 owner `agentId` 已在 live list 的残留（含同 id 复活），`isNativeSessionSharedWithLiveAgents` 不再按 id 跳过任何 live 记录；层 3 `verifyLiveBeforeHardDelete` 在 owner `agentId` 重新存在于紧邻删除前最新 live-list 读取时返回 `skipped` + `"Residual session was resurrected; refusing native delete"`，残留分支以 awaited `pendingStore.remove` 撤销条目并写 skipped 审计，`deleteNative` 零调用；`pending-native-cleanup-store.ts` 的 `remove` 在写盘异常或持久化受阻时回滚内存并 reject（保持可重试、内存与磁盘一致）；`session-observer.ts` 复活出队改为独立串行链（失败脱敏告警一次并记入重试集），`reconcileResurrected` 等待整条链，新增 `flushResurrectionDequeues()`。新增对抗回归 `server/audit/reconciler-resurrection.test.ts` 4 条（真实 temp pending 队列/observer/reconciler/Claude adapter 转录夹具：层 2 隐藏、层 3 批中复活拒绝+撤销+审计、写盘失败+重启恢复旧磁盘条目仍拒绝、不可读队列恢复合并旧条目仍拒绝）与 observer 2 条、共享判定语义更新 1 条。旧代码红基线 4/4 失败（层 2 仍展示、层 3 返回 `repaired` 并真实调用 `deleteNative`），证据 `artifacts/self-check-204/fix-207d/archived-session-cleanup/red-baseline-asc01-asc02.log`。② **ASC-02（先红后绿）**——`gateway.ts` 不再向 `createPaseoApi`/`observeEvents` 传可中止 signal 或 `abort()`；`startObservation` 返回可等待 `stop()`，显式有界 `await observationApi.dispose()`（默认 5s，可注入 `observationShutdownTimeoutMs`），失败/超时仅记一条共享脱敏限长的单行节流告警，绝不触发 SDK 内置裸 `console.error("API subscription cleanup failed", AggregateError)`；`gateway.dispose()` 等待全部观察释放后先等在途 connect 再 `close()`；`index.server.ts` 卸载 `await observationStopped` 后才 `await gateway.dispose()`；托管 lean client 注入共享 `createSanitizedSdkLogger()` 并在健康连接建立后 `reset()`。新增 `server/paseo/gateway-lifecycle.test.ts` 5 条（真实 SDK `createPaseoApi` + 延迟/拒绝 `handle.release` 的假 daemon：stop/dispose 等待结算后 close、零裸 console.error/AggregateError 且最多一条脱敏告警、logger 注入/脱敏/reset；另有注入 API 直接拒绝含敏感信息错误的脱敏告警、永不结算 dispose 的有界超时后仍 close）。旧代码红基线 3/3 失败（提前 close、`console.error("API subscription cleanup failed", AggregateError)`、无 logger），证据同上。③ **ASC-03/ASC-04/X-01**——`package.json` 三处精确 pin `@getpaseo/plugin`/`client`/`protocol` 0.22.3→0.22.4，`npm install` 同步 `package-lock.json`（含传递 `@getpaseo/relay` 0.22.4）与 `node_modules`；`paseo-plugin.json requirements.paseo` `>=0.22.2`→`>=0.22.4`；`shared/compatibility.test.ts` 正例 0.22.4 起、反例含 0.22.3 及以下；`node scripts/sync-gates.mjs --apply --repos archived-session-cleanup` 仅同步本仓门禁/共享脱敏/向量/`server/local-daemon-connection.ts`（母版已含 `createSanitizedSdkLogger` 与 0.22.4 宿主仍保留 `worker-owner-endpoint.json` COMPAT 记录的措辞，兼容分支未删）；OVERVIEW 现时态改为逐项 `ref.refresh()` + 观察序列门控 `liveList.read()` 全量复核（缓存仅健康/无 mutation/2s TTL 内复用，失败 fail-closed），fleet 0.22.2→0.22.4，新增 `### Unreleased`；新增 `server/email-redaction-regression.test.ts` 3 条（普通 `alice@example.com` 经生产展示/日志/审计落盘/残留队列 setError/RPC 边界全部遮为 `<EMAIL>`）。REQ-01 增场景 13、REQ-04 增场景 9、REQ-05 增场景 3、REQ-06 场景 6 同步并补绑定。门禁证据见 `artifacts/self-check-204/fix-207d/archived-session-cleanup/`（不入 Git）。

- `2026-12-23`（派单 152-A 前置分批对齐，基线 dev `a842c96` / v0.7.11，仅推 dev 不发版）：`package.json` 的 `@getpaseo/plugin`（devDependencies）、`@getpaseo/client`、`@getpaseo/protocol`（dependencies）由精确 `0.22.2` 升精确 `0.22.3`，`package-lock.json` 同步；`paseo-plugin.json` 的 `requirements.paseo` 保持 `>=0.22.2`；`OVERVIEW.md` 现时态 SDK 叙述同步为 0.22.3，历史记录保留。未改业务代码/版本号/母版。

- `2026-12-23`（派单 144-M，基线 dev `c84cee4`，仅推 dev 不发版、不改版本号、不打 tag）：接入舰队共享脱敏模块并关闭 ASC01–04。① `shared/private-text-redaction.ts`（39,129 字节，SHA-256 `fccfe22a…b3352b`）与 237 条向量、`local-daemon-connection.ts` 由 `sync-gates --apply --repos archived-session-cleanup` 同步；`shared/sanitize.ts` 重写为薄门面（仅 ANSI/控符预清、占位符、cap500 标记、Error→message 与兼容导出名），删除仓库自带路径/凭据正则（ASC01–03 由共享字符扫描器根治：撇号路径/冒号与 `file:/`/词后盘符遮罩、真实告警原因保留、带引号 URL 不误伤）。② `server/audit/audit-log.ts` 的 `sanitizeAuditError` 改走全漏斗（路径+凭据+邮箱+严格 500）；`server/state/pending-native-cleanup-store.ts:168` 非法项 warn 改走 `sanitizeErrorForLog(JSON.stringify(rawItem),500)` 全漏斗（ASC04）；`server/rpc-sanitize.ts` 改走 `sanitizeDisplayText` 并更新现时态注释（ASC05）；`tests/ui-browser/teardown.ts` 收尾诊断改走 `sanitizeErrorForLog(detail,200)`；antigravity/dsh 其余带原始错误的扫描警告也在构造点经 `redactAbsolutePaths`。③ `package.json paseoGates.sanitizers` 经冻结母版 `sync-gates --apply --repos archived-session-cleanup` 写回母版 `REPO_SANITIZERS` 名单（`sanitizeErrorForLog`、`sanitizeAuditError`、`redactSecretText`、`capText`、`redactAndCapLog`）；原计划的收窄声明因母版冻结不可改而未落地，改为保证名单内全部通过 `check-log-sanitize` 行为探针（`redactSecretText` 为全漏斗兼容别名，`capText` 仅截断且出口永不单独依赖它）。④ `server/path-redaction-vectors.test.ts` 改为 237 条共享权威契约 + 本仓三漏斗按本仓占位符验收（1254 条断言）；`server/rpc-sanitize.test.ts` 按共享整段 `~` 语义更新期望；`tests/teardown-bounded.test.ts` S1-U4 期望 `〔路径已脱敏〕`；新增 `server/private-redaction-adoption.test.ts` 9 条（ASC01–04 + 审计落盘 + archive-guard 日志/清理结果 UI/RPC 抛错三条真实出口端到端）。先红后绿证据见 `artifacts/self-check-133/fix-144/`（不入 Git）：旧代码上 `red-baseline-adoption-c.log` 9/9 红、`red-baseline-vitest-targeted-c.log` 旧实现/旧门禁红、`baseline-log-sanitize-c.log` 2 项泄漏；修复后全套门禁结果见 `fix-144/report-144-c.md`。删除/归档判定逻辑零改动。
- `2026-12-22`（派单 140-B 补充，并入 ASC-A2，基线 dev `5e49af6`，仅推 dev 不发版）：按 139 §5 横扫与统一验收样例把 ASC-A2 从「主目录脱敏」升级为「全部绝对路径脱敏」。`shared/sanitize.ts` 新增纯函数 `redactAbsolutePaths` + `redactPathsAndSecrets`，接入 sanitizeDisplayText/sanitizeDisplayError/sanitizeErrorForLog 三漏斗与 RPC 诊断边界；构造点（antigravity/dsh 扫描警告与拒绝错误、pending-store 日志）升级为全绝对路径遮罩。覆盖引号整段、UNC/`\\?\`、file://、无引号含空格、全角标点硬边界、宁可多遮；正常 URL/MIME/含斜杠普通词/命令不误伤；占位符附中文说明。界面出口（reconciler:331 告警、audit-section:389、archived-list:171、cleanup-screen:533/547/552/595/597）均渲染服务端漏斗字符串故服务端收口即覆盖，cwd 等功能字段保留。夹具 `path-redaction-vectors.json`（20 条）复制入仓 `server/__fixtures__/`，新增 `server/path-redaction-vectors.test.ts` 102 条断言（mustNotContain/mustContain/幂等 + 长前缀跨越 500 截断边界，覆盖展示/日志/RPC 三出口）。先红后绿：红探针 8 红（committed 漏斗路径原样残留）→ 修后样例 102/102、全量 vitest 1038+1skip 全绿。REQ-04 新增验收 7 与 6 条绑定。CHO/reporter 经核对无确可达绝对路径诊断出口（CHO 出口均插件中文文案、reporter 纯服务端无 UI），写明依据未凑改动。证据 `artifacts/self-check-133/fix-140b/`（不入 Git）。
- `2026-12-22`（派单 140-B，基线 dev `78d893b` / v0.7.11，仅推 dev 不发版、不改版本号、不打 tag）：① **ASC-A2 主目录路径脱敏边界收口（先红后绿）**——`shared/sanitize.ts` 新增纯函数 `redactHomePath`（客户端安全、注入 home、舰队 parity）；`server/adapters/antigravity.ts` 两处扫描警告、`server/adapters/dsh.ts` SQLite 后端扫描警告与 deleteNative 拒绝错误在构造点脱敏主目录；`server/state/pending-native-cleanup-store.ts` 日志路径嵌入经 `logPath` 脱敏（原始 filePath 不变）；新增 `server/rpc-sanitize.ts` `handleSanitized` 注册边界统一包装全部 7 个 RPC（抛错保留实例/name/code/固定文案、返回仅脱敏诊断字段保留功能字段、先脱敏后限长），`index.server.ts` 7 处 `server.handle` 全改经包装。新增 `server/asc-a2-leak.test.ts` 3 条（旧代码红：标记用户名原样出现）与 `server/rpc-sanitize.test.ts` 12 条（脱敏核心单测 + 抛错/返回边界 + 功能字段保留 + 未包装新 RPC 自动红的结构锁）。② **ASC-A1 M2 旧回退叙述横扫（仅叙述，运行逻辑零改动）**——清理 OVERVIEW.md:19、`server/service.ts` 三处注释、`server/service-batch-fallback-guard.test.ts` 五处说明里「adapter 内部逐条回退/内部锁退避」的现时态旧描述，改为 M2 后真实行为（未确认消失一律未结算、交回单源权威 live 复检）；M2 历史根因叙述与正确的现时态注释保留。REQ-04 新增验收 6 与 6 条绑定；OVERVIEW Unreleased 同步。出口表与检查依据见 fix-140b 报告。证据 `artifacts/self-check-133/fix-140b/`（不入 Git）。
- `2026-12-20`：建档。REQ-01/02 纳入 G1-07（并发/批量删除前复核）与 G1-13（深层孙代刷新）；REQ-03 纳入 G1-12（onError 边缘防御）；REQ-04 纳入 G1-05/G1-16（残留队列与 URL 凭据脱敏）。依据派单 51-A 与 artifacts/goal-zero/r1-audit-G1.md、report-51a.md（commit 14c1c4c）。
- `2026-12-20`：派单 65-A 根治 R2-G1-03（守卫刷新全部后代含已归档，批中复活者重新核验并阻断；REQ-02 场景 1 与绑定更新）、R2-G1-04（全部 server/client 错误日志出口收敛 shared/sanitize.ts，sanitizeAuditError 委托同一核心；REQ-04 场景 3 与绑定新增）、R2-G1-05/06（OVERVIEW 现时态守卫范围与 SDK 0.22.0 同步）。新增 archive-guard R2-G1-03 ×2 与 server/error-log-sanitization.test.ts。依据 artifacts/goal-zero/r2-audit-G1.md、r2-ledger.md。
- `2026-12-20`：R26 派单 82-B1 补齐真实浏览器 E2E（REQ-01/REQ-06 新增 verify:ui 绑定与验收场景）；根治接管后取消丢失剩余项提示（OperationSnapshot.agentIds 契约扩展 + 客户端采纳，先红后绿：新 vitest 回归在旧客户端上红「清理已取消，已处理 1 项」缺剩余提示，修复后全绿；浏览器用例同覆盖）。依据 artifacts/goal-zero/r26-test-audit/report.md §二 G2 与 dispatch-82b1-r26-ui-e2e-batch1.md。
- `2026-12-20`：派单 89-A 根治 R3-G1-03/04（R3 复查）。R3-G1-03：shared/sanitize.ts 新增 sanitizeDisplayError/sanitizeDisplayText，cleanup.ts/reconciler.ts/operation-manager.ts/gateway.ts 的结果错误与警告及客户端 RPC catch toast 统一经共享脱敏漏斗（REQ-04 新增验收场景 4 与 3 条绑定），含凭据 CLI stderr 不再原样进 UI。R3-G1-04：归档修复批改为逐目标经 liveList.read() 序列门控读取（REQ-02 新增验收场景 3 与 1 条绑定），根治批中新建运行中孙代漏看窄窗口。先红后绿：旧代码 5 条展示脱敏 + 1 条孙代阻断红，修复后全绿，孙代回归 20 连跑 0 失败；既有 prefetch 调用计数断言按新门控契约同步。依据 artifacts/goal-zero/r3-audit-G1.md 与 dispatch-89a-r3-fix-g1.md。
- `2026-12-20`：派单 93 根治 R4-A-01（R4 复查 A 路立项）。Antigravity 批量 `paseo_failed` 出口（service.ts:471）改经 sanitizeDisplayError；settle()/result() 出口边界结构守卫统一脱敏任何非空 CleanupResult.error；capText 截断标记计入上限使所有漏斗输出严格 ≤maxLen（契约收紧，含审计/日志/展示三面）。REQ-04 新增验收场景 5 与 4 条绑定。先红后绿：旧代码 3 条红（批量出口明文凭据、前缀路径 575>500、cap 512≠500），修复后全绿。依据 artifacts/goal-zero/r4-audit-A.md 与 dispatch-93-asc-r4-a-01.md。
- `2026-12-20`：派单 100-A 全量先红后绿根治（audit-98-g1 §2 六项 + 模板/底线同步）。G1-01 体检硬删真实批量路径执行期实时复检（brain 批前逐项、CLI 分片前逐项、perItem/回退紧邻删除前；最坏时序对抗：brain 执行期注入共享者，旧代码误删红 → 修后拒绝绿，10 连跑 0 失败）；G1-02 brain 批 fail-closed 逐项 failed + 继续后续类别；G1-03 resolveAntigravityRoot 镜像 ANTIGRAVITY_HOME（含横扫发现的 verifyBrainOrphanBatchSummary 第 5 处根）；G1-04 projectless 措辞更新为 0.22.0 opt-in 现状；G1-05 lean 连接 opt-in + 本地完整性读取统一路由（listLocalAgents/工作区状态），忠实宿主 compat 替身回归；G1-06 resync/重连快照 onError 包裹。底线抬升 >=0.22.0（compatibility 测试同步）。REQ-01 场景 5、REQ-02 场景 4、REQ-03 场景 3、REQ-06 场景 4/5/6 与 22 条新绑定。先红后绿：旧代码 32 条红基线留证 artifacts/optimize-check-97/fix-100a-asc/red-baseline.txt。依据 artifacts/optimize-check-97/audit-98-g1.md 与 dispatch-100a-asc.md。
- `2026-12-21`：派单 120-A（0.22.2 全量自检根治，仅推 dev 不发版）：先红后绿修复 `G1-ASC-01`（批量硬删后置结算不受 abort/budget 中断，双点同修）、`G1-ASC-02`（`live-list.ts` 并发 `inflight` 序列守卫与防晚归倒灌）、`G1-ASC-03`（新增 `server/env.ts` 修复 Windows 环境变量大小写敏感）、`G1-ASC-04`（`reconciler.ts` 慢快照不饿死首目标）、`G1-ASC-06`（卸载后防错位 Toast）；`G1-ASC-05` SDK 三包升至 `0.22.2`（`requirements.paseo` 保持 `>=0.22.0`）；同步清理 `G1-MASTER-04` 旧 `readLocalCredentialText`/`legacyLocalCredential`/`sockPath` 死分支。红基线留证 `artifacts/self-check-0222/fix-120-a/red-baseline.log`。
- `2026-12-21`：派单 102-A F1-01（audit-101-f1 §2.4 建议修复）根治清理批量 Antigravity CLI 失败回退的陈旧快照共享复核：回退分支不再复用分片期 `candidate.allRecords`，改为紧邻 `cleanupArchivedAgent` 前重跑 `recheckLiveBeforeDelete`（逐目标 refresh + 门控 reader 全量重读，失败 fail-closed），与 reconciler `deleteAndAudit` 的 G1-01 ③ 回退复检对称；同步移除 `agCandidates`/`verified` 不再消费的分片快照字段，杜绝陈旧快照残留。最坏时序对抗回归（真实 antigravityAdapter 批量路径 + 沙箱磁盘 + 真实 node:sqlite 夹具，CLI 仅在 runProviderCommand 边界拦截，批量 CLI 失败执行期注入共享者/解归档/读取失败）：旧代码 4 条红（误删/缺新鲜重读），修复后全绿，对照用例证明不过度拒绝；既有 service/cleanup 套件断言零削弱。REQ-01 新增验收场景 6 与 5 条绑定。红基线留证 artifacts/optimize-check-97/fix-102a-asc-ag/red-baseline.txt。依据 audit-101-f1.md 与 dispatch-102a-asc-ag-tail.md。
- `2026-12-22`：派单 137-A（R46 集中根治，audit-136-z1 立项，基线 dev `83920e07` / v0.7.11，仅推 dev 不发版）：① M2 必修——`antigravityAdapter.deleteNativeBatch` 内部逐项回退不再物理删除并结算 `deleted`，未确认消失目标一律未结算交回 service/reconciler 单源权威 live 复检（102-A F1-01 仅覆盖内部回退也失败的路径，本轮补齐「锁窗在回退前结束 + 晚到共享者」最坏时序）；适配器级两条旧契约测试按 REQ-01 场景 11 更新为「未结算交回复检」（安全断言不削弱，端到端删除能力由 service 层对照用例证明）。② S8——新增 `resolveContainedBrainRoot`：scan/delete 前 lstat(brain) 拒符号链接/junction + realBrainDir 严格包含于 realpath(baseDir)，真实 junction/symlink 夹具先红后绿（旧代码扫描误报并 rm -rf 外部目录红 → 修后 fail-closed 拒绝、外部数据完好绿）。③ S1——verify:ui 移植 SW-01 有界收尾 + setup 失败守卫（新增 tests/ui-browser/teardown.ts 与 tests/teardown-bounded.test.ts）。④ O6——storage.ts/gateway.ts 三处 pre-0.22 凭据叙事注释更新为 0.22+ owner IPC endpoint 现时态。⑤ O7——verify:ui 新增 390×844 compact 真实浏览器几何与点击流用例。⑥ C1——`requirements.paseo` >=0.22.2（母版 137-M 对齐，sync-gates --apply），compatibility 测试与 REQ-06 场景 6 同步。先红后绿：旧代码 M2 最坏时序 1 红 + S8 三红 + S1 import 红 + 覆盖探针红，落盘 artifacts/self-check-133/fix-137a/red-baseline-asc.log（不入 Git）；修复后全门禁绿 + verify:ui 7/7。REQ-01 增补场景 11/12 与 10 条绑定、REQ-06 增补场景 8 与 4 条绑定。
