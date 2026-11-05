import os
from fastapi import FastAPI

app = FastAPI()

@app.get("/")
def home():
    return {"ok": True, "service": "python-fastapi", "greeting": os.getenv("GREETING", "hello")}

@app.get("/health")
def health():
    return {"ok": True}
