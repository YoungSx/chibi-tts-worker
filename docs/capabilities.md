# 能力与接口

运行时固定为 `chibi-runtime@0.2.0`。以下接口通过同一个 Worker origin 调用，均要求原有 Bearer API key。ASR 与 LLM 使用各自的 SQLite Durable Object 和 Worker isolate，模型通过同次部署的 Static Assets 加载。大文件分为至多 16 MiB 的资源，加载时逐块核对大小和 SHA-256。

## 语音合成

`POST /v1/audio/speech` 保留原有 WAV、PCM 和 SSE 响应，并增加以下字段。

| 字段 | 取值 |
| --- | --- |
| `model` | `chibi-tts`、`chibi-tts:int4`、`chibi-tts:int8` 或已导入的模型 ID |
| `reader_model` | `chibi-yomi`、int4/int8 或已导入的 Reader ID |
| `speed` | 0.25–4，默认 1 |
| `pitch_shift` | 有限数值，添加到 log F0，默认 0 |
| `pitch_range` | 0–3，默认 1，控制音高变化幅度 |
| `seed` | uint32 整数，默认 0，每个片段使用相同 seed，保持已有运行时行为 |
| `max_audio_seconds` | 1–300，默认 30，超限以错误结束 |
| `skip_unreadable` | 默认 false，显式设为 true 时跳过不可读片段，全部不可读时仍返回 422 |
| `dictionary` | 最多 64 个英文单词或短语到片假名读音的映射，扩展本次请求的词表 |
| `reading` | 单个片段的假名读音，多个片段使用 `segments`，支持 `'` 重音下降、`/` 短语边界和 `_` 停顿 |
| `include_metadata` | 默认 false，设为 true 时要求 PCM SSE，返回片段音素和时长 |

输入上限为 4,096 个 Unicode 字符，NFKC 规范化前后均检查。JSON 请求体上限为 64 KiB。模型超出 token 或帧上限的文本自动拆分，可通过 `segments` 提交各片段的文本、假名或 `symbols/pitch`、固定时长。

```json
{
  "input": "橋を渡る。",
  "voice": "mio",
  "reading": "ハシ'オ/ワタル",
  "pitch_shift": -0.1,
  "pitch_range": 0.5,
  "seed": 17,
  "response_format": "pcm",
  "stream_format": "sse",
  "include_metadata": true
}
```

每个片段的首个 `speech.audio.delta` 可携带 `segment`，包含 `text`、`reading`、`symbols`、`pitch`、`ids`、`stress`、`durations`、`sample_start`、`sample_end`。`durations` 为最终 token 的帧数，每帧 256 个采样。`symbols`、`pitch` 是 Reader 的原始结果，`ids`、`stress` 是应用清音规则后的模型输入。

## 读音与声音

- `POST /v1/audio/readings` 接受 `input`、可选 `model`、`dictionary`、`skip_unreadable`，返回各片段的假名与重音 `tokens`、`symbols`、`pitch` 和 layout。
- `POST /v1/audio/phonemes` 接受语音合成请求字段，返回模型的音素、token 和 stress。该接口执行前端处理。
- `GET /v1/audio/voices?model=chibi-tts` 返回模型声音名和采样率。
- `GET /v1/models` 列出当前配置的 TTS、Reader、ASR 和 LLM。

读音和声音接口同样计入所在 DO 的每日模型请求配额。请求词典在每次读取后恢复，避免影响并发请求。

## 语音识别

`POST /v1/audio/transcriptions` 使用 multipart/form-data，兼容官方 OpenAI SDK 的 WAV 文件上传。

- `file` 为 16-bit PCM WAV，单声道或立体声，8–48 kHz，最长 30 秒。输入转换为 16 kHz。
- `model` 为 `chibi-asr`、`chibi-asr:int4`、`chibi-asr:int8` 或已导入的 ID，`language` 可省略或使用 `ja`。
- `response_format` 为 `json` 或 `text`，默认 `json`。
- `mode` 为 `offline` 或 `stream`，默认 `offline`。`stream` 使用上游流式编码器，整个上传文件处理完成后返回结果。

JSON 包含 `text`、`kana` 和上游识别结果。默认使用 int4，也支持 int8 和已导入的 ASR ID。

## 角色对话

`POST /v1/chat/completions` 接受 `model=chibi-llm`、int4/int8 或已导入的 LLM ID、`messages`、`card`、`max_tokens`、`temperature`、`top_k`、`top_p`、`repetition_penalty`、`seed`、`stream`。

`messages` 按 user/assistant 交替，最后为 user，最多 33 条。开头的 system 消息可作为角色卡。上游格式保留最近四轮对话，格式化输入使用模型自身的上下文上限，公开模型为 4,096 token。`max_tokens` 为 1–4,096，默认 64。`stream=true` 返回 OpenAI 格式的逐 token SSE，并以 `[DONE]` 结束。每次请求重新初始化 seed 和对话状态。

LLM 默认使用 int4，支持 int8，每个 isolate 同时运行一个请求，忙碌时返回带 `Retry-After` 的 429。取消流会通过 DO RPC 释放模型。

## 浏览器与 Mecari

Worker 根页面提供朗读、读音、音频上传识别和角色对话。可选择 Cloudflare API 或浏览器本地运行。API key 只保存在页面内存中。浏览器模式使用上游 Web Worker 与 SIMD 自动选择，下载文件由当前 Worker 提供。

