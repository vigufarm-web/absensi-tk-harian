import base64
import binascii
import hmac
import json
import os
import sqlite3
import threading
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

os.environ.setdefault("OPENCV_IO_MAX_IMAGE_PIXELS", "409600")

import cv2
import numpy as np
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


class Rejected(Exception):
    pass


def normalized(vector):
    length = np.linalg.norm(vector)
    if not np.isfinite(length) or length < 1e-6:
        raise Rejected("Wajah belum terbaca. Coba di tempat yang cukup terang.")
    return np.asarray(vector / length, dtype="<f4").reshape(-1)


class FaceModels:
    def __init__(self, directory):
        self.detector = cv2.FaceDetectorYN.create(str(directory / "yunet.onnx"), "", (480, 480), 0.86, 0.3, 64)
        self.recognizer = cv2.FaceRecognizerSF.create(str(directory / "sface.onnx"), "")
        self.presentation = cv2.dnn.readNetFromONNX(str(directory / "anti-spoof-mn3.onnx"))
        self.lock = threading.Lock()

    def inspect(self, encoded):
        if not isinstance(encoded, str) or len(encoded) > 80_000:
            raise Rejected("Ukuran foto terlalu besar. Ulangi dari kamera.")
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            raise Rejected("Foto tidak bisa dibaca.") from None
        if not raw.startswith(b"\xff\xd8\xff"):
            raise Rejected("Foto tidak bisa dibaca.")
        image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None or max(image.shape[:2]) > 640:
            raise Rejected("Foto tidak bisa dibaca.")
        height, width = image.shape[:2]
        with self.lock:
            self.detector.setInputSize((width, height))
            _, faces = self.detector.detect(image)
            if faces is None or len(faces) != 1:
                raise Rejected("Pastikan hanya satu wajah terlihat di kamera.")
            face = faces[0]
            x, y, w, h = face[:4]
            if min(w, h) < 90 or x < 0 or y < 0 or x + w > width or y + h > height:
                raise Rejected("Dekatkan wajah dan letakkan di tengah kamera.")
            crop = image[int(y):int(y+h), int(x):int(x+w)]
            rgb = cv2.cvtColor(cv2.resize(crop, (128, 128)), cv2.COLOR_BGR2RGB).astype(np.float32)
            rgb = (rgb - np.array([151.2405, 119.5950, 107.8395], dtype=np.float32)) / np.array(
                [63.0105, 56.4570, 55.0035], dtype=np.float32
            )
            self.presentation.setInput(rgb.transpose(2, 0, 1)[None, ...].copy())
            score = float(self.presentation.forward().reshape(-1)[0])
            aligned = self.recognizer.alignCrop(image, face)
            vector = normalized(self.recognizer.feature(aligned))
        eye_x = face[[4, 6]]
        yaw = float((face[8] - np.mean(eye_x)) / max(abs(eye_x[1] - eye_x[0]), 1))
        return vector, score, yaw

    def verify(self, frames, turns):
        if turns not in (["left", "right"], ["right", "left"]):
            raise Rejected("Instruksi scan sudah tidak berlaku.")
        if not isinstance(frames, list) or len(frames) != 5:
            raise Rejected("Pemindaian belum lengkap.")
        observations = [self.inspect(frame) for frame in frames]
        centers = [observations[i] for i in (0, 2, 4)]
        if any(abs(yaw) > 0.23 for _, _, yaw in centers):
            raise Rejected("Lihat lurus ke kamera saat diminta.")
        anchor = normalized(np.mean([vector for vector, _, _ in centers], axis=0))
        offset = float(np.median([yaw for _, _, yaw in centers]))
        for turn, (_, _, yaw) in zip(turns, observations[1::2]):
            direction = 1 if turn == "left" else -1
            if (yaw - offset) * direction < 0.17:
                raise Rejected("Gerakan wajah belum sesuai. Ikuti arah yang diminta.")
        if any(np.dot(vector, anchor) < 0.50 for vector, _, _ in observations):
            raise Rejected("Pastikan orang yang sama mengikuti seluruh scan.")
        if not all(np.isfinite(score) and score >= 0.85 for _, score, _ in centers):
            raise Rejected("Wajah hidup belum terverifikasi. Coba lagi dengan cahaya yang merata.")
        return anchor


