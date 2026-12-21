"""Validate the deployed APIs with the official OpenAI Python SDK."""
import io
import json
import os
from pathlib import Path

import openai
from openai import OpenAI

root = Path(__file__).resolve().parent.parent
configuration = json.loads((root / "deployment.json").read_text())
key = os.environ.get("TTS_API_KEY") or (root / ".secrets/api-key").read_text().strip()
origin = os.environ.get("TTS_BASE_URL") or configuration["url"]
client = OpenAI(base_url=origin + "/v1", api_key=key, timeout=60)
text = "今日はいい天気ですね。"
records = []

speech = client.audio.speech.create(model="chibi-tts", voice="mio", input=text, response_format="wav")
wav = speech.read()
assert wav == (root / "test/output/mio-1.wav").read_bytes(), "SDK WAV differs from pinned SIMD reference"
records.append({"case": "speech", "upstreamByteExact": True})

transcript = client.audio.transcriptions.create(model="chibi-asr", file=("speech.wav", io.BytesIO(wav), "audio/wav"))
assert transcript.text == text
records.append({"case": "transcriptions", "expectedTextExact": True})

parameters = dict(model="chibi-llm", messages=[{"role": "user", "content": "おはよう。"}],
                  temperature=0, top_p=1, max_tokens=32, seed=7,
                  extra_body={"card": "名前はミオ、一人称はわたし、口調はやわらかいくだけた口調。",
                              "top_k": 0, "repetition_penalty": 1})
complete = client.chat.completions.create(**parameters)
reply = complete.choices[0].message.content
assert reply
streamed = "".join(chunk.choices[0].delta.content or "" for chunk in client.chat.completions.create(**parameters, stream=True))
assert streamed.strip() == reply
records.append({"case": "chat", "streamedReplyExact": True})

with client.audio.speech.with_streaming_response.create(model="chibi-tts", voice="mio", input="橋を渡る。",
        response_format="pcm", extra_body={"stream_format": "sse", "reading": "ハシ'オ/ワタル", "include_metadata": True}) as response:
    events = [json.loads(line[6:]) for line in response.iter_lines() if line.startswith("data: ")]
assert events[-1]["type"] == "speech.audio.done"
assert any(event.get("segment") for event in events)
records.append({"case": "speech-sse-metadata", "completed": True})

client.close()
result = {"sdkVersion": openai.__version__, "cases": len(records), "records": records}
(root / "docs/evidence/cloud-sdk-capabilities-results.json").write_text(json.dumps(result, indent=2) + "\n")
print(f"Official SDK acceptance passed {len(records)} checks.")