Mecari 在浏览器中加载并预测读音，可供本地 TTS 使用，也可将预测的假名提交给 Cloudflare TTS 的 `reading`。其 Emscripten 构建使用动态脚本求值，且上游测得内存约 182 MB，因此在浏览器执行。当前服务器前端为 chibi-yomi。

## 自定义模型和训练工具

先使用原项目训练、增加声音，再通过 chibi-runtime 的 converter 生成 GGUF。导入已生成的 TTS 文件。

```sh
npm run import:model -- --id my-voice --file my-voice-int4.gguf --quantization int4
npm test
npm run deploy
```

导入脚本检查 GGUF 是否能由上游 Synthesizer 加载，检查 24 kHz 采样率，记录声音名、大小及 SHA-256。自定义模型配置位于 Git 忽略的 `models/custom.json`。导入命令支持 tts、yomi、asr、llm 四个模型家族，Reader 可传入 `--dictionary words.tsv`。部署时传入模型 ID 与实际声音名。权重和配置只包含在自己的部署中。

以下入口调用固定 Git commit 的原项目 Python CLI，使用 uv 管理依赖。

```sh
npm run upstream -- tts --help
npm run upstream -- tts add-voice --help
npm run upstream -- yomi --help
npm run upstream -- asr --help
npm run upstream -- llm --help
```

数据准备、训练、评估和新增声音遵循相应 CLI 参数，在具备所需数据和算力的主机或 Modal 上执行。`npm run upstream` 默认调用帮助，提供具体子命令后执行对应操作。数据准备和 Modal 可通过 `--extra=data`、`--extra=modal` 安装所需的上游依赖，例如 `npm run upstream -- tts --extra=data --extra=modal add-voice --help`。实际训练还需要用户提供参考录音、训练数据及所选训练后端。

## 部署

`npm run deploy` 先构建全部 Worker，再部署 ASR、LLM 和入口 Worker。原有 TTS DO namespace 与 API key 继续使用。每个模型 Worker 的配额分别持久化，默认每天 1,000 次请求，账户免费额度由全部 Worker 共同消耗。

本地验收运行 `npm test`，公网验收运行 `npm run acceptance`。安装官方 OpenAI Python SDK 后，可运行 `python3 scripts/acceptance-sdk.py` 验证 SDK。公网命令读取自己的 `TTS_BASE_URL`、`TTS_API_KEY` 或本地部署配置，输出脱敏结果到 `docs/evidence/`。


## 高级控制与实时交互

- `symbols` 与 `pitch` 接受原始 layer 1 数据，首尾为 `<bos>` 与 `<eos>`，pitch 为 0–3，音素必须属于模型词表。
- `segments` 为按顺序朗读的片段数组。每段包含 `text`，可附加 `reading` 或 `symbols/pitch`，以及 `fixed_durations`。
- `fixed_durations` 为应用前端规则后每个模型 token 的帧数，长度应与 `/v1/audio/phonemes` 的 `ids` 一致。每帧 256 个采样。
- `phase_noise` 设置当前声音的相位噪声深度。`noise` 与 `phase_white` 可提供参考用的有限 float32 数组。
- `peak` 为 0–1 的峰值限幅目标，默认 0.99，null 关闭限幅。16-bit 输出仍做整数范围裁剪。
- `seed_mode=increment` 使第 n 个成功合成的片段使用 `seed+n`，uint32 溢出时环绕。默认 fixed 保持既有调用行为。
- `include_stages=true` 在 PCM SSE 的片段元数据中返回 hidden、predicted、prosody、acoustic、f0、channels、hop。
- `words` 接受完整字典 TSV，false 使用空字典。`dictionary` 在此基础上扩展。Reader 响应增加独立假名 `reading` 和逐 mora 的 `long`。

网页提供流式音频播放、多轮会话、逐 token 回复、会话重置与取消操作。麦克风按钮在浏览器执行，录音期间按上游 CTC 编码显示部分字幕，结束后给出最终识别。浏览器持久化模型缓存按 SHA-256 校验，损坏的条目删除后重新下载，可手动清空。模型选择器提供四个家族的 int4/int8 和自定义模型。

较长的云端 LLM 输入使用 SQLite 保存原始 float32 KV 数据，并按层读取，保持全部输入 token 和计算精度。请求完成、失败或取消时清除临时 KV 数据。长输入的 prefill 通过本地 DO RPC 分段执行，以符合每个事件的 CPU 预算，增加了内部 DO 请求数。模型 binding 释放时回收权重，避免重复请求积累内存。

这部分使用扩展 WASM binding，源码补丁、固定版本和产物 SHA-256 位于 `runtime/`。`npm run build:runtime` 可以重建，`npm run models` 校验产物。上游模型计算内核与模型权重保持既有版本。

通过 `npm run convert:model -- --family tts --checkpoint <folder> --output <file.gguf> --id <model-id>` 可调用固定版本的官方 converter 并导入结果。四个模型家族均支持。实际新增声音训练按当前用户指示等待参考录音和训练后端。

完整上下文的处理可能超过两分钟，客户端可按所需等待时间设置 HTTP timeout。实际延迟受模型量化、输入 token 数和冷加载影响。
