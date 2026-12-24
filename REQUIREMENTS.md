# 归档会话清理 — 原始需求档案

- 插件 ID：`archived-session-cleanup`
- 最后更新：`2026-12-24`（派单 228-B 阶段二（普通提交并推送 `origin dev`，版本保持 `0.7.12`、SDK `0.22.4`，不改 main/tag/不发版/不重载插件）：仅三仓 `sync-gates --apply` 同步 228-M 定稿母版 `shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`，PEM 私钥整块/未闭合 fail-closed）、`server/local-daemon-connection.ts`（SHA-256 `c779a7e2…`，ASC-2 SDK 诊断 logger 默认 `mode:"all"` 隐藏全部非主目录绝对路径，直接 `redactAndCapLog` 旧契约保留）与 487 条向量（SHA-256 `a494b1f3…`，475 保留 + 12 条 `d228m-*`）；新增 `server/fix228b-stage2-redaction.test.ts` 覆盖 display/display-error/log/直接 redactAndCapLog 的 PEM 整块单占位 `<REDACTED>`、截断 fail-closed 与 SDK logger 对 `/etc`、`/opt`、`C:\\ProgramData`、自定义盘符 `D:\\CorpSecrets`、UNC 共享路径的隐藏（家庭路径 `~`）及 SDK 内 PEM 整块遮蔽；`path-redaction-vectors.test.ts` 计数/标题更新 487、`NON_PATH_VECTOR` 增列 `d228m-`（PEM 为凭据非纯路径，仍由共享权威及显示/日志/RPC 全量覆盖）；本轮按派单只跑定向测试/类型与静态门禁，全量 `npm test` 留待 229 重写后发版前必跑）；前次 派单 228-B 阶段一（仅改工作树，不提交/不推送/不改版本号/main/tag/母版与向量夹具，版本保持 `0.7.12`、SDK `0.22.4`）：ASC-1 OpenCode CLI 重试报 `session not found` 不再早退 `missing` 跳过残留清理，改与 CLI 成功路径统一走只读 DB 行验证（仍存在/不可验证即抛错）→ 清理全部 session-keyed storage（part 目录先删、message 索引最后以支持失败重试续清）→ 全部清净才返回 `missing`/`deleted`；清理再失败继续抛错保留 Paseo 记录与残留队列可重试；同步加固 registry 与 DSH 不做自由文本错误到 missing 的二次改写；新增两轮重试真实回归，旧代码 5 红 → 修后 6 全绿）；前次 派单 224-B 阶段一+阶段二（阶段二仅推 `origin dev`，版本保持 `0.7.12`）：阶段二精准同步 224-M 定稿母版（SHA-256 `615c3d…`）与 475 条共享向量，`warning-throttle` 零窗口 `intervalMs:0` 边界微调并补断言，三仓完整门禁与全量测试通过；阶段一：ASC-01 取消闸门提成 `server/cancellation-gate.ts` 共用实现，reconciler 每处只读复核 await 后启动删除/归档均经闸门，取消后不启动新副作用、不写 repaired/deleted，已启动操作照常收尾审计；ASC-02 残留代际指纹 schema 兼容旧数据空 `provider`/`detectedAt`，补真实迁移条目经 RPC/快照合同解析与不误删回归；ASC-03 复活出队持久化失败按会话+代次节流，首条立即、每 60 秒最多一条带被抑制次数，成功/换代重置，LRU 键有界。前次 220-A 阶段二：同步 220-M 共享脱敏母版与 444 条向量及五出口回归；220-A 阶段一：ASC-Z2-02-R1 取消统一闸门与 ASC-Z2-05-R1 文档字节修复；218-A：217-M 同步与 ASC-Z2-01..05）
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
  5. 体检硬删真实批量路径执行期实时复检（派单 100-A G1-01）：收集期结束后、brain 批量执行期间注入新共享者认领 zero-step 目标 → 该目标在 CLI 分片前被拒（skipped + 共享拒绝文案 + 审计），原生数据保留，仅仍安全目标进入批量 CLI；brain 项在批执行前逐项复检剔除新共享者；CLI 失败逐项回退与 jetbox/perItem 路径紧邻删除前同样复检；分片全部被共享时跳过 CLI 调用。
  6. 清理批量 Antigravity CLI 失败回退删除前实时复检（派单 102-A F1-01）：批量 CLI 失败进入逐项安全回退的瞬间，新活跃共享者认领同一原生 ID → 回退拒绝（provider_shared），原生数据与 Paseo 记录保留；目标在批量窗口内被解归档 → not_archived 拒绝；回退期全量重读失败 → provider_failed fail-closed；复检与分片前复检使用同一新鲜读取机制（逐目标 refresh + 门控 reader，seq 变化强制重拉，静止期缓存命中零额外 RPC）；批量失败但无新共享者时回退仍正常删除（不过度拒绝）。
  7. 批量 `deleteNativeBatch` 返回后（`G1-ASC-01`），凡 `outcome !== undefined`（已物理完成删除/确认缺失/不支持）的目标不受取消信号或预算到期中断，必须完成 Paseo 记录清理、settle 与审计；仅 `outcome === undefined`（需新发起逐项回退删除的项）受取消/预算门控，且用 `continue` 避免跳过同分片后续已结算项。
  8. 并发 `inflight` 守卫（`G1-ASC-02`）：`createLiveListReader` 仅在观测健康且 `inflight.seq === guard.getMutationSeq()` 时合并复用在途请求，并防止更旧 `seqBefore` 的晚归请求倒灌缓存。
  9. Windows 环境变量大小写统一（`G1-ASC-03`）：`server/env.ts` 在 `win32` 下按小写键合并 `overlay` 与剔除 `PARENT_SESSION_ENV_VARS`，并大小写不敏感读取 `PATH`/`APPDATA`/`XDG_DATA_HOME`/`OPENCODE_DB`/`CLAUDE_CONFIG_DIR`/`PASEO_HOME`/`COMSPEC`/`SystemRoot`。
  10. 卸载防错位 Toast（`G1-ASC-06`）：`cleanup-screen.tsx` 卸载时递增 `loadGeneration` 并于 `try`/`catch`/`finally` 检查 `alive.current`。
  11. 派单 137-A M2（audit-136-z1 必修，adapter 内部回退绕过 live 复检根治）：`antigravityAdapter.deleteNativeBatch` 在批量 CLI 失败/残留/不可验证时**绝不**在 adapter 内部逐项物理删除并结算 `deleted`——未确认消失的目标一律保持未结算，交回调用方单源权威复检（`service.ts` `recheckLiveBeforeDelete` / `reconciler.ts` `deleteAndAudit` → `verifyLiveBeforeHardDelete`）紧邻逐项 `deleteNative`（含锁退避）前执行。最坏时序对抗：批量 CLI 瞬时锁失败、锁窗在回退前结束（逐项 CLI 可成功）、晚到共享者在批量失败窗口内认领同一原生 ID → 回退拒绝 `provider_shared`，原生数据与 Paseo 记录完好，且绝无针对被认领 ID 的逐项 CLI 调用；无共享者时调用方回退仍正常删除（不过度拒绝）。
  12. 派单 137-A S1/O7（verify:ui 门禁稳健与移动覆盖）：verify:ui 收尾移植 SW-01 有界模式（每步 5s 超时帽 + SIGKILL 兜底 + `server.closeAllConnections()` + try/catch 故障隔离，不吞主失败、不翻退出码），顶层 setup 抛错同样清理 server/浏览器句柄不泄漏；新增 `390×844` 手机视口真实浏览器用例（真实宿主窄屏 `layout.compact:true` 契约）：document/宿主滚动壳体零横向溢出、内容/行/内联确认框无裁切、真实勾选→内联确认→取消点击流保数据。
  13. **ASC-01 原生残留复活竞态（派单 207-D，先红后绿）**：已归档会话外部删除进入真实 `pendingStore` 队列后，同 `agentId` 经 snapshot/update/open 复活为活跃记录。层 2 审计与干跑预览必须隐藏该残留，不展示为可清理/planned 目标（真正无主的其他残留仍正常显示）；层 3 在紧邻 `deleteNative` 前最后一次 live-list 读取中若 owner `agentId` 重新存在（即使同 id 复活发生在条目快照之后）必须硬拒绝：结果 `skipped` + 明确复活拒绝文案、审计 `skipped`、`deleteNative` 0 次、真实 Claude 转录与附属目录完好、复活 Paseo 记录仍在；以可等待的 `pendingStore.remove` 撤销队列条目（内存与磁盘均移除）。最坏时序均须成立：撤销出队仍排在慢串行队列前序延迟落盘之后（内存条目尚未删除）；写盘失败时 observer 告警已脱敏且内存回滚保持可重试；重启新 store 重新载入旧磁盘条目、或不可读队列恢复合并把旧磁盘条目合并回内存后，层 2 仍隐藏、层 3 仍拒绝并在持久化恢复后撤销旧条目。合法已归档目标（历史记录不在 live list 且无共享者）仍可正常清理；共享判定 `isNativeSessionSharedWithLiveAgents` 不再跳过同 `agentId` 活跃记录。**Z2-211-03（派单 215-A）**：`pendingStore.get()` 返回的条目副本携带不可序列化的代次令牌，`pendingStore.remove(agentId, expected)` 在 store 串行队列内原子核对期望代次——仅当现存条目仍是 `expected` 捕获的那一代（`setError` 保持同代）才删除；observer 的复活出队、失败重试集合与 reconciler 的撤销/成功出队全部携带捕获代次，迟到任务遇到同 id 的新代次残留只静默 no-op 返回 false，内存与磁盘都不触碰新条目。**Z2-211-04（派单 215-A）**：`remove` 失败回滚不再整表恢复合并前内存，只恢复被移除条目并保留 `attemptRecoveryLocked()` 刚从磁盘恢复合并进来的其他独有条目及其代次令牌，下一次写盘不会静默抹掉它们。
