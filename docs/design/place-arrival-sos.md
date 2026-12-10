# 到达地点自动告诉家人 × SOS：前后端与算法一体化设计

- 状态：设计稿（待产品确认第 11 节的决策点）
- 基线：worktree `sec-merge`，分支 `claude/home-arrival` @ `87e2b53`（build 78 已上 TestFlight；home-arrival 后端已部署）
- 选型：以候选方案 A「渐进式」为底座，嫁接方案 B「统一事件引擎」与方案 C「安全优先」中的若干设计（评分见附录）
- 路径约定：iOS 路径相对仓库根；后端路径相对 `shoudeng-backend/functions/src/`
- 修订：2026-12-08 对照 `87e2b53` 的代码做过一次对抗性审阅，修正了引用，补上了隐蔽 SOS（R2b、R5）、服务端回滚、能力标志、outbox 字段、hold 释放时间、BLE 优先等内容，新增 Q17–Q19

---

## 1. 目标与范围

### 1.1 目标

1. 我关注的家人朋友（下称「本人」）到达**家**或**自定义地点**（学校、单位、宿舍、朋友家、骑手站点、其他）时，自动通知 TA 邀请的守护者（`guardian_links` 中 status=active 的家人）。
2. 和现有 SOS 链路整合，规则明确：
   - 到达**永远不会**结束、降级、确认或暴露 SOS；
   - SOS 期间不发「已到家」；
   - 胁迫码（duress）的隐蔽性保持不变。
3. 一并修掉现有的可靠性与隐私缺口：推送最多发一次且可能丢失、服务端不知道 SOS、暂停共享在重启后失效、驶过家门被当成到家、`.safe` 模式下拿不到定位、home 名称经 visits 与 BigQuery 泄露等。
4. 可选的第二阶段：「预计几点到」（在现有 `home_timers` 上加地点关联），到达后自动结束计时，未到则分级提醒。

### 1.2 硬约束（来自产品）

| 约束 | 本设计中的落点 |
|---|---|
| 简洁首页没有地图 | 简洁首页只有开关、状态行和「保存当前位置为…」；地图选点只在 设置 → 地点 里 |
| 守护者看不到私人地点的地址 | 自动到达上报不带坐标；本人起的地点名默认不共享（`shareName`），地点类型对能看位置的守护者可见（9.3）；到达链路上没有返回地点坐标的接口。auto-trip 的 visit 共享本来就带坐标，是另一项单独同意的功能（9.4） |
| 尊重隐藏位置与暂停 | 手机端：暂停持久化后作为 hold 原因；服务端：自动到达一律 `skipped:"paused"`；`canSeeLocation=false` 的守护者只收到通用文案 |
| 不削弱 SOS 与胁迫语义 | 见第 7 节规则 R1–R5 与情况表 #1–#19 |
| iOS 最多 20 个监控区域 | 第 6.3 节的预算算法把 BLE beacon、buffer、departure fence 都算进去 |
| 省电 | 不加持续 GPS，只在进入区域时做最长 45 s 的确认采样 |
| 离线可用，之后补发 | 沿用 pending + `postQueued`，同一 `clientId`；pending 留到读到应答为止（4.2） |
| 服务端幂等 | `arrival_reports/{uid}_{clientId}` + `arrivalOutbox.notified[]`（`services/dueAt.ts` 的 outbox） |
| 三种语言 zh-Hans / en / fr | 必填这三种；App 实际发 5 种 `Localizable.strings`（另有 zh-Hant、ja），后端 `pushCopy` 也是 5 种，五种全部补齐 |
| Explore/演示模式照常工作 | `monitor:false` 不变；DemoStore 镜像新路由；加脚本化「到达」步骤 |
| build 78 用户的家不能丢 | 家的存储、区域 id、UserDefaults key 一律不改，无需迁移 |
| 外卖骑手在范围内 | 只通知受邀守护者，不通知 crew watchers（`users.riderWatchers` / `crews.memberIds`） |

### 1.3 非目标（本期不做）

- 「离开某地」通知（left / notLeft）。放到待定决策 Q8。
- 守护者替本人创建或建议地点（proposal 流程）。放到 Q9。
- 由「到点未到」自动拉起服务端 SOS（方案 C 的 L3）。放到 Q6，默认不做。
- 周期性的预期日程，例如「工作日 17:00 前到校」。放到 Q7。
- 服务端地理围栏计算：检测仍然只在手机上做。
- 把 auto-trip 的 `place_visits` 与 `safe_zones` 合并成统一的 places 模型（方案 B 的做法）。成本高、迁移风险大，本期只修 visits 的隐私泄露。

---

## 2. 现状

### 2.1 已有部件

**iOS 检测（只支持家）**
- `ShouDeng/Services/Location/HomeArrival.swift`
  - `HomePlace` / `HomeArrivalSettings`（L25-43）：只有一个家，半径 100–1000 m，默认 150 m。
  - `HomeArrivalDetector`（L47-131）：minAway 5 min，cooldown 30 min，awayMargin 100 m，confirmInside 30 s，freshFixAge 2 min。
  - `HomeArrivalStore`（L155-289）：`zoneId = "home-arrival"`（L179），UserDefaults key `home_arrival_*`（L173-177）。
- `ShouDeng/App/AppCoordinator+HomeArrival.swift`
  - `applyMonitoredZones`（L16-36）
  - `homeRegionEntered/Left/State`、`homeFixReported`（L190-219）
  - `homeArrivalHeldReason`（L228-236）
  - `sendHomeArrival` / `deliverHomeArrival`（L244-300）
  - 备份：`PUT/DELETE/GET /v1/safe-zone/home`（L140-186）
- `ShouDeng/Core/Algorithms/AdaptiveLocationManager.swift`
  - 模式定义（L26-62）
  - `rebalanceGeofences`（L494-560），`maxGeofenceRegions` 19，一个 `priorityZoneId`（L149）
  - 区域回调（L688-745）
  - `reportIfNeeded` 去重（L574-645）
  - `onAnyFix`（L244）**已经存在**：每个 fix 都回调，但暂停时不回调（L659-661），且是单个闭包，目前被 AutoTrips 占用（`AppCoordinator+AutoTrips.swift:49`）。
  - `.safe` 模式只开 significant-change，不开标准定位（`configure(for:)` L343-345）。
- 接线：`AppCoordinator.swift:1525-1582`；hold 释放用 `CombineLatest`（`AppCoordinator.swift:386-394`）。

**后端**
- `routes/arrival.ts`：`POST /v1/arrival-report`（L51-234）。`kind:"home"` 不写 check-in；暂停时跳过（L99）；超过 1 h 标记 stale；10 min 推送去重（`HOME_PUSH_DEDUPE_MS`，L27）；事务提交**之后**逐个守护者推送（L184-214）。
- `routes/safezone.ts`：`POST /save`（自定义区域，上限 50）、`GET /`（不含 home）、`GET/PUT/DELETE /home`。没有删除自定义区域的接口，也没有通知标志。
- `services/dueAt.ts`：`openOutbox`（L260）、`deliverOutbox`（L307）、`forEachDue`（L400）、`guardiansToTell`（L231）。
- `services/telemetryState.ts`：`activeSosFromTelemetry`（L45）、`openSosQuery`（L58）、`markActiveSos`（L75）。
- SOS：`routes/sos.ts`、`services/sosTrigger.ts` `createSOSEvent`、`services/escalation.ts`。

**守护者端**
- `PushService.swift:437-439, 554-556`：处理 `arrival_report`。
- `GuardianMemberDetailView.swift:476-481`、`GuardianRecordsView.swift:437-443`：home 文案在设备端拼装。

### 2.2 重复路径（「我到了」有 4 种语义）

| 入口 | 调用 | 给守护者的推送 | 是否算 check-in | 是否影响回家计时 |
|---|---|---|---|---|
| 自动到家 | `/v1/arrival-report` kind home | `arrival_report`「已安全到家」，不受任何偏好开关控制 | 否 | 否 |
| `ArrivalReportView`（L154-179）手动 | `/v1/arrival-report` 带 placeName，**无 clientId、无离线队列** | `arrival_report`「到达 X」 | 是 | 否 |
| 简洁首页「我到家了」（`SimpleProtectedHomeView.swift:397-429`）/ `HomeSafePill` | `/v1/checkin` | `checkin_safe`，受 `checkinReminder` 控制 | 是 | 否 |
| 锁屏「我到了」（`AppCoordinator+LockScreen.swift:97`） | `/v1/home-timer/dismiss` 或 DeadManSwitch.cancel，然后 `/v1/checkin` | `homeTimerDismissed` 加 `checkin_safe` | 是 | 是 |

结果：同一次到家，家人可能收到 2–3 条「平安」推送。

### 2.3 缺口（按严重度）

1. **推送最多发一次，可能丢失**。`arrival.ts` 先提交事务，再在请求内推送。实例中途挂掉时：重试会返回 `duplicate` 并把 `notified` 记为 `guardians`（L166）；10 min 内的新到达会被当作 `recent`，并报告 `notified = guardians`（L179-180）。手机显示「已告诉 N 人」，实际上一个都没推。
2. **服务端不知道 SOS**。`arrival.ts` 从不查 `activeSosId`。离线排队的到家报告可能在 SOS（包括胁迫隐藏的 SOS）进行中被推成「已安全到家」。
3. **build 78 的排队兜底路径**（`deliverHomeArrival` 的 `postQueued` 回调，`AppCoordinator+HomeArrival.swift` 约 L285-296）不读服务端应答。即使服务端 skipped，也会弹出「家人已知道」。
4. **暂停不持久**。`isTrackingPaused` 只在内存里（`AppCoordinator.swift:167/2578`）。重启后检测器把到达消耗掉，服务端回 `paused`，这次到达就丢了。
5. **驶过家门也算到家**。区域进入本身就算到达（`HomeArrival.swift:17`）。`didArrive` 拒绝时也会清掉 `awaySince`（L98-106），于是紧接着的真实到达反而丢失。
6. **`.safe` 模式饿死定位**。进入任何区域都会 `switchMode(.safe)`，而 `.safe` 下 `reportIntervalSec = .infinity`（L55）。之后 `homeFixReported` 再也收不到定位。
7. **区域预算不算 BLE beacon**（`BLETrackerService.swift:239-244`）。没有 `monitoringDidFailFor` 处理。buffer 退出时用的是可能已过时的 `lastReportedLocation`（L726-730）。
8. **自定义区域只是半成品**。iOS 没有创建界面（`SaveSafeZoneRequest`，`APIEndpoints.swift:401`，未被使用）。进出区域只写本地时间线（`AppCoordinator.swift:1559-1576`、`2914-2933`）。
9. **隐私泄露**：
   - `AutoTripEngine.safeZoneAt`（`AppCoordinator+AutoTrips.swift:43`）把在家的 CLVisit 标成「Home」/`home-arrival` 上传到 `/v1/places/visits`（`AutoTripEngine.swift:162-179`），有 place 权限的守护者可读（`places.ts:158`，`canViewMovement`）；
   - `safeZoneName` 在 `AdaptiveLocationManager.swift:634` 生成，经 `/v1/location/report`（`AppCoordinator.swift:2677`）**和** 批量上传（`LocationBatchUploader.swift:106`）进 BigQuery（`services/bigquery.ts:99`）；
   - `canSeeLocation=false` 的守护者仍收到「到家」，时间线里也保留 `kind:"home"`（`withoutPlaces` 只换 description，`timelinePrivacy.ts:19-23`）。
10. **到家与回家计时、安全计时器没有关联**：到家后仍可能收到「未按时到家」。
11. **偏好错位**：守护者设置里的「平安」开关绑定的是 `notif_checkin_reminder`（`GuardianSettingsView.swift:44`），只控制 `checkin_safe`，管不到到家推送。
12. **其他**：hold 释放触发不全（切回本人身份、登录时都不会重新检查）；`classifyDwellPoint`（`AdaptiveLocationManager.swift:862`）的「住所」规则是死代码（L873）；MapKitPlaceNamer 的 GCJ-02 bug（`AutoTripEngine.swift:576-596`）；Explore 模式的自动到达走不到。
13. **`GET /v1/arrival-report/recent`（`arrival.ts:240-312`）返回所有已存报告，包括被 skipped 的**。本设计新增的 `skipped:"sos"` 报告如果不过滤，守护者会在 SOS 期间看到「已安全到家」。
14. **安全计时器（dead-man）现在是一键取消**：`DeadManSwitchView.swift:247` 和锁屏「我到了」（`AppCoordinator+LockScreen.swift:100`）都直接 `cancel()`，没有 owner proof，也没有胁迫码分支。

---

## 3. 总体架构

核心思路：**家依旧是特殊地点，其他地点复用自定义 `safe_zones`；检测器按地点各自一份；服务端由 outbox 负责送达，并且自己检查 SOS**。

