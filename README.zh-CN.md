# chibi-tts-worker

[English](README.md) · 简体中文 · [日本語](README.ja.md)

基于 chibi-tts / chibi-yomi 的日语服务器 TTS API。入口 Worker 做鉴权与输入检查，SQLite Durable Object 运行上游 Rust/WASM，模型通过 Cloudflare Static Assets 绑定加载。运行时不调用外部模型服务。

已在 Workers Free 账户完成公网音频和官方 OpenAI SDK 验证；具体证据与免费额度边界见[部署验收](docs/deployment-validation.md)。请部署到自己的 Cloudflare 账户，生成并保管自己的 API key。

[试听 mio 样本](examples/mio.wav) · [样本文本](examples/mio.txt)

## API

`POST /v1/audio/speech` 使用 OpenAI 风格的请求字段和错误结构，要求 `Authorization: Bearer <API key>`。

```json
{
  "model": "chibi-tts",
  "input": "今日はいい天気ですね。",
  "voice": "mio",
  "speed": 1,
  "response_format": "wav"
}
```

- `input`：必填，最多 160 个 Unicode 字符；NFKC 规范化后也需满足这个限制。
- `model`：`chibi-tts`，可省略。
- `voice`：`mio` 或 `yamato`，默认 `mio`。
- `speed`：0.5–2，默认 1。
- `response_format`：`wav` 或 `pcm`，默认 `wav`。

输出为单声道 24 kHz、16-bit little-endian PCM，WAV 带标准文件头。响应包含 `X-Audio-Sample-Rate`、`X-Audio-Duration` 和 `X-Request-Id`。每次输出最多 30 秒；过长时返回错误，避免静默截断。

`GET /v1/models` 返回模型列表，要求相同鉴权。`GET /health` 公开返回存活状态，不执行模型推理，也不代表模型验收通过。模型与词表属于公开许可的静态资源，可以直接下载；语音 API 始终要求鉴权。

错误状态：400 参数或 JSON 无效，401 鉴权失败，413 请求体超过 8 KiB，415 非 JSON 请求，422 模型无法读出输入，429 当日合成配额耗尽，503 服务未配置或暂不可用。

## 安装与本地验证

需要 Node.js 24 或更新版本。

```bash
git clone https://github.com/YoungSx/chibi-tts-worker.git
cd chibi-tts-worker
npm ci
npm test
```

`models` 从 npm 发行包固定的 Hugging Face revision 下载两份 int4 权重与词表，核对大小及 SHA-256，生成 manifest。模型文件不会提交到 Git。`npm test` 包含输入与鉴权检查、WAV 编码检查、真实 workerd 合成、上游 PCM 逐字节比较和 SQLite 配额跨重启验证。

开发时复制 `.dev.vars.example` 为 `.dev.vars`，设置自己的 `TTS_API_KEY`，然后运行 `npm run dev`。`.dev.vars` 和 `.secrets/` 都被 Git 忽略。

## 部署

`wrangler.jsonc` 使用 SQLite DO 和静态资源，不需要 Workers AI、R2 或额外的数据库服务。没有设置付费 CPU 扩展或保持常驻的定时器；持久化日志默认关闭。先在当前账户登录 Wrangler：

```bash
npx wrangler login
npm run key
npm run build
npm run deploy
npx wrangler secret put TTS_API_KEY < .secrets/api-key
```

部署后需设置 secret 才能调用语音接口；缺少 secret 时返回 503，不进行推理。`npm run key` 生成 256-bit 随机 API key，保存在权限为 0600 的 `.secrets/api-key`，不打印密钥，也不覆盖已有密钥。客户端需要妥善读取、保存这个值。

客户端示例：先把部署地址和 API key 配入环境变量。

```bash
curl --fail-with-body "$TTS_BASE_URL/v1/audio/speech" \
  -H "Authorization: Bearer $TTS_API_KEY" \
  -H "Content-Type: application/json" \
  --data '{"model":"chibi-tts","input":"今日はいい天気ですね。","voice":"mio","response_format":"wav"}' \
  --output speech.wav
```

使用官方 OpenAI Python SDK：

```python
import os
from openai import OpenAI

client = OpenAI(base_url=os.environ["TTS_BASE_URL"] + "/v1",
                api_key=os.environ["TTS_API_KEY"])
with client.audio.speech.with_streaming_response.create(
    model="chibi-tts", voice="mio", input="今日はいい天気ですね。",
    response_format="wav",
) as response:
    response.stream_to_file("speech.wav")
```

接口按完整有界片段合成后返回音频，SDK 的流式下载功能可以使用；当前不提供边生成边播放的低延迟音频流，也不提供 MP3、情绪控制或即时音色克隆。

## 免费额度与配额

默认 `TTS_SHARDS=1`，每个固定 DO 每天最多处理 `TTS_DAILY_REQUESTS_PER_SHARD=1000` 次合成。计数在 SQLite 中原子更新，按 UTC 日期重置，休眠或重启不会清零。进入推理阶段的请求都会计数，包括后续失败的请求。

`TTS_SHARDS` 可设为 1–8；`TTS_DAILY_REQUESTS_PER_SHARD` 可设为 1–10,000。增加分片会增加总日配额，多个 DO 也可能共享同一个 isolate 和 CPU，因此不能把分片数量当作并行算力。

官方 DO 免费额度为每日 100,000 次请求和 13,000 GB-s 活跃时长；普通 Worker 每日请求也有独立额度。实际账单取决于账户计划和账户内其他项目用量。应用配额限制合成请求量，不是账户级费用上限。

部署后可以设置 `TTS_BASE_URL` 为自己的 Worker origin，运行 `npm run smoke`。该检查使用 `TTS_API_KEY` 环境变量或 `.secrets/api-key`，不会打印密钥。

## 来源与范围

模型和运行时固定为 `chibi-runtime@0.2.0`，上游内核与权重没有修改。两个声音均来自公开模型，适用于日语朗读；不直接提供中文 TTS。

- [上游文章](https://nyosegawa.com/posts/chibi-tts-and-chibi-yomi/)
- [chibi-runtime](https://github.com/simulacra-inc/chibi-runtime)
- [chibi-tts](https://huggingface.co/simulacra-inc/chibi-tts) / [chibi-yomi](https://huggingface.co/simulacra-inc/chibi-yomi)
- [DO 限制](https://developers.cloudflare.com/durable-objects/platform/limits/) / [DO 定价](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [架构与移植说明](docs/architecture.md)
- [贡献指南](CONTRIBUTING.md)
- [Apache-2.0 许可证](LICENSE)
- [第三方声明](THIRD_PARTY_NOTICES.md)
