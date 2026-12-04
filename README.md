# 成对袜赶单 · 机台—检验—装箱交付本地项目

节庆袜赶单场景的本地 Node.js（零运行时依赖，Node ≥ 24）项目：同一订单的左右袜在不同针织机上生产，
系统把**两代机台来件、检验台证据、班组办理（新订单 / 改版 / 移产）、装箱台配对封箱交运、
实物溯源与交付承诺核对**串成一条可审计的本地业务链。所有办理都落 append-only 事件账本，
断连、机台重启、检验分次补交后可用另一组款式与机器接续交付。

## 快速开始

```bash
npm test          # 19 个自动化测试（领域规则 / A·B 移产分支 / HTTP / 断连重启 / 脚本 E2E）
npm run demo      # 现场全流程演示（启动 5 个替身站 + HTTP API，断言全部通过）
npm run handover  # 单独回放 handover-scenario.json 的 A/B 两个移产分支
npm start         # 启动业务 API + 操作控制台 http://127.0.0.1:8787/
```

演示与运行数据写入 `data/`（已 gitignore）；每个演示/回放使用独立目录，可重复执行。

## 目录结构

```
src/
  domain/
    errors.mjs        # DomainError 与错误码
    store.mjs         # ledger.jsonl 只追加账本 + 启动重放
    reducer.mjs       # 事件 -> 状态（机台/启动段/筐/实物/订单/交付/箱/移产/纱卷）
    selectors.mjs     # 机台实际生效款判定、同规格配对、交付核对、移产可行性、溯源
    operations.mjs    # 全部办理用例（校验 + 落账）
  adapters/
    station-client.mjs    # 本地来件协议客户端（GET /events 游标分页、POST /commands）
    station-launcher.mjs  # 测试/演示用替身站启动器
    ingest.mjs            # 两代机台报文归一化 + inputs.json 现场资料导入
  scenario/handover.mjs   # handover-scenario.json 共用前序 + A/B 分支回放器
  app.mjs             # App 门面：来源注册、断点同步、命令下发
  http.mjs            # HTTP API 路由 + 控制台静态托管
  cli.mjs             # serve / sync / handover / import 命令
public/               # 中文操作控制台（原生 JS，调用同一套 API）
scripts/
  demo.mjs            # Act 1：inputs.json 现场全流程（真实 HTTP + 真实替身站）
  handover.mjs        # Act 2：A/B 移产分支回放与检验前后数量报告
tools/
  device-station.mjs  # 既有本地来件替身协议站（保留并被项目复用）
  run-stations.mjs    # 一次启动 L1/R1/R2/R3/INSP 五个拆分资料站（默认 18101-18105）
fixtures/site/        # 按机台代际拆分的来件资料（可分别联调）
test/                 # node:test 测试
handover-scenario.json# 真实移产决策的合成资料（contracts + before + branches A/B）
inputs.json           # 现场共用前序资料（机台/订单/来件/检验/柜台记录/移产记录）
docs/操作与联调指南.md  # 业务规则映射、API 手册、两代机台分别联调步骤
```

## 核心业务规则（已在代码与测试中强制）

1. **配置不是成品证据**。机台 `configured` 读数与命令 `ack` 只代表意图/传输收讫；
   针筒是否清空以 `purged` 清筒证据或 `yarn-read` 纱线通道读数 + 检验/单件证据综合判定。
   清筒计数器边界之前的落筐段（如 L1：drop counter=23 < purged counter=24）即使机台已配置新款，
   其已确认实物仍是旧款，带“针筒旧尾”警告，不得按换款后配置入新批。
2. **装箱必须凑齐已检验的同款、同尺码对**；`sameDye` 要求一对同色纱批，
   客商指定的一部分承诺带 `dyeLot`（如 D7/D6），必须整对等于该染批。
   新机台 `piece` 单件报告（含标识、开始/落件时刻）入档为 `reported`，仍需检验确认才可装箱。
3. **混纱或证据不清的落筐段**由检验员按筐和实物补确认（`pieces` 逐只、`corrections` 更正留痕）；
   版型/尺码/染批不一致的可用实物进入 `incompatible` 清单，只能留待补做，**不自动配对**。
4. **旧批已确认尾数**可配给此前保留的交付；移产可行性核对会检查原机针筒旧尾风险、
   目标机实际生效款/侧别/染批、纱卷占用互斥、对侧就绪数量，以及对下一次装箱和已封箱的影响。
5. **纱卷占用互斥**：同一卷确认纱同一时刻只能 reserved→issued 给一组；
   `handover` 两个分支分别演示“D7 保旧单移产”与“旧单延期等尾、D7 给备用机新单另开配对组”，
   占用不能同时生效；只有实物领料上机后才进入排产。
6. **箱状态机** `planned → packed → sealed → shipped`。已封箱未交运可换侧（换出实物必须有明确处置去向）；
   **已交运箱构成不可改写**，拒绝换侧/重复装箱（409），只能对具体实物登记去向明确的处置，
   原装箱依据（筐、检验 id、机台/boot/计数器/单件时刻、换侧历史）永久可查。
7. **韧性**：来件偏移游标持久化在账本状态中；站断连时同步返回 `ok:false` 并标记 offline 而不崩；
   机台同端口重启后从游标续取、不重复入账；检验台可脱网后分批 POST 证据；
   新进程重放 `ledger.jsonl` 即恢复全部办理状态。