```mermaid
flowchart LR
  subgraph Phone["本人手机 (iOS)"]
    CL["CoreLocation<br/>区域 / 每个 fix / CLVisit"]
    ALM["AdaptiveLocationManager<br/>区域预算 + 进入确认采样"]
    DET["HomeArrivalStore<br/>每地点一个 HomeArrivalDetector"]
    GATE["Hold 门<br/>paused > sos > role > shift > signedOut"]
    Q["pending + OfflineQueue<br/>同 clientId"]
    SOSC["SOS 核心<br/>triggerSOS / cancelSOS / concealSOS"]
    CL --> ALM --> DET --> GATE
    GATE -- "放行" --> Q
    GATE -- "hold：保留 heldArrival，不消耗" --> DET
    SOSC -. "activeSOSEvent != nil → hold" .-> GATE
    SOSC -. "真实结束 → 重新检查" .-> GATE
  end

  subgraph Server["Firebase Functions (api)"]
    AR["POST /v1/arrival-report<br/>事务：去重/暂停/SOS/地点/stale/冷却"]
    OB["arrival outbox<br/>deliverOutbox mapLimit 5"]
    BK["checkHomeTimerExpiry 每分钟<br/>outbox 兜底 + 预期到达阶梯"]
    SOSS["POST /v1/sos/trigger → createSOSEvent<br/>onSOSCreated → 升级状态机"]
    TEL["user_telemetry.activeSosId / trackingPaused / atPlace"]
    AR --> OB
    BK --> OB
    AR -- "读" --> TEL
    SOSS -- "markActiveSos" --> TEL
    AR -- "SOS 进行中：只写 placeContext" --> SOSS
  end

  subgraph Guardians["守护者手机"]
    P0["ARRIVAL 推送<br/>active / passive"]
    P2["回家计时超时<br/>time-sensitive"]
    P3["SOS_ALERT<br/>critical / time-sensitive"]
  end

  Q -- "kind home/place, clientId, arrivedAt, 无坐标" --> AR
  SOSC -- "postSOS 先入队" --> SOSS
  OB -- "guardiansToTell ∩ recipients ∩ prefs<br/>永不含 crew" --> P0
  BK --> P2
  SOSS --> P3
```

SOS 路径与到达路径的唯一交点有三个：
- 手机端的 hold 门；
- 服务端 `arrival.ts` 事务内读取 `activeSosId`；
- outbox 发送时用 `wanted()` 再查一次。

SOS 链路（`createSOSEvent` → `onSOSCreated` → `escalation.ts`）**不依赖、也不读取**任何到达或地点数据。唯一的例外是 P4 的 `placeContext`，它只追加到 `sos_events` 上用于展示，不影响升级流程。

---

## 4. 数据模型

### 4.1 Firestore

不新增集合（`accountData.ts:625-626 / 749-751` 已经覆盖 `safe_zones` 与 `arrival_reports` 的导出和删除）。`firestore.rules` 保持默认拒绝（L13-15）。

**(1) `safe_zones/{uid}_home`（家）：结构不变，只加可选字段**

| 字段 | 类型 | 缺省时的解释（等同 build 78） |
|---|---|---|
| `recipients` | `"all"` 或 `string[]`（guardianId，≤20） | `"all"` |
| `homeVersion` | number | 0 |

文档里依旧没有名称和地址。`PUT /v1/safe-zone/home` 不会覆盖 `recipients`：今天的实现是整文档替换（`safezone.ts:207` 的 `ref.set(...)` 不带 merge），build 78 每次改家都会调用它，所以新服务端必须把已有文档的 `recipients`、`homeVersion` 读出来再写回（同一个事务里），否则 build 78 设备一改家就把收件人清空。`DELETE /home` 仍然整文档删除。

**(2) 自定义地点 = `safe_zones/{uid}_{clientPlaceId}`，type `"custom"`，加以下字段**

- 文档 id 由客户端生成，重试幂等。旧的 uuid 文档不受影响。
- `clientPlaceId` 用 `CLIENT_ID_RE`（`arrival.ts:21`，需要导出或复制到 `safezone.ts`），并**保留 `home`**：否则 `${uid}_home` 会撞上家的文档。
- `GET /v1/safe-zones` 返回的 `id` 是完整文档 id `${uid}_${clientPlaceId}`，另加 `clientPlaceId` 字段。手机端 `applyMonitoredZones`（`AppCoordinator+HomeArrival.swift:17`）必须把开了通知的地点从 `serverSafeZones` 中剔除，只以 `place-<id>` 注册一次。否则同一地点会注册两个区域（`safezone:${uid}_X` 和 `safezone:place-X`），既浪费预算，也会同时写「进入安全区」时间线（`AppCoordinator.swift:1561-1562`）和产生到达事件。
- 新字段：

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `notifyOnArrival` | bool | false | 为 false 时行为与今天完全一致（只写本地时间线） |
| `placeKind` | `"school"\|"work"\|"dorm"\|"friend"\|"depot"\|"other"` | `"other"` | 决定图标和翻译名词；`depot` 只在骑手端可选 |
| `shareName` | bool | **false**（见 Q2） | 为 true 且链接 `canSeeLocation !== false` 时，推送中带地点名 |
| `recipients` | `"all"` 或 `string[]` | `"all"` | 写入时与调用者的 active `guardian_links` 求交集；发送时再求一次 |
| `activeDuringShift` | bool | false | 只对 `depot` 生效（见 Q3） |
| `placeVersion` | number | 0 | 单调递增，多设备时最后写入者胜 |

- 校验：`notifyOnArrival=true` 时半径必须在 100..1000 m（同 `HOME_RADIUS_MIN/MAX`）。
- 上限：`MAX_ARRIVAL_PLACES = 8`（不含家），只数 `isActive && notifyOnArrival` 的文档。总上限 `MAX_SAFE_ZONES = 50` 不变，但今天的计数（`safezone.ts:76`）按 `userId` 数全部文档，家和墓碑也算在内；改成不数墓碑（`deleted:true`），否则反复删加会撞到 50。
- 地址标签不上传，只留在手机上，和 `HomePlace.label` 一样。`name` 上传，因为服务端要用它拼推送文案；它是否给守护者看，由 `shareName` 决定。

**(3) `arrival_reports/{uid}_{clientId}`，新增可选字段**

- `kind`：`"home" | "place"`。缺省表示手动报告。
- `placeId`：kind place 时为 zone doc 的 id 后缀。
- `placeKind`
- `placeName`：kind place 时由**服务端**从 zone 复制，客户端传来的忽略。
- `source`：`"region" | "fix" | "visit" | "manual" | "lockscreen" | "legacy"`
- `skipped`：在原有 `"paused"|"stale"` 之外增加 `"sos" | "not_notifying" | "places_disabled" | "recent"`
- `heldSosId?`、`afterSosId?`、`covert?: true`（被隐蔽 SOS 拦下，见 R2b）
- `detectedAt?`：检测器最初判定到达的时间。hold 释放后发送时 `arrivedAt` 是释放时刻（见 6.4），`detectedAt` 只用于展示。
- `homeTimerResolved?: true`、`lateByMs?`（P5）
- outbox：直接用 `services/dueAt.ts` 现成的格式。`openOutbox("arrivalOutbox", window, nowMs)` 写入 `arrivalOutbox: {window, notified: [], attempts, openedAt}` 和 `arrivalOutboxUntil`；`deliverOutbox` 对每个已送达的收件人 arrayUnion 到 `arrivalOutbox.notified`（`dueAt.ts:356`）。**注意 outbox 关闭时整个 map 被置 null**（`closedOutbox`，`dueAt.ts:267`），名单随之消失，所以要在 `finish` 回调里写顶层 `notified: told`（数字，与今天同名同义）。不另设顶层 `notifiedIds`。
- 为兼容旧守护者 App，`kind:"home"` 照常写入（`Events.swift:102-106` 的 `isHomeArrival`）。

**(4) `user_telemetry/{uid}`，新增字段**

- `arrivalPushAt: { [placeId]: Timestamp }`：每个地点独立的推送去重。家读取时回退到 `lastHomeArrivalPushAt`，P1 起开始双写。
- `atPlace: { placeId, placeKind, at, reportId } | null`：最近一次**已推送**的到达，供守护者卡片使用（P4）。语义是「几点到的」，不是「现在在哪」，展示 12 h 后失效。

**(5) `users/{guardianId}.notificationPrefs`，新增字段**

- `arrivals: "all" | "quiet" | "off"`，缺省 `"all"`。
  - `quiet` 对应 `interruption-level: passive`、无声；
  - `off` 不推送，只进时间线。
- 只控制自动到达（home/place）。手动到达和 `checkin_safe` 仍由 `checkinReminder` 控制。
- `PUT /v1/user/notification-preferences`（`user.ts:182-191`）目前只接受布尔值（`typeof === "boolean"`）。`arrivals` 是字符串枚举，要单独校验，不能只把它加进 `keys` 数组。

**(6) `home_timers/{uid}`（P5），新增字段**

- `destinationPlaceId?: "home" | <placeId>`
- `graceMin`：5–60。新建默认 10；旧文档缺省为 0，保持今天「到点即告诉家人」的行为。
- `stage`：`"armed" | "checking" | "guardiansTold" | "arrived" | "cancelled" | "frozen"`
- `checkAt`、`guardianAt`
- `extensionsUsed`
- `arrivalReportId?`、`frozenBySosId?`
- `cancelVia?`：`"oneTap" | "biometric" | "passcode" | "safeCode" | "duress" | "arrival"`
- `status` 沿用 `active|dismissed|expired|escalated`，新增 `arrived`。
- 新增复合索引：`home_timers(stage, checkAt)`、`home_timers(stage, guardianAt)`。`arrival_reports.arrivalOutboxUntil` 只是单字段范围查询，用 Firestore 自动单字段索引即可，**不用**改 `firestore.indexes.json`（与 `home_timers.escalationOutboxUntil` 的做法一致，`homeTimerCheck.ts:69`）。

**(7) `sos_events/{id}.placeContext`（P4，只用于展示）**

- `[{ placeKind, at }]`，不含名称和坐标，最多 10 条。
- 只有 `linkSeesLocation`（`escalationStore.ts:154`）的守护者在 `GET /v1/guardian/sos/active` 和 `GuardianAlertResponseView` 里看得到。
- **不参与** `escalationState` 和 `ESCALATION_PLAN`（`escalation.ts:62`）。
- 在到达事务**提交之后**单独、尽力写入，不放进到达事务：避免与升级流程对同一 `sos_events` 文档的事务互相争用、导致升级重试变慢。
- 本人自己的导出（`sosEventForSelf`，`timelinePrivacy.ts:80`）去掉 `placeContext`。

**(8) `sos_events/{id}.silent`（P0，新增）**

- `createSOSEvent` 今天只把 `silent` 用在时间线的 `audience` 上（`sosTrigger.ts:170-171`），没有写进 `sos_events`。服务端因此分不出锁屏静默 SOS。
- 改为写入 `silent: true`（仅在 true 时写）。到达路由据此判断「隐蔽 SOS」：`silent === true || triggerMethod === "duressPassword" || duressCancelled === true`。

### 4.2 iOS 模型

文件仍是 `ShouDeng/Services/Location/HomeArrival.swift`，不改名，diff 最小。新类型放在同一个文件，或者拆到 `PlaceArrival.swift`。

```swift
enum ArrivalPlaceKind: String, Codable { case school, work, dorm, friend, depot, other }

struct ArrivalPlace: Codable, Identifiable, Equatable {
    let id: String            // clientPlaceId（服务端 doc = "\(uid)_\(id)"）
    var name: String
    var kind: ArrivalPlaceKind
    var latitude: Double, longitude: Double   // WGS-84
    var radius: Double        // ≥ HomePlace.minRadius
    var notify: Bool
    var shareName: Bool
    var recipients: ArrivalRecipients         // .all | .some([String])
    var activeDuringShift: Bool
    var label: String?        // 地址，只在本机
    var version: Int
    var circle: HomePlace { … }               // 复用 noteFix(_:home:) / exitIsSpurious
    var zoneId: String { "place-" + id }      // 区域 id "safezone:place-<id>"
}
```

**`HomeArrivalStore` 的变化**

- 家的部分不变，key 全部保留：`home_arrival_settings_v1`、`_detector_v1`、`_last_sent`、`_pending`、`_backup_unsent`。
- 新增 key：
  - `arrival_places_v1`：`[ArrivalPlace]`
  - `arrival_place_detectors_v1`：`[String: HomeArrivalDetector]`
  - `arrival_place_pending_v1`：`[String: PendingHomeArrival]`
  - `arrival_place_last_sent_v1`：`[String: Date]`
  - `arrival_place_held_v1`：`[String: HeldArrival]`
  - `home_arrival_held_v1`：家的 `HeldArrival?`（家不进上面的字典，home 的 key 全部以 `home_arrival_` 开头，降级时一眼可辨）
  - `arrival_places_capable_v1`：服务端能力的缓存（见 5.1）
- 新 key 同样走 `readBeforeUnlock` / `reload()` / `reset()`（`reset()` 今天只删 L224 列出的 5 个 key，新 key 要加进去，否则下一个登录的账号会继承上一个人的地点）。
- `zone` 改为 `zones: [SafeZone]`：家（`"home-arrival"`）排第一，其后是开了通知的地点。

**`HomeArrivalDetector` 的增量**（字段都是可选的，Codable 能读出 build 78 存下的旧状态）

- `pendingEnterAt: Date?`：区域进入后等待确认。
- 修正 `didArrive` 的语义：拒绝时不再清掉 `awaySince`（见 6.2）。

**其他类型**

