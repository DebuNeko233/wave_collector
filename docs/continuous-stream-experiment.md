# HT6004BX 连续读取实验分支

分支：feature/ht6004bx-continuous-stream-test。仅运行独立的 SDK 探针；现有 NORMAL 和 .zwraw 录制没有变化。

## 依据与边界

- 厂商 VCDSO/Hard.cpp：SCAN 调用 dsoHTGetScanData，使用 nAlreadyReadLen 计算新增长度。
- 厂商 VCDSO/VCDSODoc.cpp：dsoHTStartCollectData 使用 bit0(AUTO) 和 bit1(ROLL)；SCAN 预采集完成后读取，4096 点读满会重新启动。
- 厂商 DefMacro.h：MIN_SCAN_TIMEDIV=25、MIN_ROLL_TIMEDIV=27。
- [SDK 示例](https://github.com/CircuitAnalysis/Hantek/tree/main/6XXX%20USB%20Scope/HT6004BX_SDK/Code%20Demo/VCDSO)；[6254BC 环形读取研究](https://github.com/DKrepsky/hantek6xx4-lib/blob/main/docs/protocol.md)。后者没有验证 HT6004BX。

## 已实施的测试

native/src/stream_probe.h 实现 mock 游标自检和 Windows 厂商 SDK SCAN/ROLL 低速探针。输出 JSON Lines：采样帧数、SDK 读取次数、空读次数、4096 点窗口重启次数、硬件游标和轮询间隔。探针不生成 .zwraw，不把未验证的触发窗口拼接成连续文件。

仅支持低速时基：SCAN 索引 25–35（500–0.25 Sa/s）；ROLL 索引 27–35（125–0.25 Sa/s）。双通道 1.25 MSa/s 高速无缝采集尚未实现。

## Windows 11 x64 实机测试

先切换实验分支、安装和编译：

    git fetch origin
    git switch feature/ht6004bx-continuous-stream-test
    pnpm install
    pnpm build:native
    pnpm test:stream

关闭其他占用 HT6004BX 的软件，连接设备，CH1+CH2 测试 SCAN：

    .\scripts\stream-probe.ps1 -StreamMode scan -Timebase 25 -Seconds 30 -Mask 3

如果 SCAN 正常，再测 ROLL：

    .\scripts\stream-probe.ps1 -StreamMode roll -Timebase 27 -Seconds 30 -Mask 3

脚本在当前目录输出 ht6004bx_scan_日期.jsonl 或 ht6004bx_roll_日期.jsonl。

## 主要诊断字段

- samples：收到的每通道采样帧数。
- sdk_reads / empty_reads：SDK 轮询次数 / 无新增数据次数。
- window_restarts：4096 点窗口满后重新启动的次数，属于潜在的不连续边界。
- max_poll_gap_ms：最大 SDK 轮询间隔。
- suspected_overruns：轮询时间超过窗口标称填充时间的风险次数，只是启发式计数，不是可靠丢点检测。
- last_cursor / last_address / last_state：已读取游标、硬件地址与采集状态。
- hardware_continuity_verified：固定 false。即使没有异常，也不能认定硬件无间断采样。

## 后续

先在实机验证低速 SCAN/ROLL 的游标变化与实际信号，再单独实验 USB 环形 RAM 读取，验证双通道 1.25 MSa/s 是否可以持续输出。禁止更改固件/EEPROM，不能仅以样本序号证明无丢点。

### 可选的波形数据证据

执行 PowerShell 测试命令时加上 -SaveSamples，会额外产生 *_samples.csv，逐行记录收到的通道电压、软件样本索引、当时的窗口重启计数及 USB 读批次到达主机时间。该时间不是硬件逐点采样时间戳，软件索引也不能证明不同触发窗口之间没有间隙。CSV 只用于实验诊断，不作为正式 .zwraw 连续采集结果。


## 厂商 API 大缓冲试验（第二阶段）

仅使用 `dsoHTGetScanData`、`dsoHTGetRollData`、`dsoHTGetState`、`dsoHTStartCollectData` 等厂家 SDK API，不自写 USB 指令。根据产品说明书列出的 64K/通道最大存储深度，增加 `--window-frames`，可尝试 4096、8192、16384、32768、65536 点窗口，并同步设置 `CONTROLDATA.nBufferLen` / `nReadDataLen` 与四路接收缓冲。

**注意：64K/通道物理存储深度不等同于厂家 SDK 保证 SCAN/ROLL 支持 64K 单窗。** 如果 SDK 返回失败、没有更新游标或检测到越界，说明该配置不能使用。不能假定 API 自动在 64K 边界无缝回绕，实验仍会保留读满窗口后的重新启动和 `window_restarts` 记录。

本分支 PowerShell 测试脚本默认尝试 65536 点；可随时回退：

```powershell
pnpm build:native
pnpm test:stream
.\scripts\stream-probe.ps1 -StreamMode roll -Timebase 27 -Seconds 70 -WindowFrames 65536 -Mask 3 -SaveSamples
.\scripts\stream-probe.ps1 -StreamMode scan -Timebase 25 -Seconds 70 -WindowFrames 65536 -Mask 3 -SaveSamples
```

如 64K 模式不可用，则换 `-WindowFrames 4096`。实验电压换算已按 SDK 中文说明书的 `(ADC - vertical_position) × V/div / 32` 修改，仍需实机标定。
