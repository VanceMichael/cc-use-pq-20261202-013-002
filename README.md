# 算力租用与用量结算台

面向租用方、机房供应商和财务的本地后端。租用方选定资源规格、租用时段和费用上限，服务用短期报价保留名额。企业接受后才承诺资金。供应方登记实际执行与用量，财务按已确认的价格和实报用量结算。除原有单池订单外，还支持把计算卡池与预处理设备池在一个请求中成组约定、原子确认、双方就绪后共同启动并分别计量结账。示例使用合成数据。

## 运行

使用 Node.js 20 或更新版本及 npm 锁文件。依赖已安装后运行 `npm run build`、`npm start`，默认监听本机 3000 端口。可用 `PORT` 指定端口，用 `DESK_FILE` 指定本地状态文件。每个文件由一个服务进程管理，支持同进程并发请求和重启恢复。可以用 `npm test` 执行业务测试，用 `npm run demo` 执行一次真实 HTTP 办理流程，演示数据保存在临时目录。

本机可信调用端提供 `X-Desk-Role` 与 `X-Desk-User`。角色为 dispatcher、supplier、tenant、finance。独立业务系统如需公开访问，可以在有身份验证的可信网关后接入。每个写请求使用 JSON 并提供 `Idempotency-Key`，重试时保持相同角色、编号和内容。响应有 `result` 与 `revision`，写请求另有 `replayed`。失败响应包含 `code` 和 `message`。时间输入用 UTC 整分钟，如 `2026-12-10T12:00:00Z`，输出时间使用 Unix 分钟。时段含起点、截止时刻不计。金额以分为单位，资源用量以设备数乘分钟记录。

## 办理入口

| 办理内容 | 入口 | 准备或结果 |
| --- | --- | --- |
| 资源与价格 | `POST /pools`、`POST /pools/{id}/tariffs` | 按供应方、区域和规格登记库存与生效价目。一个价目覆盖完整报价窗口。 |
| 库存与计划 | `GET /market`、`GET /market/alternatives`、`GET /pools/{id}/forecast` | 可按连续时段查可租库存。推荐同时检查价目、费用上限与付款能力。 |
| 机构维护 | `POST /pools/{id}/maintenance`、`POST /pools/{id}/state` | 有正式占用的维护申请被拒绝，受影响且未签的报价撤回。停止接单后，已确认的订单仍可开始。 |
| 故障 | `POST /pools/{id}/incidents`、`POST /orders/{id}/close-fault` | 故障暂停报价和启动，可用故障时刻关闭受影响订单。保留前段有效实报用量，免办理费。 |
| 资金 | `POST /wallets`、`POST /wallets/{tenant}/credit`、`POST /vouchers` | 算力券限企业、地区与期限。确认时先承诺券额，再承诺账户余额。 |
| 报价和确认 | `POST /quotes`、`POST /quotes/{id}/confirm` | 确认重新校验资金、报价时效及库存。之后的价目替换和撤券不改变已确认承诺。 |
| 成组申请 | `POST /groups`、`GET /groups`、`GET /groups/{id}` | 一个请求约定两条资源腿（计算卡池与预处理设备池，可同供应方或不同供应方）和共同可开始窗口；同时给出各池预留时段、价格与各自报价有效期，两腿占位同一事务。 |
| 成组确认与收场 | `POST /groups/{id}/confirm`、`POST /groups/{id}/cancel` | 两腿报价全部有效、库存可订且整组资金足时才生成**一份**成组承诺；任一腿到期或余额不足，另一腿不会被扣成正式订单。启动前可由企业撤销。 |
| 成组就绪与启动 | `POST /groups/{id}/legs/{key}/ready`、`POST /groups/{id}/start`、`POST /groups/{id}/legs/{key}/unavailable` | 两个供应方分别登记就绪；两腿齐备且共同起点落在约定窗口内才统一启动，计量从共同起点开始。一方报无法启动则整组结束、释放可再售库存并保留就绪与办理记录；窗口届满未齐备由 sweep 收尾。 |
| 成组计量与结账 | `POST /groups/{id}/legs/{key}/close-service`、`POST /groups/{id}/legs/{key}/readings`、`POST /groups/{id}/legs/{key}/invoice`、`GET /groups/{id}/history` | 两腿用量分别回报、核对、出各自回执，仍受整组已确认总价约束；供应方经 `GET /groups/{id}` 与 `GET /invoices/{receipt}` 只读回自己的腿。 |
| 启停和回报 | `POST /orders/{id}/activate`、`POST /orders/{id}/close-service`、`POST /orders/{id}/readings` | 可乱序回报，区间不能重叠。空闲时间也以零用量回报。 |
| 批量回报 | `POST /meter-reports`、`GET /meter-reports/missing` | 同一供应商批量送达，出现无效项时整批退回。可查看已经结束而尚未送达的区间。 |
| 财务 | `POST /orders/{id}/invoice`、`GET /invoices/{receipt}`、`GET /operations/reconcile` | 完整计量后按实付扣款并释放剩余预留。可分别按回单、钱包和供应方对账。 |
| 审计与待办 | `GET /quotes/{id}/history`、`GET /operations/audit`、`GET /operations/pending` | 回查报价、确认、实际履约、计量、回单以及下一步操作。 |