- 验证级别：`auto`
- 自动化验证：
  - `server/cleanup.test.ts` :: `deletes the provider session before deleting Paseo data`
  - `server/cleanup.test.ts` :: `refuses a provider session shared by another Paseo record`
  - `server/cleanup.test.ts` :: `refresh failure → provider_failed fail-closed`
  - `server/state/session-observer.test.ts` :: `LAYER 1: a native session shared with another live session never enqueues`
  - `server/audit/reconciler.test.ts` :: `LAYER 2: residuals shared with a live agent are excluded from the audit`
  - `tests/ui-browser/verify-ui.mjs` :: `archived selection batch delete: cancel keeps data, confirm deletes with audit and refresh`
  - `tests/ui-browser/verify-ui.mjs` :: `running cleanup task: remount adoption, progress, cooperative cancel and continue`
  - `client/cleanup-screen.test.tsx` :: `adopted running cleanup cancel keeps the remainder continuable`
  - `tests/operation-manager.test.ts` :: `cleanup snapshots carry the submitted agentIds for adoption`
  - `server/audit/reconciler-execution-guard.test.ts` :: `a sharer claiming a zero-step target DURING the brain batch is refused before the CLI slice`
  - `server/audit/reconciler-execution-guard.test.ts` :: `a sharer claiming a brain orphan after collection is excluded before the brain batch executes`
  - `server/audit/reconciler-execution-guard.test.ts` :: `when every CLI slice target becomes shared mid-execution the CLI call is skipped entirely`
  - `server/audit/reconciler-execution-guard.test.ts` :: `the per-item CLI fallback re-verifies immediately before deleteNative`
  - `server/audit/reconciler-execution-guard.test.ts` :: `the jetbox per-item path re-verifies immediately before deletion`
  - `server/service-batch-fallback-guard.test.ts` :: `F1-01: a sharer claiming a target DURING the batch-CLI failure window is refused by the per-item fallback`
  - `server/service-batch-fallback-guard.test.ts` :: `F1-01: seq-gated freshness forces a real re-read when the sharer lands within the reader TTL`
  - `server/service-batch-fallback-guard.test.ts` :: `F1-01 control: batch failure without a new sharer still falls back and deletes`
  - `server/service-batch-fallback-guard.test.ts` :: `F1-01: a live-list re-read failure during the fallback fails closed and keeps native data`
  - `server/service-batch-fallback-guard.test.ts` :: `F1-01: a target unarchived DURING the batch-CLI failure window is refused by the fallback`
  - `server/service-batch-fallback-guard.test.ts` :: `G1-ASC-01: abort arriving during deleteNativeBatch still finishes Paseo delete + settle + audit for settled targets, and skips unsettled fallback`
  - `server/service-batch-fallback-guard.test.ts` :: `G1-ASC-01: budget expiry during deleteNativeBatch still settles already-deleted targets and skips unsettled fallback`
  - `server/audit/reconciler-execution-guard.test.ts` :: `G1-ASC-01: abort arriving during reconciler deleteNativeBatch still settles and audits already-deleted zero-step targets`
  - `server/audit/reconciler-execution-guard.test.ts` :: `G1-ASC-01: budget exhaustion during reconciler deleteNativeBatch still settles already-deleted items and skips unsettled fallback`
  - `server/live-list.test.ts` :: `G1-ASC-02: mid-flight mutationSeq bump prevents concurrent read() from reusing stale inflight`
  - `server/live-list.test.ts` :: `G1-ASC-02: late-resolving older fetch (smaller seqBefore) cannot overwrite newer cache`
  - `server/live-list.test.ts` :: `G1-ASC-02: mid-flight unhealthy observation prevents reusing stale inflight`
  - `server/service.test.ts` :: `G1-ASC-02: concurrent dsh cleanup refuses target when sharer lands during in-flight full list`
  - `server/env-windows.test.ts` :: `resolveCommand finds executables using Windows mixed-case Path`
  - `server/env-windows.test.ts` :: `createProviderLaunchResolver merges overlay PATH case-insensitively and strips mixed-case parent session vars on win32`
  - `server/env-windows.test.ts` :: `opencode version probe differentiates Windows mixed-case Path values`
  - `client/cleanup-screen.test.tsx` :: `G1-ASC-06: unmount while list() is in flight suppresses late error toast`
  - `server/service-batch-fallback-guard.test.ts` :: `M2 worst case: late sharer claims z1 while the lock releases`
  - `server/service-batch-fallback-guard.test.ts` :: `M2 control: batch fails and lock releases with NO sharer`
  - `server/adapters/antigravity-speedup.test.ts` :: `M2: a residual id the batch failed to remove is left unsettled`
  - `server/adapters/antigravity-speedup.test.ts` :: `M2: a batch CLI error / lock conflict leaves every target unsettled`
  - `tests/teardown-bounded.test.ts` :: `S1-U1: a never-settling close is rejected by the timeout cap`
  - `tests/teardown-bounded.test.ts` :: `S1-U1b: the default timeout cap is 5s`
  - `tests/teardown-bounded.test.ts` :: `S1-U2: a rejecting close is isolated`
  - `tests/teardown-bounded.test.ts` :: `S1-U4: teardown diagnostics are home-redacted and capped`
  - `tests/teardown-bounded.test.ts` :: `S1-W1 wiring: verify-ui.mjs uses the bounded SW-01 teardown`
  - `tests/ui-browser/verify-ui.mjs` :: `390×844 移动窄屏`
  - `server/audit/reconciler-resurrection.test.ts` :: `layer 2 hides a revived same-agentId residual from audit and dry-run preview while dequeue is still queued`
  - `server/audit/reconciler-resurrection.test.ts` :: `layer 3 refuses the irreversible delete when the same agentId revives mid-repair, revokes the queued entry and audits the refusal`
  - `server/audit/reconciler-resurrection.test.ts` :: `a persist failure warns, rolls back the queued removal, and a restarted store that restores the stale on-disk item is still refused at layer 3`
  - `server/audit/reconciler-resurrection.test.ts` :: `a recovery merge after an unreadable queue restores the stale item, yet layer 3 still refuses and the revocation persists once readable`
  - `server/state/session-observer.test.ts` :: `ASC-01: resurrection dequeues are serialized, awaitable and never concurrent`
  - `server/state/session-observer.test.ts` :: `ASC-01: a failed dequeue warns once with sanitized text and is retried by flushResurrectionDequeues`
  - `server/audit/reconciler.test.ts` :: `ASC-01: a live record carrying the residual owner's same agentId is never excluded`
  - `server/state/pending-native-cleanup-store.test.ts` :: `ASC-01: a remove that recovers/merges mid-call still reports failure and stays retryable`
  - `server/state/pending-native-cleanup-store.test.ts` :: `Z2-211-03 store: a conditional remove never deletes a newer same-id generation; the current generation still dequeues`
  - `server/state/pending-native-cleanup-store.test.ts` :: `Z2-211-04: a failed conditional remove rollback restores only the removed entry and keeps disk-only items merged by recovery`
  - `server/audit/reconciler-resurrection.test.ts` :: `Z2-211-03 observer adversarial: a delayed resurrection dequeue cannot swallow the newer generation written by a second external deletion`
  - `server/audit/reconciler-resurrection.test.ts` :: `Z2-211-03 reconciler revocation: a stale resurrected verdict cannot revoke a newer generation queued while the guard was reading`
  - `server/audit/reconciler-resurrection.test.ts` :: `Z2-211-03 reconciler dequeue: a successful native cleanup cannot dequeue a newer same-id generation queued while deleteNative was in flight`

