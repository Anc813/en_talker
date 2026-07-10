import io
import os
import sys
import tarfile
import urllib.request
import wave
import struct
import base64
import httpx

# Windows DLL loading helper for Python 3.8+ on Windows
if sys.platform == 'win32':
    import importlib.util
    from pathlib import Path
    
    def add_package_dlls(pkg_name):
        try:
            spec = importlib.util.find_spec(pkg_name)
            if spec and spec.origin:
                pkg_path = Path(spec.origin).parent
                # Add various possible DLL subfolders
                for sub in ["", "lib", "capi"]:
                    dll_dir = pkg_path / sub
                    if dll_dir.exists():
                        print(f"[DLL Helper] Adding DLL directory: {dll_dir.resolve()}")
                        os.add_dll_directory(str(dll_dir.resolve()))
        except Exception as e:
            print(f"[DLL Helper] Error adding DLLs for {pkg_name}: {e}")

    add_package_dlls("sherpa_onnx")

import numpy as np
import uvicorn
from fastapi import FastAPI, HTTPException, Request, UploadFile, File, Form
from fastapi.responses import FileResponse, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import List, Dict, Optional
from contextlib import asynccontextmanager

# Constants
MODEL_DIR = "kokoro-en-v0_19"
TAR_FILE = "kokoro-en-v0_19.tar.bz2"
DOWNLOAD_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-en-v0_19.tar.bz2"
LLAMA_SERVER_URL = "http://localhost:8080/v1/chat/completions"

# Grammar-constrained JSON output (verified working against llama-server +
# Gemma 4 12B) - replaces the old "hope the model emits raw JSON text"
# approach with a schema llama.cpp actually enforces during decoding.
RESPONSE_FORMAT = {
    "type": "json_schema",
    "json_schema": {
        "name": "teacher_reply",
        "schema": {
            "type": "object",
            "properties": {
                "user_text": {"type": "string"},
                "explanation": {"type": "string"},
                "suggestion": {"type": "string"},
                "model_voice": {"type": "string"},
            },
            "required": ["user_text", "explanation", "suggestion", "model_voice"],
        },
    },
}

@asynccontextmanager
async def lifespan(app: FastAPI):
    download_model()
    init_tts()
    yield

app = FastAPI(title="Talker Backend", lifespan=lifespan)

# Enable CORS for local development
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Global TTS instance
tts = None

def download_model():
    """Download and extract the Kokoro model files if they do not exist."""
    if os.path.exists(MODEL_DIR):
        print(f"[Kokoro] Model directory '{MODEL_DIR}' already exists. Skipping download.")
        return

    print(f"[Kokoro] Model not found. Downloading from {DOWNLOAD_URL}...")
    
    # Simple downloader with download progress logged to stdout
    def progress_hook(block_num, block_size, total_size):
        downloaded = block_num * block_size
        if total_size > 0:
            percent = downloaded * 100 / total_size
            print(f"\r[Kokoro] Downloading: {percent:.1f}% ({downloaded/(1024*1024):.1f}MB / {total_size/(1024*1024):.1f}MB)", end="")
        else:
            print(f"\r[Kokoro] Downloading: {downloaded/(1024*1024):.1f}MB", end="")
            
    try:
        urllib.request.urlretrieve(DOWNLOAD_URL, TAR_FILE, reporthook=progress_hook)
        print("\n[Kokoro] Download finished! Extracting files...")
        
        with tarfile.open(TAR_FILE, "r:bz2") as tar:
            tar.extractall()
            
        print("[Kokoro] Extraction completed successfully.")
    except Exception as e:
        print(f"\n[Kokoro] Error downloading/extracting model: {e}")
        if os.path.exists(MODEL_DIR):
            import shutil
            shutil.rmtree(MODEL_DIR)
        raise e
    finally:
        if os.path.exists(TAR_FILE):
            os.remove(TAR_FILE)

