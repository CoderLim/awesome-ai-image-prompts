# 提示词数据同步技术方案（最终简化版）

> 状态：单向同步及 P0 进程内增量同步已实现；P0 的真实生产验证需在部署后执行。
> 范围：只负责 GitHub → Cloudflare D1 / R2 的单向数据同步。不涉及网站 API、页面、SEO、生成器或用户行为数据。

## 1. 目标与原则

- GitHub 是唯一内容源；沿用现有采集、分类、去重和本地人工审核，不再建设另一套内容管理系统。
- D1 保存结构化提示词，R2 保存获准分发的媒体及缩略图。
- 图片、视频共用一张 `prompts` 表；当前只实现图片同步，预留视频数据结构。
- 全量读取有效源数据和 D1 实际状态，在内存中比较，仅 UPSERT 变化行，最后删除失效记录；未变化数据不写 D1、不访问 R2。
- 接受同步期间短暂的数据不一致，不需要原子版本发布；失败后从完整目标快照及 D1 实际状态重新计算差异，不依赖 Git diff 或上次提交成功。
- 不引入 gallery_state、版本号、发布指针、快照表、资产登记表、运行记录表、分布式锁、租约、状态机、独立对账任务或自动媒体垃圾回收。

## 2. 数据来源与导出

从当前 main 的完整工作树读取数据，而非逐个调用 GitHub Raw。

- `data/index/*.json`：原始案例及完整 `prompt.original`、`sourcePreview.images`、来源和权利信息。
- `data/governance/canonical.json`：最终 canonical ID 集合。
- `data/governance/cases.json`：治理后的分类、可见性和重复映射。
- `data/taxonomy.json`：分类定义。
- `data/review/exclusions.json`、`data/review/featured.json`：持久化人工排除与精选选择。
- 以现有 build/governance 输出及其实际规则为准，复用现有逻辑；不要另写一套去重、分类或精选规则。精选 null、空数组及有序数组的语义沿用现有实现。

执行现有 build/check，确认输入分片完整、canonical ID 唯一且可解析，再导出目标数据。保留完整原始 Prompt 格式、作者和原始来源；缺失作者可为空，不编造模型、描述、图片角色或输入要求。不得将原始未审核数据、排除数据、重复案例直接同步。

**公开展示规则**：只取决于内容审核状态。`reviewStatus === 'approved'` 才进入导出与 Cloudflare 同步；`pending` / `rejected` 不同步。不再保留来源授权 / 发布资格作为额外卡点。导出记录的 `author.publicationStatus` 统一写为 `cleared`，以兼容现有消费端过滤。人工图片审核仅作为可选质量筛选与精选，不是发布前必经环节。

## 3. D1：一张表

使用独立的公共内容数据库（建议名称 `prompts-db`，实际 ID 和名称配置时确定），不与订单、积分等业务表混用。

```sql
CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  prompt TEXT NOT NULL,
  category TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
  input_mode TEXT NOT NULL,
  model TEXT,
  media TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(media)),
  author TEXT CHECK (author IS NULL OR json_valid(author)),
  source_url TEXT NOT NULL,
  featured INTEGER NOT NULL DEFAULT 0 CHECK (featured IN (0, 1)),
  featured_rank INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS prompts_type_slug
  ON prompts(media_type, slug);
CREATE INDEX IF NOT EXISTS prompts_type_category
  ON prompts(media_type, category);
CREATE INDEX IF NOT EXISTS prompts_type_featured
  ON prompts(media_type, featured, featured_rank);
```

- ID 沿用当前图片案例的稳定 ID；未来视频 ID 使用不冲突的命名空间（例如 video- 前缀），禁止跨类型覆盖。slug 默认使用稳定 ID，不因标题/分类变化而改变。
- media_type 表示最终输出类型，当前固定 image。input_mode 保留现有 text-to-image、reference-to-image、image-editing、unknown；未来扩展 text-to-video、image-to-video、video-to-video、reference-to-video。
- category 是治理后的分类 key；一级图片分组沿用现有 input_mode 与 galleryView 的映射（包括 unknown），不再冗余保存 gallery 字段。
- tags、media、author 为 JSON 序列化后的 TEXT。featured 为 0/1；featured_rank 可空，人工精选按勾选顺序递增，展示时倒序（最近精选优先）。created_at 为首次 D1 插入时间（Unix 毫秒），冲突更新不覆盖；迁移前历史记录为 0（未知），同批以 ID 稳定排序。updated_at 为最近业务内容变更时间（不是原帖发布日期）：新增、修改业务字段、媒体 URL/类型/角色/顺序变化时刷新；纯派生媒体修复及同 URL 强制刷新不改变该值。无变化不 UPSERT。历史时间戳不回填。消费端列表使用 created_at 及 featured_rank 排序，不依赖每次刷新 updated_at。
- UPSERT 按 id；执行前校验同 ID 不得属于其他 media_type，SQL 再以 WHERE prompts.media_type = excluded.media_type 防止跨类型更新。
- 不增加业务表、版本字段、content_hash 或 media_hash 字段。分页读取完整业务字段后在进程内标准化比较；忽略时间戳和媒体派生字段的业务差异，对派生字段另行校验。

