# 服务器 TTS API 部署验收

日期：2026-12-20。

本记录对应 v0.1.0 服务器适配层和 `chibi-runtime@0.2.0` 的有界部署验收。个人部署地址不公开在仓库中。

Bearer API key 存放在本地 `.secrets/api-key`，权限为 0600。它已上传为 Cloudflare Worker secret，未写入源码、文档、公开证据或日志。

## 运行结构

入口 Worker → SQLite Durable Object → chibi-yomi / chibi-tts SIMD WASM → WAV / PCM。

模型从同次部署的 Cloudflare Static Assets 绑定读取，冷加载时核对大小及 SHA-256；不访问 Hugging Face 或外部 TTS 服务。Worker bundle 约 455 KiB，Cloudflare 上传时的启动校验为 3 ms。

初版配置为一个固定 DO、每个 DO 每天 1,000 次合成。SQLite 计数原子更新，按 UTC 日期重置。持久化日志关闭，没有定时器保持对象常驻，也没有启用付费 CPU 扩展。

## 已通过的检查

- TypeScript 类型检查，10 个输入/鉴权/音频编码测试，6 个真实 workerd 集成测试。
- 本地两种声音和语速控制的 PCM 与上游运行时逐字节一致，多句输入保留完整采样。
- 本地 SQLite 配额在重启运行时之后仍生效，达到限制返回 429。
- 公网 `/health` 返回 200；未鉴权的语音请求返回 401；MP3 参数返回 400。
- 公网 mio、yamato、1.5 倍语速和 PCM 四个合成请求均返回 200，音频采样与本地上游参考逐字节一致。
- 官方 OpenAI Python SDK 2.41.0 成功调用 `/v1/audio/speech`，生成的 mio WAV 与上游参考整个文件一致。
- Cloudflare 追踪将推理事件标记为 `durableObject`，其中一个成功请求使用 203 ms CPU。入口事件标记为 `stateless`。没有 CPU 超限或请求异常。

WAV 由 Python 标准库独立读取，确认单声道、24 kHz、16-bit PCM。声音及语速行为由上游样本逐字节比较验证；这里没有进行主观听感评分。

## Workers Free 验收与额度边界

已验证实际 CF 云端服务器合成，以及推理在 DO 中成功执行超过普通 Worker 10 ms 预算的请求。没有升级账户套餐。

验收账户使用 **Workers Free**，服务器 TTS API 已完成实际部署、公网音频、上游逐字节比较和官方 SDK 验证。云端 DO 成功处理了使用 203 ms CPU 的请求，证明本方案可执行超过普通免费 Worker 10 ms 预算的实际推理；没有测试完整的 30 秒 CPU 上限。

账户计划由维护者确认。本项目使用 SQLite DO 与 Static Assets 的免费能力，默认每日 1,000 次合成；这些应用限制不替代账户共享的请求、DO 活跃时长和存储额度。达到 Free 额度后请求可能失败，不能将本次小规模验收理解为无限免费容量或并发性能保证。

## 证据

- [公网请求结果](evidence/cloud-results.json)
- [官方 SDK 结果](evidence/cloud-sdk-results.json)
- [已去除请求头和输入内容的云端追踪](evidence/cloud-traces.json)
- [本地上游比较结果](evidence/local-results.json)
- [mio 音频](evidence/mio.wav)
- [yamato 音频](evidence/yamato.wav)

## 流式实现的验证

同日增加了 `response_format=pcm` 和 `stream_format=sse` 的流式音频接口，并完成 Cloudflare 部署和公网验证。前面的公网证据对应初版完整文件接口，下面记录流式版本。

- 19 个单元测试通过，验证按需拉取、取消和 AbortSignal 清理、错误脱敏、分片边界及最终采样元数据。
- 11 个真实 workerd 集成测试通过。两种声音及语速设置的 SSE 音频与上游逐语音片段限幅后的采样逐字节一致，完整 WAV/PCM 与已有上游参考一致。
- 两组多句 SSE 样本的首段音频分别约在 140 ms 和 110 ms 到达，最终完成事件分别约在 328 ms 和 241 ms 到达。这些值来自本地主机，包含网络读取和 workerd 调度。
- 中途无法读取的文本会发送 SSE `error` 事件，完整 PCM 在发送音频前返回 422。超过 30 秒的输出同样以错误结束，已发送的采样保持在上限以内。
- 取消与中途失败各计为一次合成尝试，达到配额后返回 429。并发 PCM 请求的声音和语速互不污染。