### REQ-02：深层孙代保护与并发/批量删除前复核（批中状态切换不漏判）
- 状态：`active`
- 来源：用户原始指令（派单 51-A G1-07/G1-13，artifacts/goal-zero/r1-audit-G1.md、report-51a.md）；归档守卫深层保护另见历史提交与文档还原（archive-guard.ts CL-F11，待用户核对）。
- 原始需求：归档修复与清理批量执行期间，深层后代（含 archived 子代下的活跃孙代）若转为运行中必须阻断祖先归档；并发与批量删除路径在真正删除前（而非分派时）复核目标仍已归档且无活共享者，批中复活或被共享的目标拒绝删除并保留原生数据。
- 验收场景与真实宿主契约：
  1. 归档守卫对共享副本中全部后代（BFS，含孙代与已归档后代）增量 refresh；快照 idle 但 live running 的孙代阻断父归档；批中被复活（取消归档）且运行中的已归档后代同样重新核验并阻断祖先归档；refresh 失败 fail-closed。
  2. 并发 dsh/claude/无 persistence 任务与 Antigravity 批量 slice 在删除前经门控 reader.read()+refresh 复核；分派后复活/出现共享者 → 拒绝（not_archived/provider_shared），原生数据保留。
  3. 归档修复批进行中，目标某后代 D 新建运行中孙代 C 后 D 回到 idle：批首旧快照不含 C，但逐目标经序列门控 liveList.read() 在 mutation 后自动重拉全量列表，守卫发现 C 并阻断祖先 T 归档（静止时命中缓存零额外 RPC；列表读取失败仍 fail-closed 拒归档）。
  4. brain 批量 fail-closed 拒整批（存储锁定/不可读、summary 行复现）时，未 settle 的 brain 项逐项 failed（错误经共享脱敏漏斗）+ 审计，修复任务继续执行 CLI/perItem 类别（与 CLI 批量回退语义对称，派单 100-A G1-02）；fail-closed 判定不变，未通过校验的目录绝不删除。