### 3.1 通用媒体 JSON

```ts
type PromptMedia = {
  type: 'image' | 'video';
  role: 'input' | 'output' | 'source-media';
  originalUrl: string;
  key: string;
  thumbnailKey?: string;
  width?: number;
  height?: number;
  duration?: number; // 视频秒数
};
```

数组顺序保留原始来源顺序及已有治理结果，角色未知时保留 source-media；不要将示例结果误标为输入图。当前图片处理成功后应记录实际尺寸和缩略图 key。未来视频案例可以同时包含参考图片、视频结果及封面，媒体的 type 与提示词 media_type 不必相同。暂不实现视频采集、处理或上传。

## 4. R2：增量媒体同步

生产工作流固定 bucket 名为 `prompt-media`。对象结构：

```text
images/originals/<sha256>.<ext>
images/thumbnails/v1/<sha256>.webp
videos/originals/<sha256>.<ext>   # 预留
videos/thumbnails/v1/<sha256>.webp # 预留
```

- 先读取 D1 当前同类型案例的媒体映射；普通同步按媒体类型和原始 URL 复用已解析媒体。校验原图和缩略图 key 路径及匹配的 SHA-256、正整数宽高、允许的来源 URL；记录级校验 URL/类型多重集合（含重复项）。优先复用当前记录，再用跨记录缓存。无效媒体不得进入缓存。角色/顺序变化按导出顺序重组已解析媒体，不访问 R2。
- URL 新增、变化、派生字段缺失且无有效缓存，或显式 force-media-refresh 时，下载源文件，校验实际格式、大小、尺寸及可解码性，计算原文件 SHA-256。使用实际文件格式确定扩展名；生成保持宽高比的 WebP 缩略图（建议最长边 640px、不放大，作为实现默认值）。
- 相同内容使用相同 key，已存在的对象不重复上传。缩略图策略变化时调整路径版本；此 v1 是图片处理规则版本，不是数据发布版本。
- 普通同步信任 D1 中完整的媒体信息，不为既有资源发 R2 HEAD；因此不能检测外部删除 R2 对象或同 URL 内容变更。通过手动 --force-media-refresh 重新下载（同一次运行同 URL 成功刷新后复用），再检查/按需上传内容寻址对象。此模式不等于强制重新 PUT。Verify/Repair 独立入口不属于 P0。
- 上传完成并确认对象存在后，才能将该媒体引用写入 D1。下载/上传失败的新增案例跳过，已有案例保留旧记录；本次同步标记失败且不得执行普通批量删除。下次按 D1 实际状态重新计算增量差异。
- 普通下架只删除 D1 记录，不自动删除 R2 对象；存储治理以后按需增加。涉及权利撤回的案例立即下架，若媒体不再有合法引用，应及时清理对应 R2 对象及已知缓存；共享对象先核对其他合法引用，不能误删。

## 5. 同步流程

```ts
async function sync(mediaType = 'image') {
  const records = exportGallery().records;
  validateCompleteExport(records, mediaType);
  const existing = await loadExistingPrompts(mediaType);
  await assertNoCrossTypeIdCollisions(records, mediaType);
  const plan = buildSyncPlan(records, existing);
  checkDeletionSafety(plan);

  // unchanged 跳过；metadataUpdated 仅重组已解析 media 并写 D1。
  // inserted/mediaUpdated 按需复用媒体或 prepare 新资源。
  const { changed, repairs, failures } = await prepareChanges(plan);
  await upsertPromptsInBatches(changed);
  await upsertPromptsInBatches(repairs, { preserveUpdatedAt: true });
  if (failures.length) throw new Error('Media sync incomplete');

  // 部分同步/skip-delete 不删除；完整同步执行受保护的删除。
  await deleteAllowedStaleRows(plan);
  const final = await loadExistingPrompts(mediaType);
  assertNoRemainingBusinessOrMediaDifferences(records, final);
}
```

以上为逻辑示意；实现时删除计划及其安全检查尽量在普通写入前完成。权利撤回需要可信明确的治理/权限记录，不能凭下载失败推断，也不能因普通删除保护而延迟。

