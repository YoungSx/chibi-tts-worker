# chibi-tts-worker

[![CI](https://github.com/YoungSx/chibi-tts-worker/actions/workflows/ci.yml/badge.svg)](https://github.com/YoungSx/chibi-tts-worker/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

[English](README.md) · [简体中文](README.zh-CN.md) · 日本語

Cloudflare Workers 上で動作する日本語の音声合成 API です。[chibi-tts と chibi-yomi](https://nyosegawa.com/posts/chibi-tts-and-chibi-yomi/) の WASM 推論カーネルと拡張バインディングを使用しています。SQLite をバックエンドとする Durable Object が推論を実行し、Cloudflare Static Assets からバージョンを固定したモデルを読み込みます。実行時の処理は Cloudflare 内で完結するため、GPU サーバーや外部の TTS API は不要です。

Workers Free アカウントで実際の音声生成と公式 OpenAI Python SDK の動作を検証済みです。検証した PCM 出力は元のランタイムとバイト単位で一致しています。検証範囲の詳細は[検証記録](docs/deployment-validation.md)を参照してください。

[mio の音声サンプル](examples/mio.wav) · [読み上げテキスト](examples/mio.txt)

## アーキテクチャ

```text
クライアント → Worker（認証・入力検証）→ SQLite Durable Object（WASM 推論）→ WAV / PCM
                                                     ↓
                                            Static Assets（モデル）
```

入口の Worker は Workers Free の小さな CPU 時間枠に収まる処理だけを担当します。モデルの読み込み、音声合成、音声のエンコードは Durable Object 内で実行します。モデルの重み、日本語の前処理、Rust/WASM の計算カーネルは `chibi-runtime@0.2.0` をそのまま使用しています。このリポジトリでは、既存モデルをサーバー API として利用するためのアダプターを実装しています。

## クイックスタート

Node.js 24 以降が必要です。

```bash
git clone https://github.com/YoungSx/chibi-tts-worker.git
cd chibi-tts-worker
npm ci
npm test
```

`npm test` はバージョンを固定した int4 の重みと辞書をダウンロードし、サイズと SHA-256 を検証します。続いて TypeScript の型チェック、API の入力制限の検証、Worker のビルドを行い、実際の workerd を使う統合テストで元のランタイムの PCM と比較します。Cloudflare の認証情報は不要で、サービスのデプロイも行いません。

ローカルで開発する場合は、`.dev.vars.example` を `.dev.vars` にコピーし、`TTS_API_KEY` を自分のキーに置き換えてから実行してください。

```bash
npm run dev
```

## 自分のアカウントにデプロイ

SQLite Durable Objects と Static Assets は Free プランの無料枠で利用できます。Workers AI、R2、外部データベースは必要ありません。デプロイによってアカウントのプランがアップグレードされることもありません。

```bash
npx wrangler login
npm run key
npm run build
npm run deploy
npx wrangler secret put TTS_API_KEY < .secrets/api-key
```

Wrangler が Worker の URL を表示します。デプロイ名のデフォルトは `chibi-tts-api` です。別の名前を使う場合は `wrangler.jsonc` の `name` を変更してください。シークレットを設定するまでは、音声 API は 503 を返します。

`npm run key` は 256-bit のランダムなキーを `.secrets/api-key` に生成し、ファイルの権限を 0600 に設定します。キーを表示せず、既存のキーも上書きしません。API キー、ローカルのデプロイ情報、モデルのバイナリ、テストで生成したファイルは Git の管理対象から除外しています。

## API

音高、seed、辞書、読みの指定、音素の時間情報、int8、ASR、会話とブラウザ画面は[機能と API](docs/capabilities.md)をご覧ください。


`POST /v1/audio/speech` は OpenAI 形式のフィールドを受け付けます。`Authorization: Bearer <your API key>` と `Content-Type: application/json` を指定してください。

```json
{
  "model": "chibi-tts",
  "input": "今日はいい天気ですね。",
  "voice": "mio",
  "speed": 1,
  "response_format": "wav"
}
```

| フィールド | 指定できる値 |
| --- | --- |
| `input` | 必須。NFKC 正規化後も含め、最大 4,096 Unicode コードポイント |
| `model` | `chibi-tts`（デフォルト） |
| `voice` | `mio`（デフォルト）または `yamato` |
| `speed` | 0.5〜2、デフォルトは 1 |
| `response_format` | `wav`（デフォルト）または `pcm` |
| `stream_format` | `audio`（デフォルト）または `sse`。SSE は `response_format=pcm` が必要 |

出力はモノラル、24 kHz、符号付き 16-bit リトルエンディアン PCM です。WAV には標準のヘッダーが付きます。レスポンスには `X-Audio-Sample-Rate` と `X-Request-Id` が含まれ、完全な WAV/PCM レスポンスには `Content-Length` と `X-Audio-Duration` も含まれます。

`TTS_BASE_URL` には `/v1` を付けずに Worker のオリジンを設定し、`TTS_API_KEY` には自分の API キーを設定してください。

```bash
curl --fail-with-body "$TTS_BASE_URL/v1/audio/speech" \
  -H "Authorization: Bearer $TTS_API_KEY" \
  -H "Content-Type: application/json" \
  --data @examples/request.json \
  --output speech.wav
```

公式 OpenAI Python SDK を使用する場合：

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url=os.environ["TTS_BASE_URL"] + "/v1",
    api_key=os.environ["TTS_API_KEY"],
)
with client.audio.speech.with_streaming_response.create(
    model="chibi-tts", voice="mio", input="今日はいい天気ですね。",
    response_format="pcm",
) as response:
    response.stream_to_file("speech.pcm")
```

### ストリーミング音声

`response_format=pcm` と `stream_format=sse` を指定すると、発話の合成が完了するたびに音声を順次送信します。サーバーは一度に 1 発話分を保持し、クライアントのバックプレッシャーに従います。ダウンロードをキャンセルすると、後続の合成を停止します。各音声イベントは最大 100 ms 分の PCM です。ネットワーク読み取りではイベントが結合・分割される場合があるため、完全な SSE イベントを解析してから base64 音声をデコードしてください。再生時はモノラル、24 kHz、符号付き 16-bit リトルエンディアンに設定してください。

`speech.audio.delta` イベントの `audio` は base64 PCM です。最後の `speech.audio.done` は `samples`、`sample_rate`、秒単位の `audio_duration` を返します。途中で失敗すると、API エラーを持つ `error` イベントで終了します。クライアントは `speech.audio.done` の受信を確認してください。音声送信前のエラーは HTTP ステータスと JSON を返します。公式 SDK でも `stream_format=sse` を指定してイベントをデコードできます。

ストリーミングでは最終的な長さが未確定のため `Content-Length` と `X-Audio-Duration` を省略します。SSE 音声は発話ごとにピークを制限し、完全な WAV/PCM は元のランタイムと同様に音声全体のピークを制限します。複数発話では両者のゲインが異なる場合があります。`stream_format=audio` は音声全体を合成してから正確な長さを返します。Cloudflare は生の音声ストリームの途中のエラーを正常な EOF として返す場合があるため、SSE の完了とエラーイベントで結果を確認します。WASM の 1 回の推論は発話全体を生成するため、最初の音声はその推論と必要なモデルのコールドロードを待ちます。

`GET /v1/models` にも同じキーが必要です。`GET /health` は公開の死活確認用で、推論は実行しません。公開ライセンスのモデルファイルはダウンロードできますが、音声 API には常に認証が必要です。

## 制限と Free プランの利用

- 日本語の読み上げと 2 種類の声に対応しています。中国語の TTS、感情の指定、ゼロショットの音声クローン、MP3 エンコードには対応していません。
- SSE は発話の合成ごとに順次送信し、公式 SDK でも音声イベントを受信できます。
- リクエスト本文は最大 64 KiB、出力音声は最大 30 秒です。出力が上限を超えた場合は、途中で切り捨てずにエラーを返します。
- デフォルトでは固定の DO を 1 つ使い、サービス全体で 1 日 1,000 回まで合成を試行できます。カウンターは SQLite に保存され、オブジェクトがメモリから退避されても保持されます。毎日 00:00 UTC にリセットされます。合成処理に入ったリクエストは、その後に失敗した場合も回数に含まれます。
- `TTS_SHARDS` は 1〜8、`TTS_DAILY_REQUESTS_PER_SHARD` は 1〜10,000 を指定できます。シャードを増やすと合計回数の上限も増えますが、CPU の並列処理能力が増える保証はありません。

ドキュメントに記載された DO の無料枠は、1 日あたり 100,000 リクエストと 13,000 GB-s の稼働時間です。これらを含むプラットフォームの利用枠は、同じアカウント内の他のサービスと共有されます。アプリの回数制限はリクエスト量を抑えるためのもので、アカウント全体の課金上限ではありません。高い並行負荷やプラットフォームの CPU 時間上限までの動作は、現在の検証範囲に含まれていません。

エラーは OpenAI 形式の JSON で返します。400 はパラメーターや JSON の不備、401 は認証失敗、413 は本文サイズ超過、415 は Content-Type の不一致、422 は読み取れない入力、429 は当日の回数制限、503 はサービスの利用不可または未設定を示します。

デプロイ後は `npm run smoke` で自分のエンドポイントを確認できます。`TTS_BASE_URL` と、`TTS_API_KEY` または `.secrets/api-key` を使用します。ローカルに元のランタイムの参照サンプルがあれば、Cloudflare 上で生成した PCM とも比較します。

## クレジットとライセンス

Apache-2.0 です。[LICENSE](LICENSE) と[サードパーティーに関する記載](THIRD_PARTY_NOTICES.md)を参照してください。モデルの重みには元のライセンスが適用されます。重みはビルド時に取得し、この Git リポジトリには含めていません。

- [chibi-runtime](https://github.com/simulacra-inc/chibi-runtime) — Rust/WASM の推論と日本語の前処理
- [chibi-tts](https://huggingface.co/simulacra-inc/chibi-tts) / [chibi-yomi](https://huggingface.co/simulacra-inc/chibi-yomi) — モデルの重みと辞書
- [元の記事](https://nyosegawa.com/posts/chibi-tts-and-chibi-yomi/)
- [DO の制限](https://developers.cloudflare.com/durable-objects/platform/limits/) / [料金](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [アーキテクチャ](docs/architecture.md) / [検証記録](docs/deployment-validation.md) / [貢献ガイド](CONTRIBUTING.md)

コミュニティーによる連携実装です。OpenAI、Cloudflare、Simulacra の公式サービスではありません。