- 验证级别：`auto`
- 自动化验证：
  - `server/safety/archive-guard.test.ts` :: `G1-13: a grandchild idle in the snapshot but running live blocks the parent`
  - `server/safety/archive-guard.test.ts` :: `R2-G1-03: an archived descendant revived and running mid-batch blocks the ancestor`
  - `server/safety/archive-guard.test.ts` :: `blocks on a live grandchild under an ARCHIVED child`
  - `server/service.test.ts` :: `G1-07: a concurrent dsh delete refuses when the target is unarchived between dispatch and delete`
  - `server/service.test.ts` :: `G1-07: an Antigravity batch slice re-verifies candidates before the CLI call`
  - `server/audit/reconciler.test.ts` :: `a running grandchild created after the batch prefetch blocks its ancestor's archive`
  - `server/audit/reconciler-execution-guard.test.ts` :: `a locked store during brain verify fails brain items closed (sanitized) and still cleans zero-step`
  - `server/audit/reconciler-execution-guard.test.ts` :: `a reappeared summary row refuses the brain batch per-item while CLI targets still run`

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
- 验证级别：`auto`
- 自动化验证：
  - `server/state/pending-native-cleanup-store.test.ts` :: `G1-05: setError redacts credential material before persisting lastError`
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
  - `server/rpc-sanitize.test.ts` :: `index.server.ts has no bare server.handle and wraps all seven RPCs`
  - `server/path-redaction-vectors.test.ts` :: `the copied fixture carries all 487 shared vectors`
  - `server/path-redaction-vectors.test.ts` :: `win-unquoted-space: an unquoted space path is fully redacted in the display funnel`
  - `server/path-redaction-vectors.test.ts` :: `unc-quoted-space: a quoted UNC segment with spaces is fully redacted`
  - `server/path-redaction-vectors.test.ts` :: `win-home-quoted-cjk: a long prefix across the 500 cap leaves no path fragment`
  - `server/path-redaction-vectors.test.ts` :: `keep-url: a remote https URL is preserved verbatim`
  - `server/path-redaction-vectors.test.ts` :: `a redacted English warning keeps readable detail plus a Chinese note`
  - `server/private-redaction-adoption.test.ts` :: `ASC01: apostrophe paths with spaces and unquoted apostrophe paths are fully redacted`
  - `server/private-redaction-adoption.test.ts` :: `ASC02: colon-adjacent POSIX paths, file:/ and drive paths after a word are redacted while URLs survive`
  - `server/private-redaction-adoption.test.ts` :: `ASC03: real adapter diagnostics keep EACCES/scandir/SQLite reasons and quoted normal URLs stay intact`
  - `server/private-redaction-adoption.test.ts` :: `ASC03 construction point: the real dsh SQLite-backend warning keeps its refusal guidance`
  - `server/private-redaction-adoption.test.ts` :: `ASC04: a parsed-but-invalid pending cleanup item warns without leaking its absolute cwd or credentials`
  - `server/private-redaction-adoption.test.ts` :: `144-M: the durable audit trail redacts apostrophe/spaced paths and prefixed-env credentials while keeping the reason`
  - `server/private-redaction-adoption.test.ts` :: `E2E log exit: archive-guard refresh failure log drops spaced/apostrophe paths and PGPASSWORD while keeping the refusal reason`
  - `server/private-redaction-adoption.test.ts` :: `E2E UI/result exit: a real cleanup provider failure keeps its reason while dropping spaced/apostrophe paths and PGPASSWORD`
  - `server/private-redaction-adoption.test.ts` :: `E2E RPC exit: a thrown real RPC failure is redacted at the registration boundary while keeping its code and reason`
  - `server/email-redaction-regression.test.ts` :: `display error/text and log funnels replace alice@example.com with <EMAIL> and stay idempotent`
  - `server/email-redaction-regression.test.ts` :: `a durable audit entry and the residual queue setError redact alice@example.com before persisting`
  - `server/email-redaction-regression.test.ts` :: `the sanitized RPC registration boundary masks alice@example.com on thrown errors and returned diagnostic fields`
  - `server/email-redaction-regression.test.ts` :: `EMAIL-01 (215-A): sentence-final/dash/ellipsis/Markdown/CJK-adjacent and long-label addresses are fully masked by every shared funnel`
  - `server/email-redaction-regression.test.ts` :: `EMAIL-01 (215-A): redaction precedes the strict 500-char cap for display/log/audit exits at every straddling boundary`
  - `server/email-redaction-regression.test.ts` :: `EMAIL-01 (215-A): asset multipliers and semver coordinates are not misread as email by the shared funnel`
  - `server/state/cross-host-reclaim.test.ts` :: `Z2-211-05: offline/disabled host skips are no longer silent — each lands in a sanitized cross_host_reclaim audit record and a structured log line`
  - `server/state/cross-host-reclaim.test.ts` :: `Z2-211-05: unreachable host, directory failure and child-scan failure warnings are persisted and logged through the redaction funnel`
  - `server/state/cross-host-reclaim.test.ts` :: `Z2-211-05: merged multi-parent pass reports a shared host-level failure once, not once per parent`