- `PendingHomeArrival` 加 `placeId: String?`（nil 表示家）、`awaySince: Date?`、`afterSosId: String?`、`detectedAt: Date?`。都是可选字段，build 78 的合成 Decodable 会忽略多出的 key，降级不丢。
- **pending 留到读到应答为止**：build 78 在直接发送失败时把 pending 清掉，交给 OfflineQueue（`AppCoordinator+HomeArrival.swift:286-287`）。但 `postQueued` 的 `onResult` 闭包不落盘，App 重启后由 flush 送达的那一份没有人读应答，`skipped:"sos"` 也就无法交还给检测器。build 79 起 pending 保留在磁盘上，直到读到一次应答；启动、回到前台、联网时用同一个 clientId 直接重发（服务端走 duplicate 分支，返回已存的 `skipped` 和 `notified`）。OfflineQueue 那一份仍保留，作为后台送达的兜底。
- 新增 `HeldArrival { at: Date; reason: String; sosId: String? }`。
- `ArrivalReportRequest`（`APIEndpoints.swift:555`）加 `placeId`、`source`、`afterSosId`、`detectedAt`。`ArrivalReportResponse.skipped` 已经是 `String?`，能直接接受新的取值。
- `SafeZone`（`Models/Events.swift:148`）与 `SafeZoneResponse`（`APIEndpoints.swift:408`）加可选字段 `clientPlaceId`、`notifyOnArrival`、`placeKind`、`shareName`、`recipients`。`recipients` 是 `"all"` 或字符串数组，需要自定义 `Decodable`（`ArrivalRecipients`）。
- `SaveSafeZoneRequest`（`APIEndpoints.swift:401`）终于启用，加上同样的字段和 `clientPlaceId`。
- **多订阅者的 `onAnyFix`**：`AdaptiveLocationManager.onAnyFix`（L244）是单个闭包，已经被 AutoTripEngine 占用（`AppCoordinator+AutoTrips.swift:49`）。改成 `[ (CLLocation) -> Void ]` 或在 coordinator 里串联，不能直接覆盖，否则 auto-trip 会静默失效。
- **暂停持久化**：`pauseTracking` / `resumeTracking`（`AppCoordinator.swift:2578/2600`）写入 `tracking_paused_until`；`restoreLocalState`（L512）在该时间还在未来时恢复 `isTrackingPaused`、`trackingPauseExpiresAt`、`locationManager.isTrackingPaused` 和自动恢复计时器。`restoreLocalState` 在 `CombineLatest` 订阅之前调用（L380 对 L386），加上 `dropFirst()`，恢复出来的 `true` 不会误触发释放。

### 4.3 迁移

- **家：不迁移。**
  - UserDefaults key 不变；
  - `safe_zones/{uid}_home` 不变；
  - 区域 id `safezone:home-arrival` 不变，iOS 跨升级会继续监控；
  - 检测器 Codable 新增的都是可选字段，旧状态能读出来。
- **已有自定义区域**：没有 `notifyOnArrival` 字段 = false，行为与今天相同。
- **`priorityZoneId` → `priorityZoneIds`**：`priorityZoneId` 只在内存里，每次 `applyMonitoredZones` 重新赋值（`AppCoordinator+HomeArrival.swift:34`），没有持久化，不需要迁移。
- **服务端**：`lastHomeArrivalPushAt` 在读取时回退使用，不跑批量脚本。
- **回滚（App）**：降级到 build 78 时，家完全正常。自定义地点在 78 上只是普通安全区域（本地时间线，`GET /v1/safe-zones` 照常返回），数据留在服务端。`safezone:place-<id>` 区域在 78 上没有对应的 zone，会在下次 `rebalanceGeofences` 时按 `safezone:` 前缀被清掉（`AdaptiveLocationManager.swift:520-524`）。
- **回滚（服务端）**：如果 functions 回滚到 87e2b53，旧的 `arrival.ts` 只认 `kind === "home"`（L55），会把 `kind:"place"` 当成**手动**报告：写 `checkins`、调用 `noteCheckIn`（等于一次「报平安」，会推迟漏报提醒），而且不查暂停。所以 build 80+ 只在本次会话确认过能力标志（5.1）时才发 `kind:"place"`；能力标志消失时，地点到达只在本地记录，不发送。

---

## 5. 接口

所有变更都是**加法**。build 78 客户端与新后端在每个阶段都能互通。

### 5.1 地点 CRUD（本人，只限 owner）

**`POST /v1/safe-zone/save`**（`routes/safezone.ts:30`，扩展）
```json
{ "clientPlaceId": "8F2C…", "name": "学校", "latitude": 31.2, "longitude": 121.4, "radius": 150,
  "notifyOnArrival": true, "placeKind": "school", "shareName": false,
  "recipients": "all", "activeDuringShift": false, "version": 3 }
```
- 带 `clientPlaceId` 时，文档 id 为 `${uid}_${clientPlaceId}`（`CLIENT_ID_RE`，`home` 保留，传 `home` → `400`），重复提交幂等。
- 现有的 owner 检查（`safezone.ts:72`）和「家不能被改成普通区域」检查（L74）保留。墓碑文档（`deleted:true`）只允许用**更高**的 `version` 复活。
- 事务内的校验：
  - 版本旧于已存版本 → `409 {code:"STALE_VERSION", place}`；
  - 超过 `MAX_ARRIVAL_PLACES` → `409 {code:"ARRIVAL_PLACE_LIMIT", max:8}`；
  - 半径不在 100–1000 → `400`；
  - `recipients` 中只保留调用者的 active `guardian_links`。
- 返回值加上新字段。

**`DELETE /v1/safe-zone/:id`**（新增）
- `:id` 是 `GET` 返回的完整文档 id（`${uid}_${clientPlaceId}` 或旧的 uuid）。
- 路由必须注册在 `router.delete("/home")`（`safezone.ts:228`）**之后**，并且显式拒绝 `home`；router 同时挂在 `/v1/safe-zone` 和 `/v1/safe-zones` 两个前缀上（`app.ts:122-123`），两个路径都要测。
- 只删 `userId === uid` 且 `type === "custom"` 的文档；别人的文档、家、不存在的文档都返回 `{success:true}`，不暴露是否存在。
- 写成墓碑：`isActive:false, notifyOnArrival:false, deleted:true, placeVersion+1`，同时**删掉** `latitude`、`longitude`、`name`、`radiusMeters`（`FieldValue.delete()`）。只留墓碑是为了挡住旧版本设备把它复活；坐标和名字不再留在服务端，和 `DELETE /home` 的隐私水平一致。

**`GET /v1/safe-zones`**
- 每项带上新字段和 `clientPlaceId`，仍然排除家和墓碑。
- 返回值仍是数组（build 78 解码 `[SafeZoneResponse]`，`AppCoordinator.swift:1223`），不能改外层 shape。

**能力标志**
- **不能**靠「`GET /v1/safe-zones` 的元素里有没有 `notifyOnArrival`」判断：用户一个区域都没有时响应是 `[]`，永远测不出来，地点 UI 就永远不出现。
- 改为 `GET /v1/safe-zone/home` 的响应加 `features: { arrivalPlaces: boolean }`（build 78 的 `HomeBackupResponse`，`APIEndpoints.swift:603`，会忽略未知 key）。它在每次登录同步时已经被调用（`AppCoordinator+HomeArrival.swift:173`）。flag `ARRIVAL_PLACES_ENABLED` 关闭时返回 `false`。
- 手机缓存在 `arrival_places_capable_v1`，每次登录、回到前台超过 24 h 时刷新。

**`PUT /v1/safe-zone/home`**：shape 不变，另外接受可选的 `recipients`；不带时保留已有值（见 4.1(1)）。响应同样带 `features`。

### 5.2 `POST /v1/arrival-report`（`routes/arrival.ts:51`）

请求体：
```json
{ "kind": "home|place", "placeId": "8F2C…", "clientId": "uuid", "arrivedAt": "ISO",
  "detectedAt": "ISO?", "source": "region|fix|visit|manual|lockscreen", "afterSosId": "…?",
  "latitude": null, "longitude": null, "placeName": null }
```
- kind 为 home 或 place 时，服务端**丢弃**传入的坐标和 placeName。
- 手动报告（没有 kind）行为不变，但新客户端必须带 `clientId`，并走 `postQueued`。
- **每个 2xx 应答都必须带 `success:true` 和 `reportId`**，包括 `skipped` 的情况。build 78 的 `ArrivalReportResponse`（`APIEndpoints.swift:570`）把这两个字段声明为非可选；解码失败会走 catch，进入排队路径，送达后提示「家人已知道」（`AppCoordinator+HomeArrival.swift:287-293`），SOS 期间也一样。

**事务内按以下顺序处理**

1. **clientId 去重**：已存在 → 返回已存的结果（含已存的 `skipped`）。outbox 已关闭：`notified` 取顶层 `notified`；outbox 还开着：`notified = arrivalOutbox.notified.length`，并加上 `pending:true`。这修掉了「把 notified 记为 guardians」的问题（`arrival.ts:166`）。隐蔽 SOS 拦下的报告按 R2b 回答。
2. **地点校验**（kind place）：
   - flag `ARRIVAL_PLACES_ENABLED` 关闭 → `skipped:"places_disabled"`，不存储、不推送。手机**保留**地点，只停止发送并把 UI 标为「暂不可用」。
   - `safe_zones/${uid}_${placeId}` 不存在、不属于调用者、不是 custom、是墓碑、`!isActive` 或 `!notifyOnArrival` → `skipped:"not_notifying"`，不推送；只存一条不含地点名的报告（供幂等）。手机收到后删除本地的该地点、pending 和区域。
   - 两种 skipped 必须分开：如果 flag 关闭也回 `not_notifying`，一次 flag 翻转或服务端回滚就会让所有手机删掉全部地点。
3. **暂停**：自动来源（home / place）在 `trackingPaused && trackingPausedUntil > now` 时 → `200 {success, reportId, skipped:"paused"}`，不存储（与 L99 一致，并扩展到 place）。
4. **SOS**（新增）：
   - 判断依据是 `activeSosFromTelemetry(tel)`（`telemetryState.ts:45`）；返回 undefined（没有记录或超过 `ACTIVE_SOS_RECHECK_MS` = 2 min）时，在同一事务里回退到 `t.get(openSosQuery(uid))`（`telemetryState.ts:58`），取 `newestOpenSosId`；
   - 有未结束的 SOS → 存报告，标 `skipped:"sos"`，带 `heldSosId`；
   - 不写时间线（本人和守护者的时间线都不写），不推送，不更新 `atPlace` / `arrivalPushAt`；
   - P4 起在事务提交后向 `sos_events/{id}.placeContext` 追加 `{placeKind, at}`（见 4.1(7)）；
   - **可见 SOS** → 返回 `200 {success, reportId, skipped:"sos", notified:0}`；
   - **隐蔽 SOS**（4.1(8) 的判断）→ 报告另存 `covert:true`，应答见 R2b：不带 `skipped`、不带 `heldSosId`。
5. **stale**：`now - arrivedAt` 超过 1 h → 存储，不推送。超过 24 h → 夹到 24 h。两条都不变。hold 释放后的发送用释放时刻作为 `arrivedAt`（见 6.4），所以一次持续 2 h 的 SOS 结束后仍能推送「已在家」，与 build 78 释放时用 `now` 的行为一致（`AppCoordinator+HomeArrival.swift:128-129`）。P5 的例外：如果这次到达结束了一个已经进入 `guardiansTold` 的回家计时，仍推送一条 `active` 的「已到达（手机曾离线）」。
   - `afterSosId` 必须是调用者自己的 `sos_events`（`protectedPersonId === uid`）且已 `resolvedAt`，否则忽略该字段。
6. **每地点冷却**：`arrivalPushAt[placeId]` 距今不足 `ARRIVAL_PUSH_DEDUPE_MS = 25 min`（比客户端的 30 min 冷却略短，服务端只做兜底）→ `skipped:"recent"`，存储但不推送。家与各地点分别计算。
7. **跨类型去重**（P0）：
   - kind home，且 `lastCheckinPushAt` 在 10 min 内（刚手动点过「我到家了」）→ 只写时间线，不推送；
   - 反过来，`notifyGuardiansOfCheckin`（`telemetry.ts:615`）在 `arrivalPushAt.home` 10 min 内时跳过 `checkin_safe`。
8. **回家计时**（P5）：
   - `home_timers/{uid}` 处于 `armed|checking|guardiansTold`，且 `destinationPlaceId` 等于本次地点 → `status:"arrived"`、`cancelVia:"arrival"`、`lateByMs`；
   - 用一条推送（`arrivedHomeOnTime` / `arrivedLate`）代替原来的 `homeTimerDismissed`；
   - 处于 `frozen` 时不处理，由 SOS 管。
9. **写入**：
   - `arrival_reports`；
   - `timeline_entries`，用确定性 id `arrival_{uid}_{clientId}`，`type:"arrivalReport"`，`kind`，`placeKind`；`description` 为中性中文，例如「已安全到达」，只有 `shareName` 时才带名字；
   - `user_telemetry.arrivalPushAt[placeId]`、`atPlace`；
   - `openOutbox("arrivalOutbox", clientId, now)`。
10. 自动来源**永远不写** `checkins`，也不调用 `noteCheckIn`（保持 `arrival.ts:121` 的规则）。注意任何 `checkins` 文档都会经 `syncTelemetryOnCheckinCreate`（`triggers/telemetrySync.ts:59`）抬高 `lastCheckInAt`，所以这条规则同时保证到达不会被当成「报平安」。

**事务后**

