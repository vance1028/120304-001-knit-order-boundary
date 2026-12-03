# 成对袜品换款时的机台交付

使用 Node.js 24 和 npm。设备标识、工况和往来订单均为本地合成资料。

## 现场资料

旧机台的 `counter` 以筐内新增落件为依据，同一 `boot` 内递增。新机台的 `piece` 用本机标识。开始编织至落筐之间换色不能据配置确定成品。实际换款证据 `proof` 有 `purged` 和 `yarn-read` 两种。柜台记录 `request` 是订单意图，`packed` 为装箱，`sent` 是运输接走。`side` 表示左或右，`sameDye` 的订单不得跨染批配对。

`assignment` 记录班组提出的转产与实机确认，`dye` 给备用机与染批的现场核验。交付状态可追到实际筐。

## 本地设备通讯

合成设备可在不同终端独立运行。同一资料可拆成各自的 JSON 文件，保留所需的来件流。默认监听 127.0.0.1 的临时端口，启动时输出端口 JSON。第二个参数可指定本地端口。

    node tools/device-station.mjs inputs.json
    npm test

从 GET /events 读取来件，以 stream 标明资料顶层的数组名。after 是已读取条数，从 0 开始，limit 为本页最多读多少条。该端点返回 stream、items、next、complete。items 每项有 offset 和原 event。偏移用于重复读取，不是设备动作号或时间。

向 POST /commands 发送 JSON，包含请求 id 和 data。替身把原始来件输出到标准输出，用 HTTP 202 及同一个 id 回复 received。这只是传输收讫；设备实况和动作结果以各业务来件为准。