### REQ-05：卸载/停止彻底清理（订阅、定时器、在途任务、连接）
- 状态：`active`
- 来源：历史提交与文档还原（OVERVIEW.md「dispose() aborts any running task and AWAITS settlement」、gateway.ts P2-D，待用户核对）。
- 原始需求：插件卸载或停止观察时彻底释放订阅、定时器与连接，中止并等待在途后台任务 settles，绝不把执行器留在已死客户端上继续删除，也不留 dangling promise 或 unhandledRejection。
- 验收场景与真实宿主契约：
  1. stop 释放订阅；dispose 停观察并关闭连接，关闭一次后再调 fail-closed；in-flight connect 期间 dispose 关闭实例并使 pending 调用 fail-closed。
  2. operationManager.dispose 中止在途任务并 AWAITS settlement；无任务时立即 resolve；取消保留已产生的部分结果。
  3. **ASC-02 观察停止期 SDK 生命周期（派单 207-D，先红后绿）**：真实 `@getpaseo/client` 0.22.4 `createPaseoApi` 的 agents/events 观察句柄 `release()` 延迟或拒绝时，`stop()` 返回可等待的 settlement promise，`dispose()` 等待全部 release 结算（有界超时，默认 5s）后才 `close()` 连接；插件不再把可中止 `AbortSignal` 交给 SDK 并 `abort()`，零裸 `console.error`、零 `AggregateError` 栈；拒绝/超时被吞并为最多一条经共享脱敏限长的单行告警（节流）；`index.server.ts` 卸载 await 观察停止后再关闭 gateway。托管 lean client 注入共享 `createSanitizedSdkLogger`（SDK 诊断自身脱敏/限长/节流，健康连接后 `reset()`）。既有释放/重试/分页停止行为保持。
- 验证级别：`auto`
- 自动化验证：
  - `server/paseo/gateway.test.ts` :: `stop releases subscriptions; dispose also stops observation and closes`
  - `server/paseo/gateway.test.ts` :: `dispose closes once and later calls fail closed`
  - `tests/operation-manager.test.ts` :: `dispose aborts the in-flight task and AWAITS its settlement`
  - `server/paseo/gateway-lifecycle.test.ts` :: `stop() and dispose() are awaitable and wait for delayed handle.release settlement before closing`
  - `server/paseo/gateway-lifecycle.test.ts` :: `a rejecting handle.release is swallowed as one sanitized warning: no bare console.error/AggregateError, close still after settlement`
  - `server/paseo/gateway-lifecycle.test.ts` :: `the managed connection injects the shared sanitized SDK logger and resets it when a healthy connect is established`
  - `server/paseo/gateway-lifecycle.test.ts` :: `a directly rejecting API dispose is reduced to one redacted warning before close (secrets never logged)`
  - `server/paseo/gateway-lifecycle.test.ts` :: `a wedged observation dispose is bounded by the shutdown timeout, then close proceeds`

### REQ-06：四类一致性体检与预览确认硬删除（dry-run 不改数据）
- 状态：`active`
- 来源：历史提交与文档还原（OVERVIEW.md「consistency audit across four classes」、README.md 预览确认段，待用户核对）。
- 原始需求：用户可只读体检四类一致性问题（孤儿工作区会话、跨主机孤儿子会话、临时空壳孤儿、未清理原生残留），干跑预览不改任何数据；不可逆硬删除必须先预览并显式确认目标，每次删除写入脱敏审计；列表不可用时 fail-closed 拒绝硬删除。
- 验收场景与真实宿主契约：
  1. 无 confirmTargetIds 的不可逆修复即使队列为空也拒绝；dry-run 仅报告 planned 不改数据。
  2. 实时列表不可用 → 硬删除 fail-closed 拒绝；残留删除 deleted/missing 出队并写审计，失败保留队列带 lastError。
  3. 真实浏览器忠实 PageLayout 壳体内：体检→干跑预览断言数据零变更→硬删除确认框真实点击「取消」保留目标→「确认删除」执行并写审计、自动复检计数归零；205 条长列表在宿主滚动容器内可滚动触底、确认按钮像素可见（getBoundingClientRect）；设置屏内部 0 嵌套 ScrollView（宿主负责滚动）。
  4. ANTIGRAVITY_HOME 覆盖根 parity（派单 100-A G1-03）：注入 env 权威 → 注入 home 沙箱不逃逸真实 env → 真实 process.env → homedir 默认；扫描/brain/jetbox/批量预探针全部跟随覆盖根，默认根 fixture 行为不变（与 dsh/claude/opencode 的 *_HOME 镜像同构）。
  5. projectless 一致性（派单 100-A G1-05，宿主 0.22.0 COMPAT 门控）：托管 lean 连接 opt-in projectless_workspaces；完整性关键的全量活跃列表与工作区状态读取统一路由同一 opted-in 连接（createPaseoApi(leanClient)），context.paseo 保留给 hooks/config/hosts/单目标 refresh；未 opt-in 客户端收 remove 降级/过滤、opt-in 收完整 upsert（替身忠实宿主 compat 源码）；projectless 活跃会话进入共享保护（layer-2 残留排除、layer-3 硬删拒绝、清理 provider_shared），归档 projectless 会话可观察并可清理；跨主机 hosts.client 远端读取为宿主控制的上游边界（如实注明，不自建绕行）。
  6. 宿主底线 >=0.22.4（派单 207-D ASC-04/X-01 抬升，原 137-A C1 >=0.22.2 / 100-A >=0.22.0）：0.22.4/0.23.0/1.0.0 可用，0.22.3 及以下拒绝（`paseo-plugin.json requirements.paseo`、compatibility 测试与 OVERVIEW 现时态同步；SDK 三包及传递 relay 精确锁定 0.22.4）。
  7. 慢快照不饿死首个批量硬删目标（`G1-ASC-04`）：`reconciler.ts` 将 `hardDeletesStarted` 递增从前置收集循环移至实际发起删除执行边界，确保首个 `brain_orphan` 或 `zero_step` 目标永不饿死。
  8. 派单 137-A S8（brain 根符号链接/junction 防逃逸，audit-136-z1）：scan/delete 前 `lstat(<root>/brain)` 拒绝任何符号链接/junction，且 `realBrainDir` 必须严格包含于 `realpath(baseDir)` 内；指向数据根外部的链接根 → 扫描拒报 brain_orphan 并带 escape guard 警告、确认式手动修复 fail-closed 拒绝且外部用户数据完好；指向数据根内部的链接亦一律拒绝（fail-closed）；正常真实 brain 根扫描/删除行为不变。