def init_tts():
    """Initialize the sherpa-onnx Offline TTS engine with GPU/CUDA or CPU fallback."""
    global tts
    import sherpa_onnx
    
    model_path = os.path.join(MODEL_DIR, "model.onnx")
    voices_path = os.path.join(MODEL_DIR, "voices.bin")
    tokens_path = os.path.join(MODEL_DIR, "tokens.txt")
    data_dir = os.path.join(MODEL_DIR, "espeak-ng-data")

    # Attempt to load using CUDA, fallback to CPU
    for provider in ["cuda", "cpu"]:
        try:
            model_config = sherpa_onnx.OfflineTtsModelConfig(
                kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                    model=model_path,
                    voices=voices_path,
                    tokens=tokens_path,
                    data_dir=data_dir,
                ),
                provider=provider,
                num_threads=1,
            )
            tts_config = sherpa_onnx.OfflineTtsConfig(
                model=model_config,
            )
            tts = sherpa_onnx.OfflineTts(tts_config)
            print(f"[Kokoro] Successfully initialized TTS using provider: {provider}")
            return
        except Exception as e:
            print(f"[Kokoro] Failed to initialize with provider '{provider}': {e}")
            
    print("[Kokoro] ERROR: Could not initialize sherpa-onnx OfflineTts on GPU or CPU.")
    raise RuntimeError("TTS engine initialization failed")

# Lifespan takes care of startup downloads and initialization

# Helper to pack float32 audio samples into 16-bit WAV bytes
def samples_to_wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    # Scale float32 [-1.0, 1.0] to int16
    pcm_samples = np.clip(samples, -1.0, 1.0)
    pcm_samples = (pcm_samples * 32767).astype(np.int16)
    
    wav_io = io.BytesIO()
    with wave.open(wav_io, "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate)
        wav_file.writeframes(pcm_samples.tobytes())
    return wav_io.getvalue()

# Request schemas
class ChatMessage(BaseModel):
    role: str
    content: str

class ChatRequest(BaseModel):
    messages: List[ChatMessage]
    system_prompt: Optional[str] = None
    temperature: float = 0.7
    max_tokens: int = 1000

class TtsRequest(BaseModel):
    text: str
    voice_id: int = 0  # index of voice in voices.bin (speaker ID)

@app.post("/api/chat")
async def chat(payload: ChatRequest):
    """Forward chat messages to the local llama-server."""
    formatted_messages = []
    
    # Inject system prompt if provided
    if payload.system_prompt:
        formatted_messages.append({
            "role": "system",
            "content": payload.system_prompt
        })
        
    for msg in payload.messages:
        formatted_messages.append({
            "role": msg.role,
            "content": msg.content
        })
        
    llama_payload = {
        "model": "gemma",
        "messages": formatted_messages,
        "temperature": payload.temperature,
        "response_format": RESPONSE_FORMAT,
        "chat_template_kwargs": { "enable_thinking": False },
        "reasoning_control": True
    }
    
    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            response = await client.post(LLAMA_SERVER_URL, json=llama_payload)
            if response.status_code != 200:
                raise HTTPException(
                    status_code=response.status_code, 
                    detail=f"llama-server error: {response.text}"
                )
            return response.json()
    except httpx.RequestError as e:
        raise HTTPException(
            status_code=503, 
            detail=f"Cannot connect to llama-server at {LLAMA_SERVER_URL}. Is it running? Error: {e}"
        )

@app.post("/api/chat-audio")
async def chat_audio(
    audio_file: UploadFile = File(...),
    system_prompt: Optional[str] = Form(None),
    temperature: float = Form(0.7),
    max_tokens: int = Form(1000),
    history_json: Optional[str] = Form(None)
):
    """Forward recorded audio (WAV) directly to llama-server using multimodal audio input."""
    # Read audio data
    audio_bytes = await audio_file.read()
    audio_b64 = base64.b64encode(audio_bytes).decode("utf-8")
    
    # Parse history if provided
    import json
    history = []
    if history_json:
        try:
            history = json.loads(history_json)
        except Exception:
            pass
            
    formatted_messages = []
    if system_prompt:
        formatted_messages.append({
            "role": "system",
            "content": system_prompt
        })
        
    for msg in history:
        formatted_messages.append({
            "role": msg.get("role"),
            "content": msg.get("content")
        })
        
    # Append the audio message from the user
    formatted_messages.append({
        "role": "user",
        "content": [
            {
                "type": "input_audio",
                "input_audio": {
                    "data": audio_b64,
                    "format": "wav"
                }
            }
        ]
    })
    
    llama_payload = {
        "model": "gemma",
        "messages": formatted_messages,
        "temperature": temperature,
        "response_format": RESPONSE_FORMAT,
        "chat_template_kwargs": { "enable_thinking": False },
        "reasoning_control": True
    }
    
    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            response = await client.post(LLAMA_SERVER_URL, json=llama_payload)
            if response.status_code != 200:
                raise HTTPException(
                    status_code=response.status_code, 
                    detail=f"llama-server error: {response.text}"
                )
            return response.json()
    except httpx.RequestError as e:
        raise HTTPException(
            status_code=503, 
            detail=f"Cannot connect to llama-server at {LLAMA_SERVER_URL}. Is it running? Error: {e}"
        )

@app.post("/api/tts")
async def text_to_speech(payload: TtsRequest):
    """Generate offline Kokoro speech from text and return WAV stream."""
    global tts
    if tts is None:
        raise HTTPException(status_code=500, detail="TTS engine is not initialized.")
        
    try:
        # Generate speech. samples contains the numpy float32 array
        audio = tts.generate(text=payload.text, sid=payload.voice_id)
        
        if audio.samples is None or len(audio.samples) == 0:
            raise HTTPException(status_code=500, detail="TTS synthesis returned no samples.")
            
        wav_bytes = samples_to_wav_bytes(audio.samples, audio.sample_rate)
        return Response(content=wav_bytes, media_type="audio/wav")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"TTS generation error: {e}")

