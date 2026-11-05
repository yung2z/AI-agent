package main

import (
    "encoding/json"
    "net/http/httptest"
    "os"
    "testing"
)

func TestHTTP(t *testing.T) {
    response := httptest.NewRecorder()
    handler(response, httptest.NewRequest("GET", "/health", nil))
    var data map[string]any
    if err := json.Unmarshal(response.Body.Bytes(), &data); err != nil { t.Fatal(err) }
    if response.Code != 200 || data["ok"] != true || data["service"] != "go-http" { t.Fatal("unexpected response", data) }
}

func TestNoAgentKeys(t *testing.T) {
    for _, key := range []string{"CLOUDRU_KEY_SECRET", "GIGACHAT_CREDENTIALS"} {
        if _, present := os.LookupEnv(key); present { t.Fatal("agent credential leaked into build") }
    }
}