- 请求内直接 `deliverOutbox`，并发上限 `mapLimit 5`（`dueAt.ts` 默认 `concurrency 5`），每个收件人单独 try/catch（`deliverOutbox` 已经这样做）。
- `checkHomeTimerExpiry`（`scheduled/homeTimerCheck.ts`，每分钟）增加一轮 `forEachDue(arrival_reports where arrivalOutboxUntil <= now orderBy arrivalOutboxUntil)`。实例挂掉后，lease（`DEFAULT_LEASE_MS` 5 min，可为到达单独设 1 min）过期后补发，实现 at-least-once；`arrivalOutbox.notified` 保证同一人不会收到两次。

**收件人**

`guardiansToTell(uid)`（`dueAt.ts:231`，同一世界、active）只返回 id，而文案要按每条链接的 `permissions.canSeeLocation` 选择，所以 `prepare` 里要直接读 `guardian_links`（同样用 `deliverableTo` 过滤），再 ∩ 地点的 `recipients` ∩ `notificationPrefs.arrivals !== "off"`。
**永远不查询**：`users.riderWatchers`、`rider_shifts/{uid}.watcherIds`、`crews.memberIds`（`services/crew.ts:24-28`）、`org_members` / orgAlerts。
`guardian_links` 里还有 watch-back 链接（`watchBack:true`，`services/watchBack.ts:11-13`），它们也是家人、也是本人邀请的关系，按普通守护者处理。

**`wanted()`（发送前重新检查）**

- 现有的 `DeliverSpec.wanted`（`dueAt.ts:284`）是**同步**函数，只能看到报告文档本身，读不到 `user_telemetry` 或 `sos_events`。需要扩展 `deliverOutbox`：允许 `wanted` 接收事务 `tx` 并返回 `Promise<boolean | {skip: string}>`，在 lease 事务里 `tx.get(telemetryRef)`（必要时 `tx.get(openSosQuery(uid))`）。旧调用方（homeTimerCheck、safetyChecks 等）的同步写法保持可用。
- 返回 skip 时，`deliverOutbox` 关闭 outbox，并把 `{skipped: reason}` 写进报告（今天的 `dropped` 只关 outbox，`dueAt.ts:318-321`）。
- 有 SOS 打开 → `skipped:"sos"`（隐蔽 SOS 另加 `covert:true`），停止发送；
- 暂停 → `skipped:"paused"`，停止发送。

**返回值**
```json
{ "success": true, "reportId": "…", "guardians": 2, "notified": 2,
  "duplicate": false, "pending": false,
  "skipped": "paused|stale|sos|not_notifying|places_disabled|recent", "homeTimer": "resolved|late|none" }
```
其中 `guardians` 改用 `guardiansToTell` 过滤后的人数（原来是 `linksSnapshot.size`，会把跨世界的链接也算进去）。

build 78 兼容提示：`skipped:"recent"` 是新值，build 78 直接路径看到任何 `skipped` 都不提示（`AppCoordinator+HomeArrival.swift:305`）；以前 recent 时它会提示「已告诉」，现在不提示。这是更诚实的行为，但写进发布说明。

### 5.3 推送 payload

| 场景 | aps | data |
|---|---|---|
| 到家 | `sound:"default"`（quiet：无声 + `interruption-level:"passive"`），`thread-id:"arrival-{uid}"`，`category:"ARRIVAL"` | `{action:"arrival_report", reportId, event_id, person_id, kind:"home"}` |
| 到达地点 | 同上 | `{action:"arrival_report", reportId, event_id, person_id, kind:"place", place_kind?}`。`place_kind` 只发给 `canSeeLocation !== false` 的守护者 |
| SOS 结束后到达 | `interruption-level:"active"` | 同上，加 `after_sos:true` |
| 回家计时内按时到达 / 迟到（P5） | `active` | 同上，加 `home_timer:"resolved"\|"late"` |
| 回家计时超时（已有） | `time-sensitive` | `{action:"home_timer_expired", person_id}`（统一成 `person_id`，修正 `homeTimerCheck.ts:120` / `homeTimer.ts:268` 不一致的 key） |
| SOS（不变） | `sosApsPayload`：critical 或 time-sensitive，`SOS_ALERT` | 不变 |

- 到达推送**永远不用** critical 或 time-sensitive。
- payload 里永远没有 `placeId`、坐标或地址。

### 5.4 其他接口

- **`GET /v1/arrival-report/recent`**（P0 就要改）：
  - **排除** `skipped` 为 `sos`、`not_notifying`、`places_disabled` 的报告，以及带 `covert` 或 `heldSosId` 的报告。今天它返回所有已存报告（`arrival.ts:287-299`），不过滤就会在 SOS 期间给守护者看「已安全到家」。iOS 目前没有调用它（只有 `RecentArrivalReport` 类型，`APIEndpoints.swift:607`），但它是守护者可读的接口。
  - 增加 `placeKind`。`placeName` 在以下情况为 null：kind home；`shareName=false`；链接隐藏位置。另外，链接隐藏位置时 `kind` 和 `placeKind` 也去掉（见 Q1）。
- **`GET /v1/timeline`**：`withoutPlaces`（`timelinePrivacy.ts:19`，在 `timeline.ts:88` 调用）扩展为在隐藏位置的链接上去掉 `kind:"home"`、`placeKind` 和 placeName。
- **`PUT /v1/user/notification-preferences`**（`user.ts:182`）：`arrivals` 按字符串枚举单独校验（见 4.1(5)）；iOS `syncNotificationPrefs`（`AppCoordinator.swift:3232`）的指纹数组也要加上它，否则只改这一项时不会重新同步。
- **`GET /v1/guardian` 看板**（`guardian.ts:88`，P4）：每人加 `lastArrival {kind, placeKind?, placeName?, at}`，取自 `user_telemetry.atPlace`，隐藏规则同上；本人暂停共享期间（`trackingPaused`）不返回 `lastArrival`。
- **P5**：
  - `POST /v1/home-timer` 接受 `destinationPlaceId`、`graceMin`；
  - `POST /v1/home-timer/respond {answer:"ok"}`：+15 min；
  - `POST /v1/home-timer/cancel {endedVia}`：L1 之后需要 owner proof，见 6.5。

### 5.5 幂等汇总

| 对象 | 键 | 防重复手段 |
|---|---|---|
| 一次到达 | `arrival_reports/{uid}_{clientId}` | 离线队列复用 clientId；`inFlight` 集合防止登录 resync 重复入队；pending 留到读到应答（4.2） |
| 一个收件人 | `arrivalOutbox.notified[]`（关闭后写顶层 `notified` 数字） | 补发不会重复推送 |
| 一个地点 | `safe_zones/{uid}_{clientPlaceId}` 加 `placeVersion`；删除写墓碑 | 重复提交、多设备、旧设备不能复活已删地点 |
| 时间线 | `arrival_{uid}_{clientId}` | 确定性 id；手机本地条目用同一个 id，`fetchTimeline` 的合并（`AppCoordinator.swift:2888-2903`，按 id 去重）就不会把同一次到达显示两遍 |
| SOS 后补发 | 新 clientId 加 `afterSosId` | 原 clientId 已经被存为 `skipped:"sos"` |

### 5.6 i18n key

**iOS `Localizable.strings`**：en、zh-Hans、fr 必填；zh-Hant、ja 一起补齐。

- `arrivalPlaces.section`（「到达时告诉家人」）、`.footer`、`.add`、`.limit`、`.count`（「家 + 2 个地点」）
- `arrivalPlaces.kind.{school,work,dorm,friend,depot,other}`
- `arrivalPlaces.shareName`、`.shareName.footer`（「家人永远看不到地址和地图」）、`.recipients`、`.recipients.all`、`.recipients.some`
- `arrivalPlaces.status.{watching,notWatched,regionFailed,needsAlways,needsPrecise}`
- `arrivalPlaces.offerAfterArrival`（「下次到这里自动告诉家人？」）、`arrivalPlaces.saveHere`（「把当前位置存为…」）
- `arrivalPlaces.notice.toldPlace`、`.notice.queued`、`.notice.nobody`
- `homeArrival.guardian.timelinePlace`、`.timelinePlaceNamed`、`.timelineSomewhere`、`.timelineAfterSOS`
- `guardian.notif.arrivals`、`.arrivals.all/.quiet/.off`
- `disclaimer.arrivalNotices.title/.body`
- `explore.step.autoArrival.*`、`explore.notif.arrived.*`
- P5：`homeTimer.check.*`、`homeTimer.place.*`、`deadman.arrivedPrompt.*`

**后端 `services/pushCopy.ts` `AlertCopy`**（zh、zh-Hant、en、fr、ja）

- `arrivedPlaceTitle`、`arrivedPlaceBody(n, place)`、`arrivedSomewhereBody(n)`、`arrivedAfterSOSBody(n)`
- `arrivedHomeOnTimeBody(n, time)`、`arrivedLateBody(n, time)`
- `homeTimerCheckTitle/Body`（发给本人）

新文案**只加在** `pushCopy.ts`，不再往 `fcm.ts fcmStrings` 里加。

**`InfoPlist.strings` ×5**

`NSLocationAlwaysAndWhenInUseUsageDescription` 改为「…在你开启后，到家或到达你保存的地点时告诉你选择的家人…」。

---

## 6. 算法

### 6.1 统一参数表（写在 `HomeArrivalDetector` 内，命名为 `ArrivalTuning`）

| 参数 | 值 | 替代的旧值 |
|---|---|---|
| 确认到达用的定位精度 | ≤ 100 m | 200 m（`homeFixReported`）/ 150 m（`currentHomeArrivalFix`） |
| 判定「离开」用的定位精度 | ≤ 200 m | — |
| freshFixAge | 120 s | 不变 |
| awayMargin | max(100 m, 0.5 × radius) | 100 m 固定 |
| 管理器 `safeZoneHysteresis`（arrival 区域） | 等于 awayMargin | 50 m |
| minAway | 5 min | 不变 |
| confirmInside（两次 fix） | 30 s | 不变 |
| 「在移动」判定 | speed > 2.5 m/s；speed < 0 时用 30 s 位移估算 | 2.5 / 1.5 混用 |
| 进入确认窗口 | 45 s | 无（区域进入直接算到达） |
| 客户端冷却 | 每地点 30 min | 只有家 |
| 服务端去重 | 每地点 25 min | 家 10 min |
| 半径 | 100–1000 m，UI 提供 100 / 150 / 250 / 400 | 家 100 / 150 / 250 |

### 6.2 每地点检测状态机

检测器的输入：

- `onSafeZoneEnter / RegionExit / State`：按 zoneId 路由，`"home-arrival"` 或 `"place-<id>"`。
- **`onAnyFix`**（已有，`AdaptiveLocationManager.swift:244`，改为多订阅者，见 4.2）：接收每一个 fix，包括 `.safe` 和 `.sos` 模式下的。不再走去重后的 `onLocationReport`，从根上解决 `.safe` 饿死问题。暂停期间它本来就不回调（L659），检测器在暂停期间收不到 fix，释放时靠 `askWhereIAm()` 重新定位。
  - `.safe` 模式只开 significant-change（`configure(for:)` L343-345），收到的 fix 精度通常 > 100 m，检测器会忽略它们。这没有问题：离开靠区域退出，到达靠下面的进入确认采样。
- `onVisit`：CLVisit。

```mermaid
stateDiagram-v2
  [*] --> Unknown
  Unknown --> Inside: regionState inside 或 fix 在半径内
  Unknown --> Away: regionState outside 或 fix 超出 radius+awayMargin
  Inside --> ExitProbation: regionExit
  ExitProbation --> Inside: 新鲜 fix(≤100m) 在 radius+awayMargin 内 (exitIsSpurious)
  ExitProbation --> Away: 否则 awaySince=exit 时刻
  Inside --> Away: fix(≤200m) 超出 radius+awayMargin
  Away --> Confirming: regionEnter（启动 45s 确认采样）
  Away --> Confirming: 慢速 fix(≤100m) 在半径内（记 firstInsideAt）
  Confirming --> Arrived: 一个慢速 fix(≤65m, 速度<1m/s) 在半径内，且有 regionEnter
  Confirming --> Arrived: 两个慢速 fix 间隔≥30s
  Confirming --> Arrived: CLVisit 到达点在 radius+50m 内
  Confirming --> Arrived: 45s 无可用 fix，且 AutoTripEngine 不在车上、上一次 speed≤2.5（confidence=region_only）
  Confirming --> Away: 快速 fix 或超出 radius+awayMargin（awaySince 保持不变）
  Arrived --> Inside: away<minAway 或冷却内（不发事件，清 awaySince）
  Arrived --> Gate: 否则产生到达事件
  Gate --> Inside: 放行：发送（pending + clientId）
  Gate --> Held: hold：保存 heldArrival(at, reason, sosId)
  Held --> Inside: 释放时仍在里面：发送（afterSosId）
  Held --> Away: 释放时已离开：静默丢弃
```

要点：

1. **区域进入不再单独算到达**。进入时调用 `AdaptiveLocationManager.requestArrivalConfirmation(zoneId)`：
   - 在 `beginBackgroundTask("arrival-confirm")` 内把 `desiredAccuracy` 临时设为 `kCLLocationAccuracyNearestTenMeters`、`distanceFilter = none`，并且 `startUpdatingLocation()`（`.safe` 下标准定位是关着的）；
   - 拿到结论或 45 s 后调用 `configure(for: currentMode)` 恢复原模式（`configure` 会先 `stopUpdatingLocation`，L313）；
   - `allowsBackgroundLocationUpdates` 已经为 true（L179）；
   - `.sos` 模式下不做（已经是最佳精度，也不能被 `configure` 打断）；车上（`isVehicleRide`）或正在录行程（`isRecordingTrip`）时也不做，它们已经在用 GPS，直接吃 `onAnyFix`；`lowBattery` 下不做，直接走「无 fix」分支；**暂停共享时不做**（不在暂停期间打开 GPS）；
   - Explore 模式下不做（`ExploreMode.isActive`）。