- 验证级别：`auto`
- 自动化验证：
  - `server/audit/reconciler.test.ts` :: `refuses residual hard deletion without confirmation even with an empty queue`
  - `server/audit/reconciler.test.ts` :: `ephemeral execution refuses when the live agent list is unavailable (fail-closed)`
  - `server/audit/reconciler.test.ts` :: `residual repair dequeues on deleted/missing and writes the audit`
  - `tests/ui-browser/verify-ui.mjs` :: `hard delete: dry-run preview changes nothing, cancel keeps targets, confirm deletes with audit`
  - `tests/ui-browser/verify-ui.mjs` :: `205-item long list scrolls in the host container and confirm buttons stay pixel-visible`
  - `tests/ui-browser/verify-ui.mjs` :: `settings screen renders in the host PageLayout with zero nested ScrollView`
  - `server/adapters/antigravity-root.test.ts` :: `scanEphemeralOrphans finds all three classes in the override root`
  - `server/adapters/antigravity-root.test.ts` :: `deleteNativeBatch pre/post probes read the override root (deleted, never false missing)`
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
  - `server/audit/reconciler-execution-guard.test.ts` :: `G1-ASC-04: slow snapshot with a single brain_orphan still executes the first target`
  - `server/audit/reconciler-execution-guard.test.ts` :: `G1-ASC-04: slow snapshot with a single zero_step target still executes the first target`
  - `server/audit/reconciler-execution-guard.test.ts` :: `G1-ASC-04: slow snapshot with 1 brain_orphan + 1 zero_step executes the first and budget-skips the second`
  - `server/adapters/antigravity-brain-escape.test.ts` :: `S8-U1: scan refuses a junction/symlink brain root pointing outside`
  - `server/adapters/antigravity-brain-escape.test.ts` :: `S8-U2: confirmed manual repair refuses a junction/symlink brain root`
  - `server/adapters/antigravity-brain-escape.test.ts` :: `S8-U3: even a junction pointing INSIDE the data root is refused fail-closed`
  - `server/adapters/antigravity-brain-escape.test.ts` :: `S8 control: a regular brain root still scans and deletes its stale orphan`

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
- 验证级别：`auto`（客户端真实渲染器交互 + 服务端单元/集成；真实浏览器既有 `verify:ui` 覆盖）
- 自动化验证：
  - `server/fix218a-redaction.test.ts` :: `display, display-error, log, audit and RPC diagnostic funnels`
  - `server/fix218a-redaction.test.ts` :: `asset multipliers and semver package coordinates stay readable`
  - `server/path-redaction-vectors.test.ts` :: `the copied fixture carries all 487 shared vectors`
  - `server/audit/fix218a-asc-z2-01-generation-binding.test.ts` :: `audit snapshot A vs current queue entry B: deletion is refused with re-preview prompt and B stays queued intact`
  - `server/audit/fix218a-asc-z2-01-generation-binding.test.ts` :: `preview fingerprint A vs current generation B: confirmation is refused, B is untouched; confirming B's own fingerprint succeeds`
  - `server/audit/fix218a-asc-z2-01-generation-binding.test.ts` :: `generation changes while the pre-delete live guard awaits: post-await recheck refuses before deleteNative`
  - `server/audit/fix218a-asc-z2-01-generation-binding.test.ts` :: `setError is generation-conditional: a delayed failure of A never overwrites newer generation B's lastError`
  - `server/service.test.ts` :: `ASC-Z2-02 (218-A): cancellation landing during the batch-phase recheck await starts ZERO deleteNativeBatch calls`
  - `client/cleanup-screen.test.tsx` :: `ASC-Z2-03 (218-A): rerender with a new host.id clears the old running operation when the new host probe returns null`
  - `client/cleanup-screen.test.tsx` :: `ASC-Z2-03 (218-A): rerender with a new host.id clears the old running operation when the new host probe returns a terminal snapshot`
  - `server/adapters/claude.test.ts` :: `ASC-Z2-04 (218-A): sibling rm failure keeps the unique transcript anchor so the retry finds it and cleans sibling + byproducts + transcript`
  - `tests/ui-browser/verify-ui.mjs` :: `running cleanup task: remount adoption, progress, cooperative cancel and continue`

### REQ-08：派单 220-A 阶段一 清理取消统一闸门与文档字节完整性
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 220-A 阶段一，依据 `artifacts/self-check-204/final-zero-219-z2.md` ASC-Z2-02-R1、ASC-Z2-05-R1）。**未发版**：仅改 dev 工作树，不提交/不推送，不改版本号（保持 `0.7.12`）。
- 原始需求：清理服务不得逐处零散补 if，须抽出统一取消闸门，使每个“await 复核之后、启动新的不可逆删除或派发新任务之前”的位置都必经它，覆盖全部分派前/并发任务/批量前/逐项回退复核；取消后不得再启动新的原生删除，已实际开始删除的目标仍正常收尾；OVERVIEW 218-A 条目恢复完整文字且四仓 Markdown 无控制字节损坏。
- 验收场景与真实宿主契约：
  1. `server/service.ts` 新增 `cancellationGate.isCancelled()/recheck(record)` 唯一闸门：`recheck` 在启动前与 `await recheckLiveBeforeDelete` 返回后均检查 `dependencies.signal?.aborted`，返回 cancelled/refused/ok 三态；主循环分派前、无持久化并发任务、Claude/DSH 并发任务、Antigravity 分片批前复核、批量未结算逐项回退共 5 处复核全部经该闸门；批量切片/批前/逐项回退/分发前的新删除前检查也统一经其 isCancelled；已由 `deleteNativeBatch` 实际结算目标不经过回退闸门，继续完成 Paseo 删除、settle 与审计（G1-ASC-01 既有测试保持绿）。
  2. 最坏时序①：Claude/DSH/外部 CLI/Antigravity 非批量（注入 `deleteProviderSession` 实际路由 registry）在首个分派前复核 await 中取消并返回 ok，断言 adapter `deleteNative` 调用 0、`deleteAgent` 0、结果未处理且 remainingIds 保留；Antigravity 批量在分片批前复核 await 中取消断言 `deleteNativeBatch` 与 `deleteNative` 均 0。
  3. 最坏时序②：Antigravity `deleteNativeBatch` 返回未结算触发逐项回退，在回退复核 await 中取消并返回 ok，断言逐项 `deleteNative` 0、无逐项 CLI 调用、原生文件与 SQLite 摘要行及 Paseo 记录保留、结果未处理；`server/service-cancel-gate.test.ts` 6 条 + `server/service-batch-fallback-guard.test.ts` 新增真实磁盘 1 条，旧代码 6 条红→修后全绿。
  4. `OVERVIEW.md` 218-A Unreleased 条目重写为完整 UTF-8 文本（恢复 `residualGenerations`、`remove/setError`、`file-history/tasks`、`artifacts/self-check-204/fix-218a/`）并与 `### v0.7.12` 之间保留空行；四仓全部 Markdown 字节扫描 31 文件，游离 CR 0、除 LF/TAB 外 C0 控制字符 0（既有 CRLF 成对换行保留）。
