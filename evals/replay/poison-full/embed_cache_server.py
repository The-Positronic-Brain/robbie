"""evals/replay/embed_server.py plus an in-memory cache: the same haystacks are replayed per pass.

python embed_cache_server.py <model> <dim> <port>
"""

import hashlib
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import torch
from sentence_transformers import SentenceTransformer

MODEL = SentenceTransformer(
    sys.argv[1],
    device="cuda",
    truncate_dim=int(sys.argv[2]),
    model_kwargs={"torch_dtype": torch.float16},
)
MODEL.max_seq_length = 512
CACHE: dict[bytes, list[float]] = {}
LOCK = threading.Lock()
key = lambda t: hashlib.sha256(t.encode()).digest()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        texts = body["input"] if isinstance(body["input"], list) else [body["input"]]
        with LOCK:
            new = list({key(t): t for t in texts if key(t) not in CACHE}.values())
            if new:
                for t, v in zip(
                    new,
                    MODEL.encode(
                        new,
                        normalize_embeddings=True,
                        batch_size=32,
                        convert_to_numpy=True,
                    ),
                ):
                    CACHE[key(t)] = v.tolist()
        out = json.dumps(
            {
                "data": [
                    {"index": i, "embedding": CACHE[key(t)]}
                    for i, t in enumerate(texts)
                ]
            }
        ).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *_):
        pass


ThreadingHTTPServer(("0.0.0.0", int(sys.argv[3])), Handler).serve_forever()