2. **只有确认完成后才切到 `.safe`**。`didEnterRegion`（L708-715）对 arrival 区域不再立即 `switchMode(.safe)`，`.sos` 守卫保持不变。`.safe` 的 `reportIntervalSec` **保持** `.infinity` 不变：检测器改吃 `onAnyFix` 后已不再依赖上报节奏，而把它改成 1800 s 会改变所有用户在安全区内的上报频率、电量和 BigQuery 数据量，超出本功能范围。
3. **GPS 抖动被拒时不消耗 `awaySince`**。Confirming → Away（快速 fix、超出范围）时 `awaySince` 保持原值，紧随其后的真实到达仍然算数。只有确认人确实在里面时才清除：被接受的到达、被 hold 的到达，以及 away<minAway / 冷却内（这两种情况人确实到了，只是不该再通知）。
4. **驶过家门**：45 s 内出现 speed > 2.5 的 fix，或 `AutoTripEngine` 报告在车上 → 回到 Away。之后只要下一个 regionState 或 fix 满足条件，仍然能触发。代价是：没有 GPS、又在车上停下的情况会延后到下一次唤醒。
5. **地点重叠**（例如家在 1 km 的校园圈里）：同一次进入采样中，只让半径最小的地点产生事件。冷却按地点各自计算。
6. **Held 交还**：
   - 服务端返回 `skipped:"sos"|"paused"` 时，用 `PendingHomeArrival.awaySince` 恢复检测器，同时写入 `heldArrival`，而不是丢掉这次到达；
   - build 79 起，排队路径的 `onResult` 也读应答体（`sendQueuedNow` 已经拿到 `Data`，`APIClient.swift:504-522`，只需把它传给新的 `onResponse(Data?)` 回调），只在 `notified > 0` 且没有 `skipped` 时才提示「家人已知道」；
   - 重启后由 flush 送达的那一份没有回调，靠「pending 留到读到应答」（4.2）补上：下次启动用同一 clientId 重发，读 duplicate 应答。

### 6.3 20 区域预算（`rebalanceGeofences`，L494-560）

```
available = 20
          − count(monitoredRegions where id hasPrefix "shoudeng-tag-")   // BLE beacon
          − 1                                                             // buffer_zone
          − (autotrip:departure 存在 ? 1 : 0)
```

（今天的 `maxGeofenceRegions = 19` 已经为 buffer 预留了 1 个，`budget = 19 − fence`，L515；新公式只是再减去 BLE。）

**BLE beacon 优先**：`shoudeng-tag-*` 区域由 `BLETrackerService` 用自己的 `CLLocationManager` 注册（`BLETrackerService.swift:239-244`），其中包括 SOS 紧急按钮，它们**永远优先于**任何安全区或到达地点。iOS 的 20 个上限按 App 计算，不按 manager 计算。所以：
- 增删 tag 时，`BLETrackerService` 先通知 `AdaptiveLocationManager` 置 `bufferZoneCenter = nil` 并立即 rebalance（腾出位置），**然后**再 `startMonitoring`；
- beacon 注册失败的回调只会到 `BLETrackerService` 的 delegate，`AdaptiveLocationManager.monitoringDidFailFor` 看不到，BLE 那边也要处理并记日志。

**排序**

1. 家（开启时）；
2. 回家计时的 `destinationPlaceId`（P5）；
3. 开启通知、距离 ≤ 50 km 的地点，按距离从近到远；
4. 普通自定义区域，按距离从近到远。

**其他规则**

- `priorityZoneId: String?` 改为 `priorityZoneIds: [String]`，内容为前三档。
- **buffer 半径动态调整**：`clamp(0.5 × 到最近一个未注册的通知地点的距离, 500 m, 2 km)`。这样在接近一个未被监控的地点之前就会发生换入。
- **buffer 退出时用新鲜 fix**：调用 `requestLocation()`，10 s 内没有结果才回退到 `lastReportedLocation`，并跳过 `0.8 × 2 km` 的提前返回检查。
- **新增 `locationManager(_:monitoringDidFailFor:withError:)`**：
  - 记日志；
  - 从目标集合中移除该区域；
  - `HomeArrivalStore.markUnwatched(id)`，UI 显示「暂时无法监控这个地点」；
  - 下次 rebalance 时重试。
- **新注册的地点**立刻 `requestState(for:)` 一次，让检测器从正确的 Inside 或 Away 状态起步。
- **服务端返回的同一地点不重复注册**（见 4.1(2)）：开了通知的地点只以 `safezone:place-<id>` 注册，不再以 `safezone:${uid}_<id>` 注册。
- 上限：1 个家 + 8 个通知地点 + 1 个 buffer + 1 个 fence = 11，再加 BLE。BLE tag ≤ 9 个（没有 fence 时 ≤ 10 个）时，所有通知地点都能被监控；普通安全区只分到剩下的名额。`BLETrackerService` 目前没有 tag 数量上限，tag 再多时，远处的通知地点会先被挤掉（UI 显示「暂时无法监控」），家始终保留，除非 BLE 占满 18 个以上。

### 6.4 Hold 门（`homeArrivalHeldReason` 推广为 `arrivalHeldReason(place)`）

**优先级**

`paused`（已持久化）> `sos`（`activeSOSEvent != nil`，包含静默、锁屏静默和胁迫隐藏）> `role`（`!isProtectedSide`）> `shift`（`depot && activeDuringShift` 除外）> `signedOut`。

**hold 期间**

- 检测器照常运行，消费约 1 Hz 的 SOS fix，状态保持准确（暂停时没有 fix，见 6.2）；
- 产生的事件只存为 `heldArrival`；
- 例外：SOS 是隐蔽的（`isSOSHidden`，`SOSEndPolicy.swift:353`）时，按 R2b 在本机做出与平时一样的表现，同时仍保留 `heldArrival`。

**释放触发**

- 现有的 `CombineLatest`（`AppCoordinator.swift:386-394`）；
- `endShift`（`AppCoordinator+Rider.swift:116`）；
- 新增：
  - 切回本人身份（`AppCoordinator+Roles.swift:110`）；
  - `onLoginComplete`；
  - 暂停到期。

**释放时的动作**

- `askWhereIAm()`：对家和每个通知地点调用 `requestState`，再做一次 `requestLocation`；
- 仍在里面 → 用新的 clientId 发送：`arrivedAt` = **释放时刻**（与 build 78 的 `homeArrivalHoldEnded` 一致，`AppCoordinator+HomeArrival.swift:128-129`），`detectedAt` = 原始检测时间（只用于展示）；SOS hold 的带上 `afterSosId`。如果 `arrivedAt` 取原始时间，SOS、骑手当班、暂停常常超过 1 h，服务端会按 stale 不推送，Q11 的「SOS 结束后告诉家人已在家」就永远发不出去。旧服务端会忽略 `detectedAt`，行为与 build 78 相同；
- 不在里面 → 静默丢弃；
- 隐蔽 SOS 期间已经在本机显示过的到达（R2b），释放发送时不再弹本机通知。

**过期的本地 SOS 副本**

- 区域唤醒时，如果存在 `heldArrival(reason:"sos")`，且本地 SOS 副本超过 60 s，调用一次 `refreshOwnSOSStatus()`，限频每 10 min 一次；
- 服务端已结束 → `clearEndedSOSLocally` → 释放。

### 6.5 预计到达 / 未到（P5，基于 `home_timers`）

```mermaid
stateDiagram-v2
  [*] --> armed: POST /v1/home-timer (destinationPlaceId, graceMin)
  armed --> arrived: 匹配地点的到达 (arrival.ts 事务内)
  armed --> cancelled: 一键取消 (截止前，同今天)
  armed --> checking: deadline 到 (scheduler 认领)
  checking --> armed: 本人「我没事 +15」(锁屏≤3 次、合计≤60min)
  checking --> arrived: 到达
  checking --> cancelled: 取消需 owner proof；胁迫码 = 表面取消 + triggerSOS(.duressPassword)
  checking --> guardiansTold: deadline+graceMin 仍无到达/应答
  guardiansTold --> arrived: 到达 → 一条 active「已到达，晚了 N 分钟」
  guardiansTold --> cancelled: owner proof / 守护者安全确认得到安全词
  armed --> frozen: SOS 打开
  checking --> frozen: SOS 打开
  guardiansTold --> frozen: SOS 打开
  frozen --> armed: SOS 被真实结束 → deadline=max(deadline, now+30min)
  arrived --> [*]
  cancelled --> [*]
```

各阶段的行为：

- **checking（L1，只发给本人）**：
  - 服务端发 `homeTimerCheck` 推送，`time-sensitive`，类别 `ARRIVAL_CHECK`，按钮为 OK+15 / 需要帮助 / 不来了；
  - 手机已经用同一个标识 `ht-check-{id}` 排好本地通知，离线也会提醒，两者只显示一条；
  - 选「需要帮助」→ 打开 App → `requestSOS(.longPress)` 流程，带正常的 5 s 取消窗口。服务端绝不因为一次未认证的点击直接创建 SOS。
- **guardiansTold（L2）**：
  - 复用现有的 `escalationOutbox` 和 `home_timer_expired`（`time-sensitive`）；
  - `last_seen` 只发给 `canSeeLocation` 的守护者，暂停期间完全不带。
- **旧的计时文档**（没有 `graceMin`）：维持今天到点直接进 L2 的行为。
- **安全计时器（DeadManSwitch / `safety_timers`）永远不会因为到达而取消**。到达时如果它处于开启状态，且没有 SOS hold，手机弹出本地通知「你已到家，要停止安全计时吗？」，点开后进入 `DeadManSwitchView`，由本人自己点取消。注意：**今天的取消是一键的**（`DeadManSwitchView.swift:247`、锁屏 `AppCoordinator+LockScreen.swift:100`），没有 owner proof，也没有胁迫码分支。是否给安全计时器的取消加上 owner proof 与胁迫码，是单独的决定（Q17），不属于本功能；在那之前，本设计只保证到达本身不会取消它。
- **自动升级为 SOS（L3）不在本期**，见 Q6。

### 6.6 GCJ-02

- 地图选点和搜索结果一律用 `ChinaCoordinates.fromMap` 转回 WGS-84 再保存（同 `HomeSetupSheet`）。所有区域和距离计算都用 WGS-84。
- 顺带修正 `MapKitPlaceNamer`（`AutoTripEngine.swift:576-596`）：发请求前用 `toMap`，比对 40 m 前用 `fromMap`。

---

## 7. 与 SOS 的整合规则

**总规则（每条都有手机端和服务端测试）**

- **R1**：任何到达代码路径都不得调用 `cancelSOS`、`concealSOS`、`/v1/sos/resolve`、`acknowledgeSOS`，也不得改动升级流程。`SOSEndPolicy.swift:30-33` 的「只能开始不能结束」原则扩展到到达。后端测试断言：SOS 期间发生到达后，`sos_events` 除 `placeContext` 外没有任何变化。
- **R2a（可见 SOS）**：SOS 在本机可见（`isSOSVisiblyActive`，`SOSEndPolicy.swift:347-350`）时，本人手机上**不出现**任何到达痕迹：没有通知、时间线条目、状态文字或卡片变化。`HomeArrivalViews.heldKey`（L200-207）继续不提供 `sos` 分支。
- **R2b（隐蔽 SOS：静默、锁屏静默、胁迫码触发、胁迫码「结束」）**：本机的到达表现必须和**没有 SOS 时完全一样**，与 `concealSOS` 的原则一致（「Same entry as a real end, so the timeline gives nothing away」，`AppCoordinator.swift:2459`）。否则拿着手机的人会发现：平时一到家就有的「已告诉家人」这次没有出现。
  - 手机：照常写本地时间线（确定性 id，见 5.5）、照常弹被动通知「已告诉家人」、照常更新开关下的「18:40 已告诉家人」；同时保留 `heldArrival(sosId)`，供 SOS 真实结束后补发。
  - 手机照常发送报告（不带任何 SOS 标记）。服务端按 5.2 第 4 步查到 SOS 并判定为隐蔽 → 存 `skipped:"sos", covert:true`，**不推送给守护者**，但应答和一次正常送达一样（`notified` = 本来会通知的人数，不带 `skipped`、`heldSosId`）。这一条同时覆盖手机自己不知道的、由服务端拉起的胁迫 SOS（安全确认里输入胁迫码，`safetyCheck.ts:567-577`，`triggerMethod:"duressPassword"`）。
  - 本人的数据导出（`exportAccount`，`accountData.ts:700`）对这类报告去掉 `skipped`、`covert`、`heldSosId`、`afterSosId`，与 `sosShownToSelf` / `sosEventForSelf` 的做法一致。
  - 本机的任何提示、时间线、导出都**不出现** SOS 相关字样（不使用 `timelineAfterSOS` 之类的文案）。