# Status check to avoid mixed content issues on HTTPS client
@app.get("/api/status")
async def get_status():
    """Check if local llama-server is online from the backend side."""
    try:
        async with httpx.AsyncClient(timeout=2.0) as client:
            # Check metrics endpoint
            response = await client.get("http://localhost:8080/metrics")
            return {"online": response.status_code == 200}
    except Exception:
        return {"online": False}

# Frontend static files routing
@app.get("/")
async def get_index():
    return FileResponse("index.html")

@app.get("/style.css")
async def get_style():
    return FileResponse("style.css")

@app.get("/script.js")
async def get_script():
    return FileResponse("script.js")

def generate_self_signed_cert():
    """Generate self-signed SSL certificate for local HTTPS development."""
    if os.path.exists("key.pem") and os.path.exists("cert.pem"):
        return
        
    print("[SSL] Generating self-signed SSL certificate for HTTPS access...")
    try:
        import datetime
        from cryptography import x509
        from cryptography.x509.oid import NameOID
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.hazmat.primitives import serialization
        
        key = rsa.generate_private_key(
            public_exponent=65537,
            key_size=2048,
        )
        
        subject = issuer = x509.Name([
            x509.NameAttribute(NameOID.COUNTRY_NAME, "US"),
            x509.NameAttribute(NameOID.STATE_OR_PROVINCE_NAME, "State"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Talker Local Dev"),
            x509.NameAttribute(NameOID.COMMON_NAME, "localhost"),
        ])
        
        cert = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=1))
            .not_valid_after(datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=365))
            .add_extension(
                x509.SubjectAlternativeName([
                    x509.DNSName("localhost"),
                    x509.DNSName("127.0.0.1"),
                ]),
                critical=False,
            )
            .sign(key, hashes.SHA256())
        )
        
        with open("key.pem", "wb") as f:
            f.write(key.private_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PrivateFormat.TraditionalOpenSSL,
                encryption_algorithm=serialization.NoEncryption(),
            ))
            
        with open("cert.pem", "wb") as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM))
            
        print("[SSL] Successfully generated key.pem and cert.pem.")
    except Exception as e:
        print(f"[SSL] Error generating certificate: {e}")

if __name__ == "__main__":
    generate_self_signed_cert()
    uvicorn.run(
        "server:app", 
        host="0.0.0.0", 
        port=5000, 
        reload=True,
        ssl_keyfile="key.pem",
        ssl_certfile="cert.pem"
    )
