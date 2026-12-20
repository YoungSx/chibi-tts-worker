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