## 成组租用（两池一体）

模拟任务常同时需要一池计算卡和一池预处理设备。`POST /groups` 在**一个请求**中提交两条资源腿（`legs` 恰好两项，各含 `key`、`poolId`、`units`、`timeout`）和共同窗口 `start/end`（UTC 整分钟，半开区间），并可带整单 `maximum` 与一张同地区 `voucherId`。两条腿可以指向同一供应方的两个池，也可以指向不同供应方；系统在同一事务内按各池自己的价目算出预留时段与价格（`legs[].price`、`legs[].start/end`、`legs[].expiresAt`），并同时放置两条库存占位。两腿的 `timeout` 可以不同，因此两份报价的有效期可以不同。

办理状态与承诺规则：

- `phase` 依次为 `quoted` → `confirmed` → `running` → `settling` → `settled`；异常收场为 `failed`（`endReason` 为 `quote_expired`、`window_missed`、`supplier_unavailable`、`incident`、`pool_blocked`）或 `cancelled`（`tenant_cancelled`）。
- 制作方用 `GET /groups/{id}`（或 `GET /groups?phase=`）看到的 `stage` 只有三种业务含义：`waiting_other`（还在等另一池就绪）、`available`（两腿已齐备并开始）、`ended`（因无法兑现而结束）；另有 `awaiting_confirmation`、`settling`、`completed`、`cancelled` 等如实状态。
- `POST /groups/{id}/confirm` 重新校验两腿报价时效、占位有效性、故障/维护与整组资金，然后只在资金账上建立**一个**以成组编号命名的承诺（`commitment.ceiling` 为两腿报价上限之和）。任一腿已届期或余额不足，整次确认失败且不产生任何正式占用或扣款；失败原因分别为 `group_quote_inactive`、`insufficient_credit` 等。
- 确认后两个供应方各自调用 `POST /groups/{id}/legs/{key}/ready`（路径别名 `/prepare`）登记准备情况，说明可带 `note`。共同起点锚定为 `max(约定窗口起点, 各腿就绪时刻)`：若第二份就绪使共同起点达到或超过窗口截止，整组按 `window_missed` 结束；若双方在窗口开启前就绪，可由 `POST /groups/{id}/start`（或 `POST /operations/groups-sweep`、`/operations/expire`）在窗口开启后统一启动。启动时两条腿的计量表都从**同一共同起点**起算，因此“尚未同时可用”的时间不会进入任何生产用量。
- 一方已就绪、另一方调用 `POST /groups/{id}/legs/{key}/unavailable`（别名 `/cannot-start`、`/decline`）说明无法按约启动时，成组立即结束：两腿库存占位/正式占用全部释放为可再次出售，单份承诺全额解除；已就绪时刻、说明和 `GET /groups/{id}/history` 中的办理记录保留。窗口届满仍未齐备的成组由调度 sweep 以 `window_missed` 收尾。
- 运行中两腿分别 `close-service` 与 `readings`（也可继续使用各自的计量回执），实际资源分钟量可以不同且区间互不重叠；财务对每条腿调用 `POST /groups/{id}/legs/{key}/invoice`，各出一张回执，按该腿价目与实报用量结算，并在**同一个**成组承诺内分摊钱包与券额；两腿都出账后成组 `settled`。每腿费用不超过该腿报价上限，合计自然受企业确认的整组总价约束。
- 权限与读回：租户只能操作自己的成组；供应方只能登记/回报自己供应的腿，`GET /groups` 与 `GET /groups/{id}` 对供应方只返回其参与的腿且不返回承诺资金明细；`GET /invoices/{receipt}` 同样按腿隔离，供应方只能读到自己那张回执。`GET /operations/pending` 的 `groups` 段给出等待就绪、运行中、计量有缺口和可出账的成组腿。
- 原有单池 `/quotes`、`/orders` 行为与接口完全保留；成组腿不写入独立订单列表，避免绕过成组闸门单独启动。

停止服务后可以继续补送该次实际租用内的计量。只要回报还有空档，财务不能结算。已预约但未到场的订单按原价目收取办理费，服务开始前取消按原价目的取消费结算。故障登记发生前已接收跨越故障时刻的回报时，需要先核对回报，故障结单入口会返回冲突。已结订单保留原回单。

成功写入通过本地带校验和的快照落盘，报价、库存、资金和用量同一事务保存。失败写入不会留下部分状态。运行时遇到损坏文件会报告错误，以便保留原有数据排查。