class Templates:
    def __init__(self, path, key):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self.cipher = AESGCM(key)
        self.lock = threading.Lock()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS templates (person_id INTEGER PRIMARY KEY, encrypted BLOB NOT NULL)")

    def contenders(self, db, vector):
        scores = []
        for person_id, encrypted in db.execute("SELECT person_id, encrypted FROM templates"):
            nonce, payload = encrypted[:12], encrypted[12:]
            template = self.cipher.decrypt(nonce, payload, str(person_id).encode())
            scores.append((float(np.dot(vector, np.frombuffer(template, dtype="<f4"))), person_id))
        return sorted(scores, reverse=True)

    def enroll(self, person_id, vector):
        nonce = os.urandom(12)
        sealed = nonce + self.cipher.encrypt(nonce, vector.tobytes(), str(person_id).encode())
        with self.lock, closing(sqlite3.connect(self.path)) as db, db:
            if any(score >= 0.56 and other != person_id for score, other in self.contenders(db, vector)):
                raise Rejected("Wajah ini mirip dengan karyawan lain. Periksa sebelum mendaftar.")
            db.execute("INSERT INTO templates VALUES (?,?) ON CONFLICT(person_id) DO UPDATE SET encrypted=excluded.encrypted",
                       (person_id, sealed))

    def match(self, vector):
        with closing(sqlite3.connect(self.path)) as db:
            scores = self.contenders(db, vector)
        if not scores or scores[0][0] < 0.60 or (len(scores) > 1 and scores[0][0] - scores[1][0] < 0.09):
            raise Rejected("Wajah belum dikenali dengan yakin. Coba lagi atau hubungi admin.")
        return scores[0][1]

    def remove(self, person_id):
        with self.lock, closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM templates WHERE person_id=?", (person_id,))


def main():
    token = os.environ.get("FACE_ENGINE_TOKEN", "")
    key = bytes.fromhex(os.environ.get("FACE_TEMPLATE_KEY", ""))
    if len(token) < 32 or len(key) != 32:
        raise SystemExit("Isi FACE_ENGINE_TOKEN dan FACE_TEMPLATE_KEY di mesin pemroses.")
    models = FaceModels(Path(os.environ.get("FACE_MODEL_DIR", "data/face-models")))
    templates = Templates(Path(os.environ.get("FACE_TEMPLATE_FILE", "data/face-templates.sqlite")), key)
    slots = threading.BoundedSemaphore(3)

    class Handler(BaseHTTPRequestHandler):
        def send_json(self, status, payload):
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_args):
            pass

        def do_POST(self):
            if not hmac.compare_digest(self.headers.get("Authorization", "").encode(), ("Bearer " + token).encode()):
                return self.send_json(401, {"error": "Akses mesin pemroses ditolak."})
            if self.path == "/ready":
                ready = slots.acquire(blocking=False)
                if ready:
                    slots.release()
                return self.send_json(200, {"ready": ready})
            if self.path not in ("/enroll", "/match", "/remove"):
                return self.send_json(404, {"error": "Halaman tidak ditemukan."})
            if not slots.acquire(blocking=False):
                return self.send_json(503, {"error": "Pemroses wajah sedang sibuk. Coba lagi sebentar."})
            try:
                self.connection.settimeout(10)
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 425_000:
                    return self.send_json(413, {"error": "Ukuran permintaan terlalu besar."})
                body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict):
                    raise ValueError()
                person = body.get("personId")
                if self.path in ("/enroll", "/remove") and (
                    not isinstance(person, int) or isinstance(person, bool) or person < 1
                ):
                    raise ValueError()
                if self.path == "/remove":
                    templates.remove(person)
                    return self.send_json(200, {"ok": True})
                vector = models.verify(body.get("frames"), body.get("turns"))
                if self.path == "/enroll":
                    templates.enroll(person, vector)
                    return self.send_json(200, {"ok": True})
                return self.send_json(200, {"personId": templates.match(vector)})
            except Rejected as error:
                return self.send_json(422, {"error": str(error)})
            except (ValueError, cv2.error):
                return self.send_json(400, {"error": "Pemindaian tidak dapat dibaca."})
            except Exception:
                return self.send_json(503, {"error": "Pemroses wajah belum siap."})
            finally:
                slots.release()

    port = int(os.environ.get("FACE_ENGINE_PORT", "7486"))
    print(f"Pemroses wajah berjalan di 127.0.0.1:{port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
