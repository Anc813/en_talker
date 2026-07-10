import os
import base64
import httpx

import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import List, Optional

# Constants
GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
FISH_TTS_URL = "https://api.fish.audio/v1/tts"
FISH_MODEL_HEADER = "s2.1-pro-free"
FISH_DEFAULT_REFERENCE_ID = "28d7147855a0432c81b53dcaf4400cfa"

# JSON schema enforced on every Gemini response so the client never has to
# guess-parse free-form text.
RESPONSE_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "user_text": {"type": "STRING"},
        "explanation": {"type": "STRING"},
        "suggestion": {"type": "STRING"},
        "model_voice": {"type": "STRING"},
    },
    "required": ["user_text", "explanation", "suggestion", "model_voice"],
}

app = FastAPI(title="Talker Backend")

# Enable CORS for local development
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Request schemas
class ChatMessage(BaseModel):
    role: str
    content: str

class GeminiChatRequest(BaseModel):
    api_key: str
    model: str = "gemini-2.5-flash"
    messages: List[ChatMessage]
    system_prompt: Optional[str] = None
    temperature: float = 0.7
    audio_base64: Optional[str] = None
    audio_mime_type: str = "audio/wav"

class FishTtsRequest(BaseModel):
    api_key: str
    text: str
    reference_id: Optional[str] = None

@app.post("/api/gemini-chat")
async def gemini_chat(payload: GeminiChatRequest):
    """Proxy a chat turn to Google's Gemini API using the caller's own API key."""
    contents = []
    for msg in payload.messages:
        contents.append({
            "role": "model" if msg.role == "assistant" else "user",
            "parts": [{"text": msg.content}],
        })

    if payload.audio_base64:
        contents.append({
            "role": "user",
            "parts": [{
                "inlineData": {
                    "mimeType": payload.audio_mime_type,
                    "data": payload.audio_base64,
                }
            }],
        })

    if not contents:
        raise HTTPException(status_code=400, detail="No message or audio provided.")

    gemini_payload = {
        "contents": contents,
        "generationConfig": {
            "temperature": payload.temperature,
            "responseMimeType": "application/json",
            "responseSchema": RESPONSE_SCHEMA,
        },
    }
    if payload.system_prompt:
        gemini_payload["systemInstruction"] = {"parts": [{"text": payload.system_prompt}]}

    url = f"{GEMINI_API_BASE}/{payload.model}:generateContent?key={payload.api_key}"

    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            response = await client.post(url, json=gemini_payload)
            if response.status_code != 200:
                raise HTTPException(
                    status_code=response.status_code,
                    detail=f"Gemini API error: {response.text}",
                )
            data = response.json()
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Cannot reach Gemini API: {e}")

    try:
        raw_text = data["candidates"][0]["content"]["parts"][0]["text"]
        import json
        parsed = json.loads(raw_text)
    except (KeyError, IndexError, ValueError) as e:
        raise HTTPException(status_code=502, detail=f"Unexpected Gemini response shape: {e}")

    return {
        "user_text": parsed.get("user_text", ""),
        "explanation": parsed.get("explanation", ""),
        "suggestion": parsed.get("suggestion", ""),
        "model_voice": parsed.get("model_voice", ""),
        "raw": raw_text,
    }

@app.post("/api/fish-tts")
async def fish_tts(payload: FishTtsRequest):
    """Proxy a TTS request to Fish Audio using the caller's own API key.

    Fish Audio's /v1/tts endpoint does not send CORS headers, so browsers
    can't call it directly - this same-origin proxy exists purely to work
    around that (the key is never stored server-side, just passed through).
    """
    fish_payload = {
        "text": payload.text,
        "format": "mp3",
        "reference_id": payload.reference_id or FISH_DEFAULT_REFERENCE_ID,
    }
    headers = {
        "Authorization": f"Bearer {payload.api_key}",
        "Content-Type": "application/json",
        "model": FISH_MODEL_HEADER,
    }

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            response = await client.post(FISH_TTS_URL, json=fish_payload, headers=headers)
            if response.status_code != 200:
                raise HTTPException(
                    status_code=response.status_code,
                    detail=f"Fish Audio API error: {response.text}",
                )
            return Response(content=response.content, media_type="audio/mpeg")
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Cannot reach Fish Audio API: {e}")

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

@app.get("/presets.js")
async def get_presets():
    return FileResponse("presets.js")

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