- 验证级别：`auto`
- 自动化验证：
  - `server/service-cancel-gate.test.ts` :: `Claude branch: cancel during recheck -> zero deleteNative calls, target remains unprocessed`
  - `server/service-cancel-gate.test.ts` :: `DSH branch: cancel during recheck -> zero deleteNative calls, target remains unprocessed`
  - `server/service-cancel-gate.test.ts` :: `external CLI branch (codex): cancel during recheck -> zero deleteNative calls, target remains unprocessed`
  - `server/service-cancel-gate.test.ts` :: `Antigravity non-batch branch (injected deleteProviderSession): cancel during recheck -> zero deleteNative calls`
  - `server/service-cancel-gate.test.ts` :: `Antigravity batch branch: cancel during the batch-phase recheck -> zero deleteNativeBatch and zero deleteNative calls`
  - `server/service-cancel-gate.test.ts` :: `Antigravity fallback worst case ②: batch leaves the target unsettled, cancel during the fallback recheck -> zero per-item deleteNative calls`
  - `server/service-batch-fallback-guard.test.ts` :: `worst case ②: batch unsettled + cancel during fallback recheck await -> per-item deleteNative 0, native files remain`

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
  - `server/fix218a-redaction.test.ts` :: `220-M display, display-error, log, audit and RPC diagnostic funnels mask quoted-@, domain-literal, Chinese-suffix and .mov exactly`
  - `server/path-redaction-vectors.test.ts` :: `the copied fixture carries all 487 shared vectors`

### REQ-10：派单 224-B 阶段一+阶段二 一致性修复取消闸门、旧残留指纹合同、复活出队告警节流与 224-M 母版同步
- 状态：`active`
- 来源：用户原始指令（2026-12-24 派单 224-B 阶段一/阶段二，依据 `artifacts/self-check-204/final-zero-224-z2.md` ASC-01/02/03、224-M 定稿母版与本仓 `fix-224b` 红绿证据）。**未发版**：阶段二仅提交并推送 `origin dev`，不改 main/tag/版本号（保持 `0.7.12`），不安装或重载插件。
- 原始需求：一致性修复的每个“只读复核 await 之后启动新删除或归档”位置必须与清理服务共用同一取消闸门，取消落地后不得启动新的副作用，也不得为未开始的工作写 repaired/deleted 或已删审计，已经实际开始的删除/归档仍允许收尾结算与审计；残留代际指纹 schema 必须兼容真实旧数据中的空 `provider`（v0.2.0 账本迁移）与空 `detectedAt`，且空 provider 条目不得因此被过滤或误删；复活出队持久化持续失败时告警必须按“会话 + 代次”节流，首条立即、之后每 60 秒最多一条并带被抑制次数，成功或代次变化重置，节流键表有界。
- 验收场景与真实宿主契约：
  1. **ASC-01**：抽出共用 `createCancellationGate(signal)`（`isCancelled` + `recheck(operation)`：await 前已取消直接 cancelled，await 返回后再查 aborted），`service.ts` 原 220-A 统一闸门改为组合该共用实现且既有 6 条取消回归保持绿；`reconciler.ts` 的残留删除、`deleteAndAudit`（非批量、perItem、CLI 批量失败与未结算回退共用）、非批量外层复核、brain/CLI 批前复核、两个归档分支的 `readArchiveList` 复核全部经闸门；取消恰好落在 guard 的 live-list await 内时 `deleteNative`/`deleteNativeBatch` 新调用为 0、队列条目不撤销不改错、结果无 repaired/deleted、审计 0 条；已启动的 archiveAgent/deleteNative 在调用中取消仍 repaired 并写审计；CLI 批量已发出的 `deleteNativeBatch` 允许收尾，仅未结算回退被闸门拦住。
  2. **ASC-02**：`residualGenerationSchema` 的 `provider` 与 `detectedAt` 改为普通非空校验宽松的 `z.string()`（与 `uncleanedNativeResidualSchema` 一致），`agentId`/`nativeSessionId` 保留 `.min(1)`（真实迁移均要求非空）；真实 v0.2.0 `ledger.json` 的 `pending_retry` 条目迁移后 `provider:""` 在 dry-run 输出 `residualGenerations` 中保留原值，经 `consistencyRepairRpc.output.parse`、`operationSnapshotSchema.parse` 与确认输入 `consistencyRepairRpc.input.parse` 全部成功；执行确认时空 provider 条目因无适配器报 `Provider deletion unsupported` 并留在真实队列/磁盘，不被误删，正常 dsh 条目指纹与原删除行为不削弱；手写旧队列 `detectedAt:""` 同样 dry-run 并解析通过。
  3. **ASC-03**：`server/state/warning-throttle.ts` 新增按 (agentId, 代次) 的有界 LRU 告警节流（默认 64 键、60 秒窗口，优先使用 store 代次令牌比较，无令牌时按代次字段），`session-observer.ts` 持久化 remove 失败仅在允许时 `log.warn("[session-observer] resurrection dequeue failed", ...)`，首条无后缀，窗口到期输出 `[throttled: N suppressed, total M]`，窗口内被抑制的告警不落日志；remove 成功或捕获代次不再是当前队列代次时清除该状态，新代次首次失败立即告警；70 个不同会话持续失败时最旧键被淘汰、最近键仍被节流，内存有界。
  4. **阶段二 224-M 精准同步与零窗口边界**：`warning-throttle.ts` 的发散条件改为 `nowMs - existing.lastEmittedAt >= intervalMs`，`intervalMs:0` 时同一毫秒的连续失败也逐条 `emit:true`（不再被 `intervalMs > 0` 误抑制）；`fix224b-asc-warning-throttle.test.ts` 新增零窗口断言（旧条件红 → 修后绿）。仅经 `node scripts/sync-gates.mjs --apply --repos archived-session-cleanup,ctrl-click-explorer,paseo-mobile-file-open` 精准同步 224-M 定稿母版 `shared/private-text-redaction.ts`（SHA-256 `615c3d…`）与 475 条共享向量（SHA-256 `728c35…`，新增 31 条 `d224-*` 混合文字 IDN/punycode/版本前缀/com1 类末标签/非邮箱预发布版本向量）；`server/path-redaction-vectors.test.ts` 计数/标题更新 475、`NON_PATH_VECTOR` 增列 `d224-`，旧断言在 475 向量母版上先红 28 项（计数与 31 条中 27 条被 path-only 误跑）→ 更新后 2453/2453 绿；既有 `fix218a-redaction`、`email-redaction-regression`、`private-redaction-adoption` 及全部生产出口对 224-M 契约零修改通过，确认新收紧仅整封遮蔽邮箱、未误伤正常业务文本（`d224-nonemail-*` 非邮箱预发布版本与既有 `icon@2x.webp`/`left-pad@1.3.0-rc` 保持可读）。