| 源数据操作 | 同步行为 |
| --- | --- |
| 新增案例 | 准备媒体，UPSERT 新记录 |
| 修改 Prompt、标题、分类、标签、精选 | 仅 UPSERT 实际受影响 ID，保留解析后的媒体；0 R2 请求 |
| 替换/新增媒体 | 优先复用有效 URL，必要时上传新资源，更新 media |
| 人工删除、去重淘汰 | 完整同步后删除目标类型失效 ID |
| 恢复案例 | 再次 UPSERT，已有 R2 资源可复用 |
| 重复执行 | 0 业务 UPSERT、0 R2 请求（无业务变更且媒体信息完整） |
| 执行失败 | 已完成的普通写入允许保留，下次重新比较 D1 实况；禁止普通删除 |

所有读取及删除按 media_type 隔离。即使当前全部是图片，也不得使用全表 TRUNCATE 或未限定类型的 DELETE。删除 ID 从完整有效导出集合与现有同类型 ID 的差集计算，不能从本次图片上传成功的子集计算。未来不同类型独立同步时不会互相删数据。

D1 使用参数化 SQL、分批执行；按实际 D1 请求、SQL 参数和批处理限制控制批大小，不能构造一个包含所有案例的巨型 SQL。网络暂时错误有限次重试，永久错误记录并退出非零。相同输入重跑最终业务内容一致，且无变化时不更新时间戳。最终校验重新读取 D1，通过同一个差异计划验证目标业务字段和媒体本地完整性；完整同步同时验证 ID 集合，limit/skip-delete 只校验本次目标行。无断点续传、事务跨 R2/D1、版本回滚、软删除或历史修订管理；需要恢复内容时恢复 GitHub 数据并重跑。

## 6. GitHub Actions 与文件结构

```text
scripts/export-gallery.mjs
scripts/sync-gallery.mjs
migrations/0001_prompts.sql
.github/workflows/sync-gallery.yml
```

- export-gallery：基于现有本地数据和治理逻辑导出、校验、记录资格排除；不自动重新抓取第三方来源。
- sync-gallery：读取 D1、同步 R2、批量 UPSERT、普通失效删除、日志；支持 dry-run（只读，不写 D1/R2）、force-media-refresh。
- migration：初始化一张表及索引，由人工配置数据库时执行；同步时检查并幂等添加 created_at 及索引（非破坏性迁移），dry-run 不写入。
- workflow：main 上相关数据、治理、同步代码变化时触发；支持 workflow_dispatch 手动重跑、dry-run、媒体刷新及明确允许大规模普通删除的选项。
- 所有生产同步走同一个 concurrency group，cancel-in-progress: false。获得执行资格后 checkout 最新 main，避免排队旧提交覆盖新数据。运行期间若 main 再次变化，允许本轮完成，下一轮同步最新内容；不要部署其他并行写入脚本。
- 使用 Node.js 22+，复用现有 npm run build / npm run check。媒体工具和 Cloudflare 客户端按实现需要选择；不新增独立后台服务。
- Cloudflare account ID、D1 database ID 等非密钥配置使用 Actions Variables；R2 bucket 名在工作流中固定为 `prompt-media`；D1 API token 和 R2 凭据使用最小权限 Secrets（限制目标资源，能限制时按 bucket 限制）。不提交凭据、不打印签名或密钥。
- 现有 upstream sync.yml 的采集与 PR 流程保持不变；只同步已进入 main 的内容。

日志记录源 commit、媒体类型、导出/现有数量、inserted/metadataUpdated/mediaUpdated/unchanged/deleted 分类、删除保护、准备进度、UPSERT/DELETE 行数、D1 查询/写入批次、媒体复用/失败、下载尝试及 R2 HEAD/PUT CLI 调用次数、最终差异及累计耗时。AWS CLI 内部重试不可见；这些计数不是内部 HTTP 请求总数。GitHub Actions 日志足够，无需数据库任务记录表。异常普通删除保护默认可设为超过现有同类型记录的 20% 或非空变空，需要手动确认；首次空数据库导入不受比例影响。明确权利撤回不受此保护阻塞。没有自动定期对账；手动重跑本身就是对账。

## 7. 实施与验收

1. 确认现有治理、审核、精选及权利数据的具体 schema，完成导出器及测试。
2. 配置独立 D1 / R2、最小权限凭据，执行迁移；先 dry-run 查看资格排除和差异。
3. 完成 R2 处理与 D1 批量同步；使用隔离测试资源跑集成测试。
4. 配置 main 自动触发；确认首次实际同步结果，不假定全部仓库案例都可发布。