- **R3**：服务端独立守住 R2a/R2b 中「不告诉守护者」的部分（事务内检查，加上 `wanted()` 发送前复查）。
- **R4**：到达推送的级别永远低于 SOS：只用 passive 或 active，不用 critical。
- **R5**：自动到达**永远不算报平安**：不写 `checkins`、不调用 `noteCheckIn`，不满足也不取消漏报提醒（`checkinOverdue`）、静默报警时间窗（`silent_alarm_schedules` / `silentAlarmCheck.ts`）、安全确认（`safetyCheck.ts`）或安全计时器。被人挟持的人也可能被带到家门口。

| # | 情况 | 手机端 | 服务端 | 守护者看到 |
|---|---|---|---|---|
| 1 | 可见 SOS 进行中，本人到家或到达地点 | `.sos` 模式不变；检测器继续消费 SOS fix；事件存为 `heldArrival(sosId)`；不提示、不写时间线 | 收不到请求（手机 hold） | 只有 SOS 告警与升级；P4 起有 `canSeeLocation` 权限的人会在 SOS 页看到「手机位于：家 · 21:40」（`placeContext`，不含地址） |
| 2 | 静默 SOS（`duressPassword` / 锁屏静默）期间到达 | R2b：保留 `heldArrival(sosId)`，但本机照常显示「已告诉家人」、写本地时间线；照常发送 | 查到 SOS 且为隐蔽 → 存 `skipped:"sos", covert:true`，不推送；应答与正常送达一样 | 同 1；本人手机上没有任何异样 |
| 3 | 胁迫码「结束」SOS（`concealSOS`）后到家 | `activeSOSEvent` 仍保留（`concealSOS` 不清它，`AppCoordinator.swift:2444-2467`）→ 按 R2b 处理，看起来和真实结束后到家一样 | `sos_events` 仍开着（`duressCancelled`，`sos.ts:252-272`）→ 同 2 | 胁迫告警（`sendSOSCoercionAlert`）照常；**不会**收到「已到家」 |
| 4 | SOS 之前检测到的到达，排队到 SOS 期间才送达（离线队列或登录 resync） | build 79：读应答。可见 SOS → `skipped:"sos"` → 交还检测器并 hold，不提示；隐蔽 SOS → 应答看起来正常，照常提示。build 78：排队路径可能提示「家人已知道」（`AppCoordinator+HomeArrival.swift:287-293`）；隐蔽 SOS 下这恰好是正确的表现，可见 SOS 下是已知兼容问题。build 79 另外在 `triggerSOS` 时把 OfflineQueue 里还没发出的 `/v1/arrival-report` 项取出来（`offlineQueue.removeItems(where:)`，同 `cancelSOS` 的做法，`AppCoordinator.swift:2497-2500`），转成 `heldArrival` | 事务查到 SOS → 存报告，`skipped:"sos"`，不推送，不写时间线。OfflineQueue flush 先发 SOS 项、逐个顺序发送（`APIClient.swift:672、709`），但 SOS 项发送失败（keep）时循环会继续，后面的到达仍可能先到，所以上面那一步手机端的取出是必要的 | 不收到「已到家」 |
| 5 | 本人用 owner proof 真实结束 SOS 时人在家 | `CombineLatest` 释放 → `askWhereIAm` → 仍在家 → 新 clientId，带 `afterSosId` | 校验 SOS 已关闭 → 推送 `arrivedAfterSOSBody`（active） | 先收到「SOS 已结束」（`sos.ts` resolve），再收到「X 已在家」，两条独立 |
| 6 | 守护者或服务端结束 SOS，手机只在后台被区域唤醒 | 存在 heldArrival 且本地副本超过 60 s → `refreshOwnSOSStatus`（限频）→ `clearEndedSOSLocally` → 释放，同 5 | 同 5 | 同 5 |
| 7 | 到达发生在 SOS 打开之后、发送之前（竞态） | — | `wanted()` 发送前复查 → 停止发送，转为 `skipped:"sos"` | 不收到；已经发出的推送无法撤回（风险 7） |
| 8 | 回家计时进行中，到达目的地（P5） | 计时 UI 刷新为「已结束 · 你到家了」 | 事务内把计时设为 `arrived`；只发一条推送 | 一条「X 已按时到家」或「晚了 N 分钟」，不再另发 `homeTimerDismissed` |
| 9 | 回家计时进行中，SOS 打开 | — | scheduler 把计时设为 `frozen(frozenBySosId)`，不发 L1/L2 | 只看 SOS；真实结束后计时恢复，并至少顺延 30 min |
| 10 | 安全计时器（dead-man）开启时到家 | 不取消；无 SOS 时弹本地提示「停止安全计时？」→ 打开 `DeadManSwitchView`，由本人取消（今天是一键取消，owner proof 与胁迫码见 Q17） | `safety_timers` 不受到达影响 | 计时到期时照常由服务端拉起 SOS（`safetyTimer.ts:120`） |
| 11 | 共享已暂停时到达 | hold（`paused` 已持久化，重启后依然有效）；暂停结束后若仍在里面再发送 | 自动来源 → `skipped:"paused"`，不存储 | 不收到 |
| 12 | 暂停期间触发 SOS | `triggerSOS` → `resumeTracking`（不变：安全优先于隐私）；到达转为 `sos` hold | 不变 | SOS 照常 |
| 13 | 骑手当班时路过家 | `shift` hold；`endShift` 释放后重新检查 | — | 不收到；crew 永远收不到到达 |
| 14 | 骑手当班时到达 depot，且 `activeDuringShift=true` | 放行（只限 depot） | 正常推送给受邀守护者 | 家人收到「X 已到达站点」（`shareName` 开启时才有名字）；crew 不收到 |
| 15 | 骑手当班撞车并标记受伤（`crashReport` SOS） | 同 1 | 同 1；计时设为 frozen | SOS 与 crew SOS 通道不变 |
| 16 | 守护者链接 `canSeeLocation=false` | — | 推送用 `arrivedSomewhereBody`；时间线、`/recent`、看板都去掉 kind 和名字（Q1） | 「X 已安全到达 18:40」，看不出是哪里 |
| 17 | 试用期已结束 | 检测与发送照常（TrialGate 只是 UI 层）；SOS 不受影响 | 不拒绝 | 照常 |
| 18 | Explore 演示：练习 SOS 时触发脚本化到达 | 演示 coordinator 的 hold 门先拦下（`activeSOSEvent != nil`）；DemoStore（`activeSOS(for:)`，`DemoStore.swift:214`）收到时同样返回 `skipped:"sos"`；演示横幅提示「SOS 期间不会告诉家人到家」 | 不涉及真实服务端 | 演示角色看到的行为与生产一致 |
| 19 | 服务端拉起、手机还不知道的 SOS（安全计时器到期、跌倒兜底、安全确认胁迫码） | 手机照常发送 | 查到 SOS → 不推送。可见类（`deadManSwitch`、`fallDetection`）回 `skipped:"sos"`，手机 hold 并调用 `refreshOwnSOSStatus`；隐蔽类（`duressPassword`）按 R2b 回答 | 不收到「已到家」 |

---

## 8. 前端

### 8.1 本人（我关注的家人朋友）端

新文案一律用「家人」，不用「被守护者」。

**简洁首页**（`SimpleProtectedHomeView.swift:329`）：**没有地图**
- 保留 `HomeArrivalControl(.compact)`。有地点时状态行显示「家 + 2 个地点」（`arrivalPlaces.count`）。
- 手动点「我到家了」：仍然走 `/v1/checkin`，现有的撤销倒计时保留；之后照旧提示 `offerHomeArrival`。
- 新增「把当前位置存为…」入口：
  - 位于开关下方的次要文字按钮，只在已开启时出现；
  - 规则用 `HomeSetupLocator`：精度 ≤ 100 m，≤ 60 s，需要精确位置；
  - 选类型 chip，半径默认 150，`shareName` 默认关；
  - 不画地图；搜索地址只显示文字行列表。

**完整首页**（`ProtectedHomeView` → `ArrivalReportView`）
- 发送改为带 `clientId` 的 `postQueued`，修掉重试重复和失败直接丢的问题。
- 选了预设 chip（学校、单位、宿舍、朋友家…），并且当前不在已保存的地点里 → 一次性提示「下次到这里自动告诉家人？」（`offerAfterArrival`）。
- 已经保存为通知地点的 chip 显示「自动」小标签。

**骑手首页**（`RiderViews.swift:141`）
- 卡片不变，当班时隐藏。
- 「站点（Depot）」类型只在骑手的 `RiderSettingsView` 中提供，`activeDuringShift` 开关的说明文字为「当班到达站点也告诉家人；你的骑手队友不会收到」。

**设置**（`ProtectedSettingsView.swift:227-231`、`RiderSettingsView.swift:28-35`）

分区改名为「到达时告诉家人」（`arrivalPlaces.section`），内容如下：
- 第 1 行：现有的 `HomeArrivalControl(.row)`，不变。
- 每个地点一行 `ArrivalPlaceRow`：
  - 类型图标与名称；
  - 本机保存的地址标签；
  - 通知开关；
  - 状态：「18:40 已告诉家人」「暂时无法监控」「需要始终允许定位」，或 hold 原因（只显示 paused、shift、role，**不显示 sos**）。
- 「添加地点」→ `PlaceSetupSheet`：由 `HomeSetupSheet` 加一个参数 `target: .home | .place(ArrivalPlace?)` 泛化而来。
  - 类型 chip；
  - 名称，≤ 40 字；
  - 位置：当前位置、搜索、地图选点（地图**只在这里出现**）；
  - 半径 100 / 150 / 250 / 400；
  - 「告诉谁」：全部家人，或从 `myGuardians` 中勾选；
  - 「让家人看到地点名称」：默认关，脚注写明「家人永远看不到地址和地图」。
- 左滑删除 → `DELETE /v1/safe-zone/:id`。
- 最多 8 个地点，满了提示。只能在线创建。
- 第一次打开任意地点通知时，展示 `DisclaimerCopy.FeatureDisclosure.arrivalNotices`，并调用 `ConsentLogger.logFeatureDisclosure`，加上 consent item `arrival_notices`。build 78 的老用户首次打开时会看到一张不阻塞的补签卡片。

**本人本地提示**
- 「已告诉 妈妈、爸爸：你到达了学校」，或「已排队」「没有可告诉的家人」，都是被动通知。
- **可见 SOS 存在时不显示**（R2a）；**隐蔽 SOS 时照常显示**（R2b）。
- 文案永远不提 SOS，包括 SOS 结束后补发的那次（「SOS 结束后已在家」只给守护者看）。
- 标识用 `home-arrival-\(clientId)`（今天的格式，`AppCoordinator+HomeArrival.swift:336`），同一次到达后来的提示会替换前一条。

### 8.2 守护者端

1. **推送**：`PushService` 注册 `ARRIVAL` 类别（动作：打开、打电话）。`route()`（L515-563）已经处理 `arrival_report` → `openPerson`；补上 `checkin_safe` 和 `home_timer_*` 的 `person_id` 深链。前台收到这些推送时也调用 `onPersonStatusPush`。
2. **时间线**（`GuardianMemberDetailView.swift:476-481`、`GuardianRecordsView.swift:244/316/414/437-443`）：
   - kind place 按 `placeKind` 选图标：`graduationcap.fill`、`briefcase.fill`、`bed.double.fill`、`person.2.fill`、`shippingbox.fill`、`mappin.circle.fill`；
   - 文案为「到达了学校」或「已安全到达」，带 `after_sos` 的显示「SOS 结束后已在家」。
3. **卡片**（P4，`GuardianHomeView.statusDetail` L834-845）：
   - `lastArrival` 比 `lastCheckIn` 新时，显示「18:40 到家」「15:40 到达学校」，或隐藏位置时的「15:40 已安全到达」；
   - 措辞是事件时间，不暗示「现在在哪」，12 h 后回到 check-in 文案；
   - `ProtectedPerson`（`User.swift:104`）新增 `lastArrival`。
4. **设置**（`GuardianSettingsView.swift:270-291`）：
   - 新增「到达通知：全部 / 静音 / 关闭」，即 `@AppStorage("notif_arrivals")` → `notificationPrefs.arrivals`；
   - 原来的「平安（check-in）」开关只控制 check-in；
   - `syncNotificationPrefs`（`AppCoordinator.swift:3232`）同步这些设置。
5. **SOS 页**（P4，`GuardianAlertResponseView`）：只对 `canSeeLocation` 的守护者显示 `placeContext` 行。
6. **守护者不能查看、创建或编辑地点**，详情页也没有地点地图。只显示「她开启了：家、学校」这类名词：只列 `shareName` 的名字，其余显示为「1 个地点」（P4，可选）。

### 8.3 Explore / 演示

- **DemoStore**（`DemoStore.swift:285-327, 553-576`）：
  - 镜像 `POST /save`（新字段）、`DELETE /:id`、`GET /v1/safe-zones`，以及 `GET /v1/safe-zone/home` 的 `features.arrivalPlaces = true`（否则演示里的地点 UI 永远不出现）；
  - `recordHomeArrival` 泛化为 `recordArrival(kind, placeId)`，clientId 去重。今天的匹配只认 `kind == "home"`（L568），`kind:"place"` 要加一条分支；
  - 演示 SOS 活动时（`activeSOS(for:)`，L214）返回 `skipped:"sos"`。