公网验证发现，裸 PCM 流在后续推理失败时可能被 CF 转成正常 EOF。为确保完整结果和错误可验证，流式合成使用 SSE 的音频、完成和错误事件。`stream_format=audio` 的 WAV/PCM 完整合成后再返回带准确长度的响应。这个调整已经重新通过本地测试，并部署到 CF。

本次部署的 Worker bundle 约 458 KiB，Cloudflare 启动校验为 5 ms。13 项公网检查覆盖连续音频、两种声音、语速、暂停读取、并发完整 PCM、取消后的再次调用、中途错误和 30 秒上限。

| SSE 请求 | 首段音频 | 完成事件 | 音频时长 | 音频事件数 |
| --- | --- | --- | --- | --- |
| 部署后首个验证请求 | 557 ms | 812 ms | 5.333 秒 | 55 |
| mio，1 倍语速，热请求 1 | 189 ms | 445 ms | 5.333 秒 | 55 |
| mio，1 倍语速，热请求 2 | 134 ms | 377 ms | 5.333 秒 | 55 |
| yamato，1 倍语速 | 142 ms | 371 ms | 4.811 秒 | 49 |
| mio，1.5 倍语速 | 119 ms | 282 ms | 3.584 秒 | 38 |

这些请求的首段与完成事件到达于不同网络读取，客户端在完整结果之前已收到音频。全部成功 SSE 样本的 PCM 与上游逐语音片段参考逐字节一致，最终采样数、采样率和时长元数据也一致。暂停读取 500 ms 后仍收到完整音频，取消后再次请求成功。

中途错误返回 `unreadable_input`，没有 `speech.audio.done`。输出上限检查在发送 706,816 个采样、约 29.451 秒音频后返回 `audio_too_long`，同样没有完成事件。完整 PCM 的对应不可读输入返回 422 JSON，包含 `unreadable_input`。

官方 OpenAI Python SDK 2.41.0 使用 `stream_format=sse` 收到 55 个音频事件和完成事件。首段约在 646 ms 到达，完成约为 914 ms，128,000 个采样与上游逐字节一致。SDK 的中途错误检查收到 14 个音频事件及 `unreadable_input`，没有完成事件。原有 `npm run smoke` 的四个 WAV/PCM 样本也全部通过上游采样比较。

脱敏实时追踪记录了两个成功的 DO 请求，CPU 分别为 321 ms 和 265 ms，入口 CPU 为 1–3 ms。另有一个入口事件标记为 `canceled`，HTTP 状态为 200，验证客户端收到的完整内容通过检查。记录仅保留执行类型、CPU、耗时、结果状态和异常类型。

流式接口按上游同步推理的语音片段生成音频，每个事件最多含 100 ms 的采样。模型首次加载及第一个语音片段推理仍计入首段延迟。SSE 音频按片段限幅，增益可能与完整 WAV/PCM 的全局限幅不同。这些数据来自有界请求验证，高并发容量仍待测量。

- [公网流式时序与采样检查](evidence/cloud-stream-results.json)
- [官方 SDK 流式结果](evidence/cloud-sdk-stream-results.json)
- [脱敏实时追踪](evidence/cloud-stream-traces.json)


## 配套能力移植验收

同日完成 TTS 扩展、独立读音接口、ASR、角色对话和浏览器入口的部署。ASR、LLM 分别运行在独立的 Worker isolate 与 SQLite DO，入口 Worker 使用跨 Worker DO binding 调用，模型通过分块静态资源加载。部署启动校验分别为 ASR 2 ms、LLM 6 ms、TTS 5 ms。