必测场景：

- 新增、修改完整 Prompt、分类调整、精选排序、取消精选、人工删除、去重淘汰及恢复均能同步。
- 重复执行同一输入无业务写入及 R2 请求；元数据和角色/顺序修改只写受影响行；URL 变化及强制刷新可更新；派生修复保留 updated_at。
- 部分图片失败、D1 批次失败、源分片缺失、空/异常缩小导出时，不执行普通失效删除；重跑可恢复。
- 无权利依据的文本或媒体不进入发布集合；明确撤回能及时下架。
- 模拟 video 数据后运行 image 同步，不改变 video 记录；跨类型 ID 碰撞必须拒绝。
- 同一 workflow 连续提交与手动重跑不导致旧任务覆盖最新 main；dry-run 不写入任何云资源。
- 最终 D1 指定类型的 ID 集合及业务字段与完整有效导出一致，媒体 key/尺寸本地校验通过；新处理的对象确认存在后才写 D1。普通同步不证明旧 R2 对象仍物理存在。

## 8. 明确不做

上层网站调用、页面、搜索、SEO、用户数据；视频实际处理；发布快照和 gallery_state；增量记录修订、任务数据库、复杂分布式协调；自动 R2 GC 和定期对账。

最终交付是可重复执行的单向数据发布脚本、一张 D1 表和一个自动化 workflow。接受同步期间短暂缺失或新旧混合；不接受误删全表、跨类型覆盖、无资格发布或引用未上传资源。

## 9. 实施配置与操作

代码已在本仓库实现；云端首次执行仍需配置资源并完成验证。

1. 在 Cloudflare 创建独立 D1（建议 prompts-db）及 R2 bucket（建议 prompt-media）。用 D1 控制台执行 `migrations/0001_prompts.sql`，不要在业务数据库执行。
2. 仓库 Settings → Secrets and variables → Actions：
   - Variables：`CLOUDFLARE_ACCOUNT_ID`、`GALLERY_D1_DATABASE_ID`。R2 bucket 已固定为 `prompt-media`，无需配置额外变量。
   - Secrets：`GALLERY_D1_API_TOKEN`（目标 D1 读写）、`GALLERY_R2_ACCESS_KEY_ID`、`GALLERY_R2_SECRET_ACCESS_KEY`（目标 bucket 对象读写）。
   - 无需额外启用变量。创建资源、执行迁移并配置上述两项 Variables 和三项 Secrets 后，main 上数据、脚本或迁移文件变化将自动触发正式同步。仅修改工作流或文档不会触发同步；首次请手动执行 dry_run=true。如需暂停自动同步，直接 Disable workflow。
3. 手动运行 Sync prompt gallery，保持 dry_run=true，核对数量、差异分类和删除计划；此模式仅查询 D1，不下载媒体或写入 D1/R2。首次确认后手动关闭 dry_run 正式同步。
4. 同步失败可直接重跑。需要重新下载媒体时开启 force_media_refresh；大规模普通删除必须检查计划后显式开启 allow_large_delete。
5. 本地只检查导出：`node scripts/export-gallery.mjs` 或 `node scripts/sync-gallery.mjs --export-only`，均不需要云端凭据。生产写入仅走同一 Actions workflow。

实现说明：
- D1 使用参数化 REST SQL，每次最多 5 条 UPSERT（17 列、85 个绑定参数）；不写未变化行，纯派生修复批次不修改 updated_at；R2 使用 AWS CLI S3 兼容 API，图片通过 Pillow 11.3.0 校验、缩略图压缩。不新增 npm 运行时依赖。
- 手工精选完整列表全部同步，README 的 30 条展示上限不限制 D1；legacy null 自动精选沿用现有 README 选择逻辑。缺失描述/模型时为空。
- 公开展示仅取决于内容审核状态（approved）。授权及归属元数据仍保留在 author JSON 中，但不再作为发布门槛。实际可导出数量以运行结果为准。
- 权利撤回先下架已知失去许可的记录并检查 D1 图片/视频引用再清理 R2。如果撤回删除失败，Actions 日志保存候选对象 key；人工再次检查两种类型全部引用后重试 R2 删除，必要时清理已知 CDN 缓存。普通下架不做 R2 清理。
- 目前可处理 JPEG、PNG、WebP 和 GIF，单文件上限 25 MiB，缩略图最长边 640px；其他格式明确报错，不会将失败当成已同步。
- `npm test` 包含同步流程的模拟适配器测试和 SQLite 迁移测试；真实 D1/R2 集成验证需配置隔离测试资源。不能把模拟测试当作生产同步成功。