- **演示里不碰 CoreLocation**：`requestArrivalConfirmation`、`askWhereIAm`、新的 `requestState` 调用和 `refreshOwnSOSStatus` 触发都要在 `isDemo` / `ExploreMode.isActive` 时直接返回（与 `askWhetherHome` 的 `!isDemo` 守卫一致，`AppCoordinator+HomeArrival.swift:107`）。
- **预置地点**：妈妈「单位」，骑手角色「站点」。
- **ExploreModeController**：新增脚本步骤 `explore.step.autoArrival`。
  - 它调用 `sendArrival(placeId:)` 的演示分支（与生产同一个函数），让 `.arrivedHome` 横幅终于走得到；
  - 横幅泛化为 `.arrived(personId, placeKind, at)`，文案与真实推送一致，不带城市。
- **DemoTour**：在 `mom.homeSafe` 之后加 `mom.autoArrival` 引导步。
- 演示 coordinator 仍然 `updateSafeZones(monitor:false)`，不启动 CoreLocation，不碰真实的家和 `monitoredRegions`。

---

## 9. 隐私与合规

1. **由本人决定**：只有本人能创建地点、命名、开启通知、选择收件人、设置 `shareName`。服务端路由只认 uid，守护者读不到 `safe_zones`。
2. **离开手机的数据**：
   - 地点中心与半径，存在 owner-only 文档里，用于换新手机时恢复；
   - 地点名称，用于服务端拼文案，是否给守护者看由 `shareName` 决定；
   - 地址标签不上传；
   - home/place 的到达上报不带坐标。
3. **守护者看到什么**：

   | 链接 / 设置 | 家 | 地点 |
   |---|---|---|
   | `canSeeLocation` 开，`shareName` 开 | 「X 已安全到家」 | 「X 到达了「XX 中学」」（本人起的名字） |
   | `canSeeLocation` 开，`shareName` 关 | 「X 已安全到家」 | 「X 到达了学校」（只有类型名词；类型为 `other` 时为「X 已安全到达」） |
   | `canSeeLocation` 关 | 「X 已安全到达」（**与 build 78 不同**，Q1） | 「X 已安全到达」 |

   推送、时间线（`withoutPlaces`）、`/recent`、看板 `lastArrival`、SOS `placeContext` 统一适用这张表。
   原稿第二行写的是「X 已安全到达」，但 5.3（`place_kind` 发给能看位置的守护者）、5.4（`/recent` 返回 `placeKind`）、8.2（按 `placeKind` 选图标和「到达了学校」文案）都会把类型给出去，前后矛盾。这里统一为：**类型（学校/单位/宿舍/朋友家/站点）对能看位置的守护者可见；`shareName` 只控制本人起的名字**。设置页的 `shareName` 脚注要写清楚这一点。
4. **修复现有泄露**：
   - `AutoTripEngine.handleVisit`（`AutoTripEngine.swift:162-179`）：在家或 `shareName=false` 的地点产生的 visit，上传时 `placeName = nil`、`safeZoneId = nil`，**并且标记为不要命名**。否则 `nameUnnamed()`（L498-510）会因为 `placeName == nil && address == nil`，用 MapKit 把这次 visit 反查成街道地址上传，等于把家的地址交给有 place 权限的守护者，修复反而更糟。
   - `safeZoneName`：在源头 `AdaptiveLocationManager.report`（L634）对家和通知地点给 `nil`，这样 `/v1/location/report`（`AppCoordinator.swift:2677`）和批量上传（`LocationBatchUploader.swift:106`）两条路都不再带出去；`isInSafeZone` 布尔值保留。只改 `handleLocationUpdate` 会漏掉批量上传。
   - 删除 `AdaptiveLocationManager.classifyDwellPoint`（L862）中「住所」这条死规则（L873）。
   - **边界说明**：auto-trip 的 visit 与 ride 记录本来就带精确坐标（`PlaceVisitUpload.latitude/longitude`），本人在 auto-trip 里开了 place 共享时，守护者可以经 `GET /v1/places/visits` 看到（`places.ts:158-190`，`canViewMovement(..., "place")`），其中也包括在家的 visit。这是 auto-trip 单独同意的共享，不属于本功能；本设计的「守护者看不到地址」只对到达通知这条链路成立，设置页脚注不要写成绝对承诺。
5. **只通知受邀守护者**：收件人只来自 `guardian_links`，并经过 `guardiansToTell` / `deliverableTo` 的世界隔离。crew（`users.riderWatchers`、`rider_shifts.watcherIds`、`crews.memberIds`）和合作机构（`org_members`）都不在收件人中。watch-back 链接（`watchBack:true`）在 `guardian_links` 里，会被当作普通守护者。
6. **暂停**：手机和服务端两侧都拦截。SOS 仍然可以覆盖暂停，但这只对 SOS 本身成立。
7. **同意与文案**：
   - 新增 `FeatureDisclosure.arrivalNotices`，配合 `ConsentLogger`；
   - `LegalView.swift:237`（英文）的定位条目，以及同文件里另外 4 种语言的对应条目，补上「你保存的地点（家和其他）存在你的账号中；家人只会知道你到了以及地点类型，你起的名字只在你选择时显示」；
   - 修正 `AppCoordinator.swift:191` 的过时注释（「home is kept on this phone only」）；
   - 5 种语言的 InfoPlist 位置用途说明同步更新。
8. **保留与删除**：
   - `arrival_reports` 和 `timeline_entries` 沿用 `retentionFields(uid,'checkin')` 的 TTL；
   - `safe_zones`、`arrival_reports` 已经在 `accountData.ts` 的删除（L625-626）和导出（L749-751）范围内，整文档导出，新字段自动包含。**例外**：`arrival_reports` 的导出要像 `sosEventForSelf` 一样过一遍本人视图（R2b），去掉隐蔽 SOS 留下的 `skipped:"sos"`、`covert`、`heldSosId`、`afterSosId`；
   - `home_timers` 已经在导出（L713）和按 id 删除（L609）列表里，无需改动；
   - 已有问题（不是本设计引入的）：`user_telemetry` 整文档导出（L713），其中的 `activeSosId` 在胁迫 SOS 期间也会出现在本人的导出里。本设计新增的 `atPlace`、`arrivalPushAt` 不含 SOS 信息。
9. **合规检查**：上线前跑一遍 `legal-compliance` 的 PIPL / GDPR 检查和 `app-review-guard` 的 Info.plist 检查。

---

## 10. 分阶段上线

总原则：
- **后端先于需要它的 App 发布**，而且每次后端部署都兼容 build 78 与当前线上服务端；
- 部署顺序为 indexes → rules（不变）→ functions `--force`，从包含 gen-2 迁移和 synth guard 的分支部署；
- **每次部署都需要用户明确同意。**

### P0：后端加固（不改 App，build 78 立即受益）

**文件**
- `routes/arrival.ts`：
  - 改用 outbox 推送（`openOutbox` / `deliverOutbox`、`mapLimit 5`、在 `prepare` 里直接读 `guardian_links` 以取得 `canSeeLocation`、`finish` 写顶层 `notified`）；
  - 事务内检查 SOS（含隐蔽 SOS 的应答，R2b），并加上 `wanted()` 复查；
  - 每个应答都带 `success` 和 `reportId`；
  - 暂停检查保持不变；
  - `notificationPrefs.arrivals` 开关，默认 `all`，行为不变；
  - duplicate 和 recent 时如实返回 `notified`；
  - 与 `lastCheckinPushAt` 跨类型去重；
  - `/recent` 排除 `skipped:"sos"` / `covert` 的报告（5.4）。
- `services/dueAt.ts`：`DeliverSpec.wanted` 可接收 `tx`、可异步、可返回 skip 原因；旧的同步调用方不变（5.2）。
- `services/sosTrigger.ts`：`createSOSEvent` 把 `silent: true` 写进 `sos_events`（4.1(8)）。
- `services/accountData.ts`：`arrival_reports` 导出走本人视图（R2b）。
- `routes/telemetry.ts`：`notifyGuardiansOfCheckin` 与 `arrivalPushAt.home` 跨类型去重。
- `scheduled/homeTimerCheck.ts`：增加 arrival outbox 兜底一轮。
- `routes/homeTimer.ts`：`/dismiss`、`/expire` 每个守护者单独 try/catch，推送 data 带 `person_id`。
- `routes/user.ts:182`：接受 `arrivals`（字符串枚举，单独校验）。
- 不用改 `firestore.indexes.json`：`arrivalOutboxUntil` 是单字段范围查询，用自动索引（4.1(6)）。

**测试（jest）**
- 扩展现有的 `__tests__/arrivalHome.test.ts`（或新建 `arrival.test.ts`）：
  - 实例在推送中途挂掉 → 兜底补发，不会报告「已告诉」；
  - 推送进行中收到 duplicate → `pending`；
  - SOS 打开 → 不推送；duressCancelled 时仍然拦住；
  - 隐蔽 SOS（`duressPassword`、`silent`、`duressCancelled`）→ 不推送，应答不含 `skipped` / `heldSosId`；可见 SOS → `skipped:"sos"`；两种都带 `success`、`reportId`；
  - SOS 在事务之后、发送之前打开 → `wanted()` 停止发送，报告写上 `skipped:"sos"`；
  - `/recent` 不返回 SOS 期间存下的报告；
  - 本人导出里看不到隐蔽 SOS 的痕迹；
  - 跨世界的守护者不计数；
  - 偏好设为 off；
  - check-in 与到家跨类型去重。
- 「SOS 期间送达的排队到家报告」场景也放进上面这个文件。原稿写的 chen-scenarios 套件在这个分支里不存在（`src/__tests__/` 下没有）。

**兼容性**：build 78 的 `skipped` 是 `String?`，直接路径对任何 `skipped` 都不提示；排队路径的错误提示要到 build 79 才修。所有 `skipped` 应答必须带 `success` 和 `reportId`，否则 build 78 解码失败会走排队路径并提示「家人已知道」（5.2）。

### P1：后端地点（flag `ARRIVAL_PLACES_ENABLED`）

**文件**
- `routes/safezone.ts`：新字段、`clientPlaceId` 确定性 id（保留 `home`）、地点数与半径校验、`placeVersion`、`DELETE /:id`（墓碑、注册顺序在 `/home` 之后）、GET 返回新字段与 `clientPlaceId`、`PUT /home` 支持并保留 `recipients`（不再整文档覆盖）、`GET/PUT /home` 返回 `features.arrivalPlaces`。
- `routes/arrival.ts`：
  - kind place：事务内查地点、`not_notifying`；flag 关闭时 `places_disabled`；
  - 每地点 25 min 去重（`arrivalPushAt`，家与 `lastHomeArrivalPushAt` 双写）；
  - 收件人取 `recipients` 交集；
  - `afterSosId` 文案；
  - `atPlace`。
- `services/pushCopy.ts`：新文案 key，5 种语言。
- `routes/timeline.ts`：`withoutPlaces` 扩展（Q1 定案后再上线 home 的部分）。
- `arrival.ts /recent`：返回 `placeKind`。

**测试**：`safezone.test.ts`、`arrival-place.test.ts`、i18n 完整性测试（新 key × 5 种语言）。

flag 关闭时，kind place 一律返回 `places_disabled`（**不是** `not_notifying`，否则手机会删掉所有地点，见 5.2 第 2 步），`features.arrivalPlaces` 为 `false`。

### P2：iOS 引擎，build 79（没有新 UI；家的行为与 78 一致，修掉 bug）

**文件**
- `Services/Location/HomeArrival.swift`：
  - `ArrivalPlace`、`ArrivalTuning`；
  - 每地点的检测器、pending、held 和对应 key；
  - 保留 `awaySince` 的修复；
  - 进入确认的状态。
- `App/AppCoordinator+HomeArrival.swift`：
  - 泛化的处理函数，`isArrivalZone(id)`；
  - `askWhereIAm`；
  - 对 `skipped` 的 sos / paused / not_notifying / places_disabled 分别处理（交还 hold、删除地点、只停用）；
  - 隐蔽 SOS 下的本机表现（R2b）；
  - pending 留到读到应答，启动时用同一 clientId 重发（4.2）；
  - `applyMonitoredZones` 剔除与通知地点重复的服务端区域；
  - 补全释放触发；释放时 `arrivedAt` = 释放时刻、带 `detectedAt`；
  - 后台唤醒时调用 `refreshOwnSOSStatus`；
  - 排队应答解析。
- `App/AppCoordinator.swift`：
  - 接线改为 `onAnyFix` → 检测器（L1525-1582），与 AutoTrips 共用（多订阅者）；
  - 暂停持久化（L167 / 2578 / 2600，`restoreLocalState` L512）；
  - `triggerSOS` 时把队列里的 `/v1/arrival-report` 取出转为 hold（R2a 表 #4）；
  - 修正 L191 的注释。
- `Core/Algorithms/AdaptiveLocationManager.swift`：
  - `onAnyFix` 多订阅者；
  - `priorityZoneIds`；
  - 计入 beacon 的预算；
  - 动态 buffer 半径；
  - 新鲜 fix 的 rebalance；
  - `monitoringDidFailFor`；
  - `requestArrivalConfirmation`（暂停、SOS、车上、录行程、Explore 时不做）；
  - 延后切换 `.safe`（`.safe` 的上报间隔**不改**）；
  - arrival 区域的滞后距离；
  - `report()` 里对家和通知地点 `safeZoneName = nil`（L634）；
  - 删除「住所」规则。
- `Services/Bluetooth/BLETrackerService.swift`：增删 tag 前先让 `AdaptiveLocationManager` 重新分配区域（6.3）。
- `Services/Network/APIClient.swift` / `OfflineQueue.swift`：`postQueued` 增加应答回调（不改变队列格式）。
- `Services/Location/AutoTripEngine.swift`：visit 命名的隐私修复（置空名字的同时跳过 `nameUnnamed`），MapKitPlaceNamer 的 GCJ 修复。
- `Services/Network/APIEndpoints.swift`：新字段；`HomeBackupResponse` 加 `features`。

