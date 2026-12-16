"""A minimal OpenAI-compatible /v1/embeddings server for replay experiments.

    python embed_server.py /path/to/model-snapshot 384 8081

Serves any sentence-transformers model, truncating to `dim` (valid for Matryoshka models such
as Qwen3-Embedding) and L2-normalising, so its vectors fit Robbie's vector(384) column. It is a
measuring tool, not a deployable service: no auth, no batching limits, localhost only.
"""

from __future__ import annotations

import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from sentence_transformers import SentenceTransformer

MODEL_PATH, DIM, PORT = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
MODEL = SentenceTransformer(MODEL_PATH, device="cuda", truncate_dim=DIM)
MODEL.max_seq_length = 512


class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802 - http.server API
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        texts = body["input"] if isinstance(body["input"], list) else [body["input"]]
        vectors = MODEL.encode(
            texts, normalize_embeddings=True, batch_size=64, convert_to_numpy=True
        )
        payload = json.dumps(
            {"data": [{"index": i, "embedding": v.tolist()} for i, v in enumerate(vectors)]}
        ).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_: object) -> None:
        pass


ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()  # noqa: S104 - container-only