## 本地设备通讯协议（两代机台共用）

合成设备可在不同终端独立运行。同一资料可拆成各自的 JSON 文件，保留所需的来件流；
项目自带的 `tools/device-station.mjs` 即协议替身，测试与演示直接复用。

```bash
node tools/device-station.mjs inputs.json            # 默认随机端口，启动输出端口 JSON
node tools/device-station.mjs fixtures/site/l1-old.json 8101   # 指定端口，单独联调旧机协议
npm run stations                                     # 同时启动 5 个拆分站并打印端口表
```

- `GET /events?stream=<顶层数组名>&after=<已读条数>&limit=<页大小>`
  返回 `{ stream, items:[{ offset, event }], next, complete }`。
  `offset` 是读取偏移，用于重复读取与断点续取，**不是设备动作号或时间**；`after` 从 0 开始。
- `POST /commands`，JSON 体为 `{ id, data }`；替身把原始来件输出到标准输出（`{"wire":...}`），
  并以 HTTP 202 与同一个 `id` 回复 `{ kind:'received', id }`。
  **这只是传输收讫**；设备实况与动作结果以各业务来件（drop/purged/piece/yarn-read/inspection/ack）为准。

两代机台的报文差异由 `src/adapters/ingest.mjs` 归一化：

| 代际 | `machines.kind` | 来件特征 | 实物证据 |
| --- | --- | --- | --- |
| 旧机台 | `counter` | 同一 `boot` 内累计 `counter`；`configured` 配置读数、`drop` 落筐、`purged` 清筒、`yarn-read` 纱线通道 | 按筐抽查确认 `confirmed.{design,dye,quantity,size}` 或按实物 `pieces` |
| 新机台 | `piece` | `piece` 事件带单件 `piece` 标识与 `started`/`dropped` 时刻、款式、染批、筐 | 单件报告入档 `reported`，检验确认后 `confirmed` |

备用机接上一侧时使用新的 `boot` id（资料中 R2 为 `r2-new`，计数从 1 重新累计），
系统按 `machineId::bootId` 分别维护计数与证据边界。

## 两个移产分支回放

`handover-scenario.json` 的 `before` 是共用前序（clock 21–23），`branches` 是两组互斥后续：

- **分支 A（`reserved-for-old`）**：D7 纱卷保留给现有旧订单 box-O，把确定可补齐的右侧移到备用机，
  检验 `right-D7` 后 box-O 在 at=26 交出；新单 box-N 于 at=27 接受补做槽位。
- **分支 B（`delayed-approved`）**：旧单 box-O 协商延期、只等原机 `boot-old` 旧尾检验；
  D7 实际领料给备用机上的新单 MOVE-B（另开配对组），`left-D7` 检验后 box-N 在 at=26 交出（早于 27 期限）；
  at=27 发起旧尾补确认请求；测试进一步演示旧尾分次补交后 box-O 续配交运。

回放器在“决策后 / 检验前 / 检验后 / 交出 / 最终”分别产出核对快照，
明确呈现每个交付的可装对数、缺侧、补做任务与需换侧箱数。

## 操作控制台

`npm start` 后打开 <http://127.0.0.1:8787/>（可用 `--port`、`--dir` 调整）：

- **交付总览**：各承诺需对/交运/封箱/可装/缺侧与风险；
- **机台实况**：每代机台每个启动段的实际生效款、依据、清筒/纱读证据与警告；
- **实物与检验**：实物台账 + 筐抽查表单 + 完整证据批次 JSON（含 corrections）；
- **订单·改版·移产**：新订单、后半批改版、移产申请（含可行性报告）、批准发命令、机台签收、完工；
- **装箱台**：选择已检验左右袜装箱、封箱、交运（填去向/单号）、封箱后换侧；
- **实物溯源**：按箱号查看配对 → 实物 → 筐/机台/boot/计数器/单件时刻 → 检验证据 → 移产/纱占用/换侧/处置；
- **设备接入**：注册来件源、单源/全部同步、把 `inputs.json` 导入当前账本。

也可以全程用 HTTP API（见 [docs/操作与联调指南.md](docs/操作与联调指南.md) 的接口表）或 CLI：

```bash
node src/cli.mjs serve --port 8787 --dir data/site
node src/cli.mjs sync --id L1 --url http://127.0.0.1:18101 --streams machines,machine --dir data/site
node src/cli.mjs import --file inputs.json --dir data/site
node src/cli.mjs handover --branch B --dir data/handover-B
```

## 测试

`npm test` 使用 Node 内置 test runner，零依赖：

- `test/device-station.test.mjs`：既有协议替身的偏移重读与命令收讫（保留）；
- `test/domain-rules.test.mjs`：清筒边界、boot 清零、配对/染批/尺码规则、装箱状态机、换侧、
  交运不可变、纱占用互斥、移产可行性、账本重放；
- `test/handover-branches.test.mjs`：A/B 分支结果、检验前后数量、独立目录隔离、旧尾补交续交付；
- `test/http-api.test.mjs`：HTTP 全链路 + 真实替身站命令下发；
- `test/resilience.test.mjs`：游标持久化、断连容错、同端口重启续取不重复、离线证据、分页；
- `test/scripts-e2e.test.mjs`：spawn `scripts/demo.mjs`、`scripts/handover.mjs`、CLI serve 的端到端断言。

设备标识、工况和往来订单均为本地合成资料，不涉及任何真实设备或外部服务。