- 20 个单元测试与 17 个真实 workerd 集成测试通过。新增检查覆盖音高、抑扬、seed、词典请求隔离、显式假名、token 时长、长文本、int8、ASR、角色对话和取消恢复。
- 19 项公网检查通过。两种声音、4 倍语速与音高/seed 输出的 PCM 和固定 SIMD 上游参考逐字节一致。ASR 离线及流式编码模式的文字与假名一致，角色对话完整结果及 SSE 拼接结果与上游一致。
- 官方 OpenAI Python SDK 2.41.0 通过 WAV、语音识别、完整及流式角色对话、带片段元数据的语音 SSE 检查。
- 浏览器 Web Worker 完成本地 TTS、真实 WAV 的 ASR、Mecari 读音及 TTS、角色对话。浏览器运行时按上游规则自动选择 SIMD 构建。390 px 视口检查通过，输入和上传控件保持在页面宽度以内。
- 自定义 GGUF 导入经本地 workerd 验证，导入固定公开权重的 PCM 与原样本一致。验证用模型已在部署前清理。
- 四个固定 commit 的上游 Python CLI 均通过帮助调用，TTS add-voice 帮助可用。实际数据准备、训练和新增声音仍需要参考录音、训练数据及对应后端。

最初的公网验收脚本自动选择 relaxed SIMD，而服务器使用固定 SIMD，产生了 PCM 数值差异。大数组断言的差异输出随后造成主机内存大量增长。验收脚本已固定相同 SIMD 构建，并通过 Buffer.compare 做有界比较，完整公网矩阵重新通过。集成测试的 PCM 比较也采用相同方式。

当前 ASR 和 LLM 云端部署使用 int4。ASR 的 stream 模式在整个上传文件处理后返回流式编码结果。LLM 格式化输入上限为 512 token，单次生成最多 256 token，每个 isolate 同时运行一个请求。Mecari 在浏览器执行。训练与新增声音的实际效果尚未验收。

- [公网能力验收](evidence/cloud-capabilities-results.json)
- [官方 SDK 能力验收](evidence/cloud-sdk-capabilities-results.json)
- [浏览器能力验收](evidence/browser-capabilities-results.json)
- [完整接口与运行边界](capabilities.md)


## 剩余能力验收

2026-12-21 扩展了原始 symbols/pitch、逐片段假名、固定 token 时长、phase noise、参考 noise/phase_white、可配置 peak、递增 seed 和中间阶段输出。Reader 支持完整替换或关闭词典，并返回 reading/long。四个模型家族均可导入自定义 GGUF，ASR 和 LLM 增加 int8。

长上下文以原始 float32 KV 数据写入 DO SQLite，按层读取。最初接近完整上下文的请求触发了 32 秒 CPU 超限。prefill 改为本地 DO RPC 分段执行后，各 RPC 事件均成功，捕获的 123 个事件中最大 CPU 为 2,452 ms。Cloudflare 接受 4,058 个输入 token 并生成回复，完整请求耗时约 119 秒。

固定版 WASM binding 增加了权重所有权和失败 reservation 清理，模型释放可回收权重。重复创建与释放十次 LLM 后，暖初始化的 live heap 保持 512 字节。补丁以官方 v0.2.0 commit 为基底，Rust 1.98.0 重建，所有产物 SHA-256 复现一致。

公开 TTS checkpoint 经固定版本官方 converter 转成 int4 GGUF，与已发布文件逐字节一致。四类自定义模型和转换结果通过真实 workerd 推理检查。实际新增声音训练按用户指示暂缓，等待参考录音与训练后端。

浏览器增加了麦克风部分 CTC 字幕、结束后的最终识别、逐片段音频播放、多轮历史、逐 token 回复、重置与取消。麦克风验收用公开 WAV 通过 AudioContext/MediaStream 模拟输入，观察到 8 次部分字幕更新，停止后识别出完整句子。浏览器缓存损坏恢复及手动清空已通过检查。

四类自定义模型均通过 Cloudflare 实际推理，自定义 TTS 与 Reader 也通过浏览器本地合成。公开模型的 int4 和 int8 均通过 4,058 token 的云端输入验收。验收用模型在最终部署前清理。

最终版本通过 42 项本地测试、27 项公网矩阵、4 项官方 SDK 验收和 9 项浏览器检查。另有四类自定义模型的 Cloudflare 验收和官方 converter 的逐字节转换检查。最终部署的 TTS、ASR、LLM 启动校验分别为 6、2、3 ms。

- [四类自定义模型云端验收](evidence/cloud-custom-model-results.json)
- [本地转换与运行时扩展验收](evidence/local-extension-results.json)