- 验证级别：`auto`
- 自动化验证：
  - `server/audit/fix224b-asc-cancellation-gate.test.ts` :: `residual branch: abort during verifyLiveBeforeHardDelete's live-list read starts no deleteNative and writes no audit`
  - `server/audit/fix224b-asc-cancellation-gate.test.ts` :: `ephemeral non-batch branch: abort inside deleteAndAudit's guard starts no deleteNative and writes no audit`
  - `server/audit/fix224b-asc-cancellation-gate.test.ts` :: `ephemeral non-batch branch: abort inside the outer pre-check await starts no deleteNative`
  - `server/audit/fix224b-asc-cancellation-gate.test.ts` :: `batch-mode perItem branch: abort during deleteAndAudit's guard starts no deleteNative`
  - `server/audit/fix224b-asc-cancellation-gate.test.ts` :: `orphanWorkspaceAgents: abort during readArchiveList starts no archiveAgent and writes no audit`
  - `server/audit/fix224b-asc-cancellation-gate.test.ts` :: `crossHostOrphanChildren: abort during readArchiveList starts no archiveAgent and writes no audit`
  - `server/audit/fix224b-asc-cancellation-gate.test.ts` :: `already-started archiveAgent still settles and audits after cancellation lands mid-call`
  - `server/audit/fix224b-asc-cancellation-gate.test.ts` :: `already-started residual deleteNative still dequeues and audits after cancellation lands mid-call`
  - `server/audit/fix224b-asc-legacy-residual-contract.test.ts` :: `residualGenerationSchema and the RPC output/input/snapshot contracts accept empty provider and detectedAt while keeping non-empty identity`
  - `server/audit/fix224b-asc-legacy-residual-contract.test.ts` :: `a residual migrated from the real v0.2.0 ledger (provider:'') flows through runConsistencyRepair output, both SDK contracts, and confirmation without being deleted`
  - `server/audit/fix224b-asc-legacy-residual-contract.test.ts` :: `a persisted queue entry with empty detectedAt still previews and parses through the output contracts`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `persistent persistence failure warns immediately, then at most once per 60s with the suppressed count`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `success resets the streak so a later failure warns immediately again`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `a newer generation of the same session warns immediately instead of inheriting the old throttle`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `the throttle key table is bounded: the oldest session is evicted while recent sessions stay throttled`
  - `server/state/fix224b-asc-warning-throttle.test.ts` :: `intervalMs: 0 never suppresses a repeated failure, even within the same millisecond`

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
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `two failed retries keep the Paseo record and residue; only the clean third retry reports missing and deletes it`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `CLI says not found but the DB row survives: throws still-present, never returns missing, touches no storage and keeps the Paseo record`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `CLI says not found, DB row is really gone and storage cleanup succeeds: all session residue is removed before missing is returned`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `CLI says not found while the DB cannot be verified: fails closed as unverified, never missing`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `a mid-cleanup failure on part/<msgId> keeps message/<sid> as the retry index; the not-found retry still fails until the obstacle is cleared, then cleans every part before missing`
  - `server/adapters/fix228b-asc-opencode-retry.test.ts` :: `deleteProviderSession propagates an adapter failure that merely mentions a missing-session phrase`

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
  - `server/path-redaction-vectors.test.ts` :: `the copied fixture carries all 487 shared vectors`

## 非目标与显式取舍

- 不恢复（unarchive）已归档会话：v0.6.0 起按用户决定移除恢复流程，Paseo 核心负责 unarchiving（OVERVIEW.md 批注 5）。
- 不删除工作目录：清理只删 provider 原生会话数据与 Paseo 记录，工作目录永不删除（OVERVIEW.md「Working directories are never deleted」）。
- 退役/未知 provider 报 unsupported 并保留：Devin adapter 已于 2026-12-16 移除；不做无硬删除能力 provider 的原生删除。
- DSH rc.3 可选 SQLite 会话后端（sessions/.segments/sessions.sqlite）存在时 deleteNative fail-closed 拒绝、扫描暂缓并带 warning，不猜测删除（CL-F5）。

## 需求变更记录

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
