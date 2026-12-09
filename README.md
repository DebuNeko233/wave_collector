# Wave Collector

用于 [zhuru_wave](https://github.com/DebuNeko233/zhuru_wave) 的 Windows 波形记录器。前端 Electron / Vue / Element Plus，后端 MSVC C++，**直接链接 HT6004BX 厂商 x64 SDK**，不使用 `libwave.dll`。

## 主要功能

- CH1～CH4 自由选择、通道自定义名称。
- 按 SDK 支持档位选择采样率（接近 1 MSa/s 作为默认目标）；采集时显示实际设备速率。
- 大面积示波网格，支持多通道叠加 / 分轨 Min/Max 波形预览；原生线程写盘，按时间或体积自动分段。
- V / mV 显示与导出；按起始帧、长度、通道筛选记录片段，导出 `zhuru-wave-v1` CSV。
- 无设备时使用模拟源完成采集、分段及导出测试。

## 界面

以示波视图为中心：左侧窄导航用于切换采集 / 分割器，中部绘制多通道实时波形，右侧控制采集设备、通道与存储。采样状态读数保持在波形下方，事件记录默认收起。分割器独立页面，直接选择输入、范围、通道和输出格式。

## Windows 11 x64 构建

需要 Node.js 22、pnpm 10、CMake 与带 x64 MSVC/Windows SDK 的 Visual Studio C++ 构建工具。仓库中的厂商头文件与导入库位于 `vendor/hantek/`。

```powershell
git clone https://github.com/DebuNeko233/wave_collector.git
cd wave_collector
corepack enable
pnpm install
pnpm dev
pnpm test
pnpm build:unpack
pnpm build:win
```

`pnpm dev` 自动构建 C++ 后端。`pnpm build:native` 只编译原生模块；`pnpm build:unpack` 输出免安装版 `dist/win-unpacked`。

## 记录格式

原生 `.zwraw` 按已选通道交错保存小端 `float32` 伏特值（64 字节文件头），同时保存 `metadata.json`，数据分割器按窗口转换为 `zhuru-wave-v1` CSV。详见 [文件格式](docs/file-format.md)。

## 实机验证

HT6004BX 原厂 `YT_NORMAL` / `dsoHTGetData` 读取的是**重复触发窗口**；这**不证明**跨窗口无间断采样，尤其不保证持续 1 MSa/s。录制元信息标记 `UNVERIFIED_vendor_normal_trigger_windows_may_have_gaps`。若需要真实连续流式采样，需实机验证支持的 SCAN/ROLL 模式和硬件传输能力，不能以分段数据的递增索引冒充硬件连续样本。采样电压也尚未现场校准。

厂商 `.lib` 和 DLL 的来源、版本及再分发许可说明见 [SDK 文档](vendor/hantek/README.md)；公开分发厂商二进制前须确认授权。

## 采样率与 Electron 桥接

采样率选项按 HT6004BX SDK 时基表生成，但当前仅开放已实现的 NORMAL 模式（索引 0～23），不必先连接设备；1 MSa/s 附近的相邻档位为 1.25 MSa/s 和 500 kSa/s，默认取最近的 1.25 MSa/s。列表表示**标称硬件档位**，不是 USB 无缝流式吞吐保障。实际记录采样率以 `dsoGetSampleRate` 返回值为准。

Electron 37 + electron-vite 输出预加载文件为 `out/preload/index.mjs`。主进程必须使用相同文件名，否则 `window.acquisition` 未定义。界面在桥接失效时会展示明确错误，采样率列表仍可使用。


## 实时 XY 李萨如点绘

示波视图支持叠加、分轨、XY 三种模式。XY 默认 CH1/CH2，可以选择任意两个已启用通道。C++ 每 100ms 至多发送一次预览，其中最多包含 512 组同步 XY 数据，前端使用非响应式固定容量 4096 点 Float32Array 环形缓冲和 Canvas 点绘。点数不随录制时间增长，显示抽样不影响完整的 .zwraw 文件写盘。HT6004BX NORMAL 模式跨窗口连续性仍未经验证。

## 注入机 CRT 采集显示（NV6200A/AV）

在“波形采集”的示波工具栏新增 **注入机**，保留叠加、分轨和 XY 模式。显示使用同设备同采样时刻的 **J14 X Disp、J15 Y Disp、J13 TTLB**，默认映射 CH1/CH2/CH3；**不是高压偏转极板信号，严禁直接接入高压**。当前 TTL 需作为 HT6004BX 的第三路模拟输入采集，实际安全电平、阻抗及 TTLB 作用必须由设备工程师核实。

注入机专用配置统一在左侧“设置”：X/Y/TTL 映射、TTL 高/低有效候选和阈值、整数点延时、固定中心与 px/V、方向、绿色余辉及背景。**TTLB 默认未校验，不显示可靠图像**；只可显式开启候选高/低或无筛选调试点云。同步脉冲尚未实现电平式过滤。只画独立点，不拟合/补充梯形、不绘制回扫连线。固定密度缓存最大 960×640，浏览器每秒约 12.5 次刷新，C++ 每 100ms 最多发送 512 组同步预览点，显示抽样不影响 float32 原始数据保存。

录制保存额外的 `crt_display_settings.json` 快照；原先的 `.zwraw` 和 `metadata.json` 格式不变。NORMAL 触发窗口的硬件连续性仍未验证。支持导入完整会话的 .zwraw 或带采样时间基准的 X/Y/TTL CSV 回放，但只按固定上限抽取显示点；**显示抽样无法代替逐点数值分析，也不保证 CRT 重建精度或扫描周期完整性**；必须以真实三个 CRT 输出的已校验信号进行现场验证。


### 长时间记录与注入机显示

注入机模式以 **C++ 全样本 XY/TTL 光栅直方图**为准；时域及传统 XY 视图仍通过每秒少量抽样绘制。CRT 的显示队列固定 32 块，实时密度包约 8 Hz，客户端余辉渲染约 12.5 Hz。调节显示中心或缩放会更新 C++ 投影并清空旧标定缓存；亮度、点大小、余辉、背景可以立即调整而不重置原始录制。

录制与显示独立；显示队列溢出单独计数，不伪装成完整显示。写盘线程检查磁盘可用容量，剩余低于 512 MiB 时请求安全结束录制。上述机制不能验证 HT6004BX NORMAL 模式各触发窗口无丢点。

### 仅显示模式

采集页“开始采集”右侧的小按钮“仅显示”使用相同的 Hantek/模拟采集接口与实时波形/注入机 CRT 显示，但不启动写盘线程，也不创建 `.zwraw`、`metadata.json` 或录制目录。点击“停止显示”即停止设备采样。正式“开始采集”保持原有完整写盘。两种模式互斥；仅显示不需要设置保存目录，仍要求有效采样率和通道配置。


### 基本示波显示调节

采集页右侧增加“示波显示”：时基（s/格）、时间偏移（格）、通道、显示 V/格、垂直位置（V）、网格及暂停画面。“自动适配”恢复自动时基/增益与零偏移。参数仅影响叠加、分轨和 XY 显示；注入机 CRT 有独立的 X/Y/TTL 标定设置。暂停仅冻结预览，不停止采样或录制。

时间轴使用原始预览消息的 sample_index 与 sample_rate_hz；保留最多 180 批预览包。每批 360 个 min/max 包络桶，按实际样本序号放到像素列，不在触发窗口或未知时间空隙间补线。正常记录仍使用原来的 C++ 全采样写盘；**时间轴缩放和显示 V/格不是硬件采样率/V/div 调整**，没有足够历史预览的时间范围会留空，不以插值伪造轨迹。