**开关**：UserDefaults `arrival_places_enabled`，默认关；同时检查服务端能力（`GET /v1/safe-zone/home` 的 `features.arrivalPlaces`，见 5.1）。家不受任何开关控制。

**测试（XCTest，`-parallel-testing-enabled NO`，iPhone 18 Pro 模拟器 `A8771668-…`）**
- `HomeArrivalDetectorTests`（扩展现有的 `ShouDengTests/HomeArrivalTests.swift`）：
  - 抖动被拒后保留 `awaySince`；
  - 12 m/s 驶过、5 m/s 骑车经过不触发；
  - 步行进入触发；
  - 室内 45 s 无 fix 走 region_only；
  - 车上无 fix 不触发；
  - 冷却按地点计算；
  - 重叠地点只让最小的触发。
- 新的 `ArrivalPlacesStoreTests`：
  - build 78 的 key 原样读出（家不丢、pending 的 clientId 保留）；
  - 首次解锁前的 reload；
  - 登出时 reset。
- 新的 `GeofenceBudgetTests`：4 个 beacon + fence + 15 个区域；家始终在；50 km 规则；buffer 半径；服务端返回的通知地点不重复注册。
- Hold 测试：
  - SOS hold → 强结束 → 带 `afterSosId` 发送，`arrivedAt` 为释放时刻；
  - 胁迫结束 → 继续 hold，同时本机表现与无 SOS 时一致（R2b）；
  - 静默 SOS 期间到达 → 本机照常提示，服务端不推送；
  - 跨重启的暂停 → hold；
  - `skipped:"sos"` → 交还；`places_disabled` → 地点保留；`not_notifying` → 地点删除；
  - 重启后排队送达的到达，下次启动能读到应答。

### P3：地点 UI 与守护者文案，build 80（打开开关）

**文件**
- `Views/Protected/HomeArrivalViews.swift`：`PlaceSetupSheet(target:)`、`ArrivalPlaceRow`、状态行计数、「把当前位置存为…」。
- `ProtectedSettingsView.swift`、`RiderSettingsView.swift`、`SimpleProtectedHomeView.swift`、`ArrivalReportView.swift`（clientId 加 `postQueued`，`offerAfterArrival`）。
- `DisclaimerCopy.swift`、ConsentLogger 的调用、`LegalView.swift:237`。
- `GuardianMemberDetailView.swift`、`GuardianRecordsView.swift`（图标与文案）。
- `PushService.swift`（`ARRIVAL` 类别、`checkin_safe` / `home_timer_*` 路由）。
- `DemoStore.swift`、`ExploreModeController.swift`、`DemoTour.swift`。
- `Localizable.strings` ×5、`InfoPlist.strings` ×5。

**验证**
- 在 iPhone 18 Pro 和 Duo 模拟器上检查 UI；
- Explore 冒烟测试：妈妈脚本化到达、演示 SOS 期间不推送；
- 用 i18n-manager 的 `check_completeness`。

### P4：守护者状态与偏好

- **后端**：`routes/guardian.ts` 看板返回 `lastArrival`；`sos_events.placeContext` 与 `GET /v1/guardian/sos/active` 的展示过滤。
- **iOS**：`User.swift`（`lastArrival`）、`GuardianHomeView.statusDetail`、`GuardianSettingsView`（到达通知三档开关）与 `syncNotificationPrefs`、`GuardianAlertResponseView`（`placeContext`）。

### P5：预计到达

- **后端**：
  - `routes/homeTimer.ts`：`destinationPlaceId`、`graceMin`、`/respond`、`/cancel`（owner proof 加胁迫码）；
  - `scheduled/homeTimerCheck.ts`：stage 状态机，SOS 时 frozen；
  - `arrival.ts`：事务内结束计时；
  - 索引：`(stage, checkAt)`、`(stage, guardianAt)`。
- **iOS**：
  - `HomeTimerView.swift`：目的地 chip（家和已存地点）；
  - L1 本地通知与动作；
  - `EndHomeTimerSheet`，复用 `SOSEndPolicy`；
  - `AppCoordinator+LockScreen.swift`：锁屏「我到了」也上报 `/v1/arrival-report`，`source:"lockscreen"`，并与 check-in 去重；
  - `DeadManSwitchService`：「你已到家，停止安全计时？」提示。
- **测试**：
  - 截止前到达 → 不出现超时告警，只有一条推送；
  - 旧的计时文档行为不变；
  - 计时与 SOS 同时存在 → frozen；
  - 胁迫取消 → 返回 200，同时通过 `clientSOSId` 加入的 SOS；
  - stale 到达仍能结束计时，并发 active 推送；
  - E2E 双机器人场景「Lily 22:00 未到家」。

### 版本兼容矩阵

| 客户端 \ 服务端 | 线上（87e2b53） | P0 | P1+ |
|---|---|---|---|
| build 78 | 现状 | 推送可靠；SOS 期间不推送；排队路径可能错误提示「已告诉」 | 同 P0（不会创建地点） |
| build 79 | 家正常；地点 UI 因缺少能力标志而隐藏 | 家正常 | 家正常，引擎就绪 |
| build 80+ | 地点 UI 隐藏 | 地点 UI 隐藏 | 全部功能 |
| build 80+，服务端从 P1+ 回滚到 87e2b53 | — | — | 能力标志在下次刷新前仍为真；这段时间里的 `kind:"place"` 会被旧服务端当成手动报告（写 `checkins`、`noteCheckIn`、不查暂停，4.3）。刷新后地点只在本地记录。**回滚服务端前先把 `ARRIVAL_PLACES_ENABLED` 关掉一天**，让手机先拿到 `false` |

---

## 11. 风险与待定问题

### 11.1 风险

1. **区域预算**：家 + 8 个地点 + buffer + fence + 大量 BLE tag 可能超过 20 个。远处的地点会暂时不被监控（UI 有提示）；buffer 换入依赖 significant-change，精度约 500 m，可能来不及。
2. **进入确认采样**：每次进入最多 45 s GPS。`beginBackgroundTask` 通常只给约 30 s，45 s 要靠正在进行的定位更新让 App 保持运行（Always 授权 + `allowsBackgroundLocationUpdates`）；在老设备上可能拿不到。没有 fix 时回退到 region_only 能保住室内到达，但车上停靠的情况会延迟。
3. **延后切换 `.safe`**：会多花一点电，一次采样周期为上限。
4. **outbox 与请求内发送并存**：如果 lease 和 `arrivalOutbox.notified` 写错，可能重复推送，必须专门测试。`dueAt.ts` 的 `wanted` 扩展会影响其他 outbox（回家计时、安全确认），回归测试要覆盖它们。
5. **地点名就是位置信息**：`shareName` 默认关，需要设置页文案说清楚。
6. **本地 SOS 副本过期**：会延迟真实的到达通知。服务端检查保证不会误推，但可能晚推。
7. **竞态**：`wanted()` 复查之后才打开的 SOS，已经发出的推送无法撤回。
8. **在其他设备删除地点**时，排队中的到达会收到 `not_notifying`。手机必须同时删掉 pending 和区域，否则会循环。
9. **build 78 排队路径**的错误提示要等到用户升级才修。
10. **P5 的「我没事 +15」是未认证操作**，可能被用来拖延告警。已限制为 3 次、合计 +60 min；L1 之后取消必须 owner proof。
11. **文案量**：约 40 个 key × 5 种语言，加 8 个推送 key × 5。漏翻会显示原始 key，靠 i18n 测试兜底。
12. **Explore 演示**：脚本步骤必须走生产同一个 `sendArrival`，否则演示和真实行为会不一致。
13. **隐蔽 SOS 的「正常」应答**（R2b）：服务端对本人的应答故意与一次正常送达相同，而守护者其实没收到。这是为了胁迫场景下的隐蔽性，与 `concealSOS` 和安全确认胁迫码的既有做法一致；但调试和客服排查时要看 `arrival_reports.covert`，不要只看应答。
14. **服务端回滚**：见版本兼容矩阵最后一行。
15. **跨类型去重的粒度**：check-in 与到家互相去重按「人」算，不按「守护者」算。一个守护者关掉了 check-in 推送、开着到达推送时，如果本人先手动点了「我到家了」，这个守护者两条都收不到。

### 11.2 待产品负责人决定

| # | 问题 | 建议 |
|---|---|---|
| Q1 | 隐藏位置（`canSeeLocation=false`）的守护者，到家时还说「到家」吗？（build 78 是说的） | 改为通用的「已安全到达」，写进发布说明 |
| Q2 | `shareName` 的默认值：全部关，还是学校、单位开、朋友家关？ | 全部默认关 |
| Q3 | 骑手当班到达站点，要告诉家人吗？ | 提供 `activeDuringShift` 开关，默认关 |
| Q4 | 首期就上每地点收件人（`recipients`）吗？ | 上：服务端成本低，UI 放在编辑页 |
| Q5 | 旧的回家计时（没有 `destinationPlaceId`）到家时自动结束吗？ | 不结束；新计时的目的地默认选「家」 |
| Q6 | 「到点未到」最终要不要由服务端自动拉起 SOS（opt-in）？ | 本期不做；需要单独评审短信、电话的误报成本 |
| Q7 | 周期性的预期日程（工作日 17:00 前到校）？ | 放到后续 |
| Q8 | 「离开某地」通知？ | 放到后续（隐私和打扰度都更高） |
| Q9 | 守护者建议地点、本人确认的流程？ | 放到后续 |
| Q10 | 通知地点上限 8 个是否合适？ | 8 个，加上家共 9 个，给 BLE 留出余量 |
| Q11 | SOS 结束后仍在家，是否补发「已在家 · SOS 已结束」？ | 补发，用 active 级别和专用文案 |
| Q12 | 到达推送默认响铃还是静默？ | 默认 active 加提示音（同 78），守护者可改为 quiet |
| Q13 | 没有 GPS 时只凭区域进入（region_only）算到达吗？ | 算（保住室内可靠性），但在车上时不算 |
| Q14 | 回家计时在 L1 之后取消需要 owner proof 吗？ | 需要，并支持胁迫码 |
| Q15 | 简洁首页能「保存当前位置为地点」吗，还是只能在设置里添加？ | 允许（不需要地图），编辑和删除只在设置里 |
| Q16 | 用户请求中的「部署」：P0 后端何时部署？ | P0 评审通过、jest 全部通过后，由用户确认再部署 |
| Q17 | 安全计时器（dead-man）今天一键就能取消（`DeadManSwitchView.swift:247`）。要不要像 SOS 一样加上 owner proof 和胁迫码？ | 单独评审，不放进本功能；本功能只保证到达不会取消它 |
| Q18 | 隐蔽 SOS 期间到达时，本机照常显示「已告诉家人」（R2b），是否接受？ | 接受：与 `concealSOS` 和胁迫码一贯的「看起来和平时一样」一致 |
| Q19 | 地点类型（学校/单位/朋友家…）对能看位置的守护者是否可见？（9.3 的表） | 可见；`shareName` 只控制本人起的名字 |

---

## 附录：三个候选方案评分

分数 1–10，越高越好。「迁移风险」和「实现成本」两项中，高分表示风险低、成本低。

| 维度 | A 渐进式 | B 统一事件引擎 | C 安全优先 |
|---|---|---|---|
| 安全（SOS / 胁迫完整性） | 7 | 8 | 9 |
| 隐私 | 7 | 9 | 8 |
| 迁移风险 | 9 | 4 | 7 |
| 电量与平台契合 | 8 | 6 | 7 |
| UX 简洁 | 8 | 6 | 5 |
| 实现成本 | 8 | 3 | 4 |
| **合计** | **47** | **36** | **40** |

**选 A 作底座的理由**

- 家的存储、区域 id、key 全部不动，build 78 的用户零迁移；
- 每一步都能单独发布；
- 后端改动都是加法。

**从 B 嫁接的设计**

- 检测器直接吃 `onAnyFix`（根治 `.safe` 饿死）；
- 统一参数表 `ArrivalTuning`；
- 发送前用 `wanted()` 复查 SOS；
- 确定性时间线 id；
- SOS 结束后的 `afterSOS` 文案；
- 动态 buffer 半径；
- 隐藏位置时一律用通用文案（待 Q1）；
- 守护者卡片显示最近到达。

**从 C 嫁接的设计**

- 服务端事务内检查 SOS，加 `sos_events.placeContext`（只给能看位置的守护者看）；
- 用 `heldArrival` 加 `afterSosId` 交还 hold 的到达；
- 进入确认时检查是否在车上；
- 每地点收件人；
- `notificationPrefs.arrivals` 三档；
- 回家计时加 `destinationPlaceId`，并用分级阶梯（L1 先问本人，L2 再告诉家人）；
- 新取消入口走 owner proof 并支持胁迫码；
- 到家与 check-in 跨类型去重；
- 解决 SOS 期间回家计时的 frozen 状态。

**明确不采用的设计**

- B 的新集合 `saved_places` / `place_events` 与整体替换 `HomeArrival.swift`：迁移风险高；
- B 的离开、未离开通知与守护者建议地点：超出本期范围；
- C 的服务端自动 SOS（L3）：误报会拨电话、发短信，代价太高，列为 Q6。
