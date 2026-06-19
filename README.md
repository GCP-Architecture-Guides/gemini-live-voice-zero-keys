<!-- Copyright 2023 Google LLC

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    https://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License. -->

<!-- This code is for PoC environment only.
     This demo code is not built for production workload. -->

# Gemini Live Voice — Real-Time Voice AI on Google Cloud

> **⚠️ Disclaimer:** This code is for **PoC environment only**. This demo code is **not built for production workload**.

A production-grade Proof of Concept demonstrating the **Gemini Live API** for real-time, bidirectional voice conversations — deployed on **Google Cloud** with enterprise security controls.

---

## What This Is

A browser-based voice assistant powered by `gemini-3.1-flash-live-preview`. Users speak into their microphone, and Gemini responds in real-time with synthesized voice — no text intermediary, no page reloads, sub-second latency.

**Key differentiator: zero API keys in the entire stack.** Authentication is entirely identity-based using IAM, service account impersonation, and OAuth2 scoped tokens.

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────────────┐
│                          GOOGLE CLOUD                                    │
│                                                                          │
│  ┌─────────┐    ┌──────────────┐    ┌──────────────┐    ┌─────────────┐ │
│  │ Browser │───▶│ Global HTTPS │───▶│   Identity   │───▶│  Cloud Run  │ │
│  │  (User) │    │ Load Balancer│    │ Aware Proxy  │    │  (server.py)│ │
│  │         │    │ Static IP    │    │   (IAP)      │    │             │ │
│  │         │    │ Google-managed│    │ Google login │    │ Token vend  │ │
│  │         │    │ SSL cert     │    │ + audit logs │    │ Static files│ │
│  └────┬────┘    └──────────────┘    └──────────────┘    └──────┬──────┘ │
│       │                                                         │        │
│       │              WebSocket (wss://)                          │        │
│       │    ┌──────────────────────────────────────┐              │        │
│       └───▶│ generativelanguage.googleapis.com    │◀─ token ────┘        │
│            │ Gemini Live API                      │                      │
│            │ gemini-3.1-flash-live-preview         │                      │
│            └──────────────────────────────────────┘                      │
│                                                                          │
│  ┌───────────────────┐    ┌───────────────────┐                         │
│  │ Service Account   │    │ Cloud Logging     │                         │
│  │ (no key exported) │    │ Structured JSON   │                         │
│  └───────────────────┘    │ Security audit    │                         │
│                           └───────────────────┘                         │
└──────────────────────────────────────────────────────────────────────────┘
```

### Request Flow

1. **User** opens the app URL in their browser
2. **Global HTTPS Load Balancer** terminates TLS with a Google-managed certificate
3. **Identity-Aware Proxy (IAP)** intercepts the request and requires Google login
4. Authenticated request reaches **Cloud Run** with IAP identity headers
5. Browser calls `/api/token` → Cloud Run mints a scoped OAuth2 token (cached 55 min)
6. Browser opens a **WebSocket** directly to Gemini Live API using that token
7. **Real-time audio** flows bidirectionally: mic → Gemini → speaker

---

## Security Architecture

### 🔐 Defense in Depth — 6 Layers

#### Layer 1: Identity-Aware Proxy (IAP)

| Control | Detail |
|:--|:--|
| **What** | Google-managed authentication gate in front of the load balancer |
| **How** | Every request must pass Google login before reaching Cloud Run |
| **IAM binding** | Only users with `roles/iap.httpsResourceAccessor` can access the app |
| **Service account** | IAP SA (`service-PROJECT_NUMBER@gcp-sa-iap.iam.gserviceaccount.com`) is provisioned and granted `roles/run.invoker` |
| **Allowed domains** | Locked to the configured domain to prevent SNI mismatch attacks |

#### Layer 2: Cloud Run Ingress Control

| Control | Detail |
|:--|:--|
| **Ingress** | `--ingress=internal-and-cloud-load-balancing` — Cloud Run rejects all direct internet traffic |
| **Auth** | `--no-allow-unauthenticated` — even internal callers need credentials |
| **Effect** | The only way to reach the app is through the load balancer → IAP |

#### Layer 3: Zero API Keys — Identity-Based Auth

| Control | Detail |
|:--|:--|
| **No API keys** | The entire stack uses OAuth2 tokens, never API keys |
| **No exported SA keys** | The service account has no exported JSON keys |
| **Cloud Run** | Uses attached service account via `google.auth.default()` |
| **Local dev** | Uses `gcloud auth` → IAM Credentials API → SA impersonation |
| **Scope** | Tokens are scoped to `generative-language` only — minimal privilege |

#### Layer 4: Token Security

| Control | Detail |
|:--|:--|
| **Short-lived** | Tokens expire after 1 hour (3600s) |
| **Cached server-side** | Cached with 5-minute refresh buffer — never stale, never leaked to logs |
| **Thread-safe** | Token cache protected by `threading.Lock()` |
| **Scoped** | `https://www.googleapis.com/auth/generative-language` — cannot access any other GCP API |

#### Layer 5: Network Security

| Control | Detail |
|:--|:--|
| **TLS everywhere** | Google-managed SSL certificate — auto-renewed, no manual cert management |
| **HTTPS only** | Load balancer listens on port 443 only |
| **WebSocket auth** | Gemini WebSocket uses the scoped token as `access_token` query parameter |
| **No CORS needed** | Frontend served from the same origin as the token API |

#### Layer 6: Security Audit Trail

| Control | Detail |
|:--|:--|
| **Structured logging** | JSON logs on Cloud Run → Cloud Logging → Log Explorer |
| **Every token request logged** | `TOKEN_GRANTED` / `TOKEN_DENIED` with: user identity, IP, user-agent, duration, timestamp |
| **IAP headers captured** | `X-Goog-Authenticated-User-Email` and `X-Goog-Authenticated-User-Id` are extracted and logged |
| **Incident investigation** | Filter by user, IP, or time range in Log Explorer for forensic analysis |

**Example log entry (Cloud Run → Log Explorer):**
```json
{
  "severity": "INFO",
  "message": "TOKEN_GRANTED user=alice@company.com ip=203.0.113.5 duration=12ms",
  "timestamp": "2026-06-19T18:00:00+00:00",
  "user": "alice@company.com",
  "ip": "203.0.113.5",
  "user_agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)...",
  "method": "GET",
  "path": "/api/token",
  "status": 200,
  "duration_ms": 12,
  "logging.googleapis.com/labels": {
    "service": "gemini-live",
    "revision": "gemini-live-00001-abc"
  }
}
```

---

## Project Structure

```
gemini-live-voice-cloudrun/
├── server.py                   # Backend: token vending, health check, structured logging
├── index.html                  # Frontend: single-page voice UI
├── index.css                   # Styling: glassmorphism, animations, responsive
├── app.js                      # Frontend logic: WebSocket, AudioWorklets, mic/speaker
├── audio-processors/
│   ├── capture.worklet.js      # Mic capture → PCM16 chunks (AudioWorklet)
│   └── playback.worklet.js     # PCM16 playback queue (AudioWorklet)
├── Dockerfile                  # Container image for Cloud Run
├── .dockerignore               # Excludes docs, keys, and dev files from image
├── .gitignore                  # Git exclusions
├── requirements.txt            # Python deps: google-auth, requests
└── README.md                   # This file
```

---

## Server Endpoints

| Endpoint | Method | Auth | Description |
|:--|:--|:--|:--|
| `/api/token` | GET | IAP | Returns a cached, scoped OAuth2 access token + project config + system instruction |
| `/api/config` | GET | IAP | Returns project metadata (no secrets) |
| `/healthz` | GET | None | Health check for Cloud Run — returns service/revision/mode |
| `/favicon.ico` | GET | IAP | Inline 1x1 PNG — prevents 404 noise in logs |
| `/*` | GET | IAP | Static file serving (HTML, CSS, JS, worklets) |

---

## Environment Variables

| Variable | Default | Description |
|:--|:--|:--|
| `PORT` | `8080` | HTTP listen port (Cloud Run sets this automatically) |
| `GCP_PROJECT` | — | Your Google Cloud project ID |
| `GCP_LOCATION` | `us-central1` | Region for the Gemini API |
| `GCP_SA` | — | Service account email for token minting |
| `SYSTEM_INSTRUCTION` | `You are a helpful live voice assistant. Respond concisely.` | Gemini system prompt — customize without code changes |

---

## Quick Start

### Prerequisites

- Google Cloud project with billing enabled
- `gcloud` CLI authenticated
- APIs enabled: `run.googleapis.com`, `iap.googleapis.com`, `compute.googleapis.com`, `iamcredentials.googleapis.com`

### 1. Create a Service Account

```bash
export PROJECT_ID="your-gcp-project-id"
export PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')
export SA_NAME="gemini-live-sa"
export SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

# Create SA
gcloud iam service-accounts create $SA_NAME \
  --display-name="Gemini Live Voice SA" \
  --project=$PROJECT_ID

# Grant Gemini API access
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/aiplatform.user"

# Grant yourself SA impersonation (for local dev)
gcloud iam service-accounts add-iam-policy-binding $SA_EMAIL \
  --member="user:YOUR_EMAIL@DOMAIN.COM" \
  --role="roles/iam.serviceAccountTokenCreator"
```

### 2. Deploy to Cloud Run

```bash
gcloud run deploy gemini-live \
  --source=. \
  --region=us-central1 \
  --service-account=$SA_EMAIL \
  --no-allow-unauthenticated \
  --set-env-vars="GCP_PROJECT=${PROJECT_ID},GCP_SA=${SA_EMAIL}" \
  --project=$PROJECT_ID

# Lock ingress to LB only
gcloud run services update gemini-live \
  --region=us-central1 \
  --ingress=internal-and-cloud-load-balancing \
  --project=$PROJECT_ID
```

### 3. Set Up IAP + Load Balancer

```bash
# Reserve static IP
gcloud compute addresses create gemini-live-ip --global --project=$PROJECT_ID
export LB_IP=$(gcloud compute addresses describe gemini-live-ip --global --project=$PROJECT_ID --format='value(address)')

# Create serverless NEG
gcloud compute network-endpoint-groups create gemini-live-neg \
  --region=us-central1 \
  --network-endpoint-type=serverless \
  --cloud-run-service=gemini-live \
  --project=$PROJECT_ID

# Create backend service
gcloud compute backend-services create gemini-live-backend \
  --global \
  --load-balancing-scheme=EXTERNAL_MANAGED \
  --project=$PROJECT_ID

gcloud compute backend-services add-backend gemini-live-backend \
  --global \
  --network-endpoint-group=gemini-live-neg \
  --network-endpoint-group-region=us-central1 \
  --project=$PROJECT_ID

# Enable IAP
gcloud iap web enable \
  --resource-type=backend-services \
  --service=gemini-live-backend \
  --project=$PROJECT_ID

# Provision IAP service account and grant Cloud Run Invoker
gcloud beta services identity create --service=iap.googleapis.com --project=$PROJECT_ID

gcloud run services add-iam-policy-binding gemini-live \
  --region=us-central1 \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-iap.iam.gserviceaccount.com" \
  --role="roles/run.invoker" \
  --project=$PROJECT_ID

# Create SSL cert (replace with your domain)
gcloud compute ssl-certificates create gemini-live-cert \
  --domains="YOUR_DOMAIN" \
  --global \
  --project=$PROJECT_ID

# Create URL map + HTTPS proxy + forwarding rule
gcloud compute url-maps create gemini-live-urlmap \
  --default-service=gemini-live-backend \
  --global \
  --project=$PROJECT_ID

gcloud compute target-https-proxies create gemini-live-https-proxy \
  --url-map=gemini-live-urlmap \
  --ssl-certificates=gemini-live-cert \
  --global \
  --project=$PROJECT_ID

gcloud compute forwarding-rules create gemini-live-rule \
  --global \
  --target-https-proxy=gemini-live-https-proxy \
  --address=gemini-live-ip \
  --ports=443 \
  --load-balancing-scheme=EXTERNAL_MANAGED \
  --project=$PROJECT_ID

# Grant users IAP access
gcloud iap web add-iam-policy-binding \
  --resource-type=backend-services \
  --service=gemini-live-backend \
  --member="user:USER@DOMAIN.COM" \
  --role="roles/iap.httpsResourceAccessor" \
  --project=$PROJECT_ID
```

### 4. Local Development

```bash
# Set environment
export GCP_PROJECT="your-gcp-project-id"
export GCP_SA="gemini-live-sa@your-gcp-project-id.iam.gserviceaccount.com"

# Authenticate
gcloud auth login

# Run locally
python3 server.py

# Open http://localhost:8080
```

---

## IAM Roles Summary

| Principal | Role | Purpose |
|:--|:--|:--|
| `gemini-live-sa@...` | Attached to Cloud Run | Mints scoped Gemini tokens |
| `service-*@gcp-sa-iap...` | `roles/run.invoker` | Allows IAP to invoke Cloud Run |
| End users | `roles/iap.httpsResourceAccessor` | Allows users through IAP gate |
| Developer | `roles/iam.serviceAccountTokenCreator` | Local dev: SA impersonation via IAM Credentials API |

---

## GCP Resources Created

| Resource | Type | Purpose |
|:--|:--|:--|
| `gemini-live` | Cloud Run Service | Hosts the application |
| `gemini-live-sa` | Service Account | Attached to Cloud Run, scoped to Gemini API |
| `gemini-live-ip` | Static IP | Global anycast IP for the load balancer |
| `gemini-live-cert` | Google-managed SSL | Auto-renewed TLS certificate |
| `gemini-live-neg` | Serverless NEG | Routes LB traffic to Cloud Run |
| `gemini-live-backend` | Backend Service | LB backend with IAP enabled |
| `gemini-live-urlmap` | URL Map | Routes all paths to the backend |
| `gemini-live-https-proxy` | HTTPS Proxy | TLS termination at the load balancer |
| `gemini-live-rule` | Forwarding Rule | Binds static IP:443 to the HTTPS proxy |

---

## Technology Stack

| Component | Technology | Why |
|:--|:--|:--|
| **AI Model** | `gemini-3.1-flash-live-preview` | Real-time bidirectional voice, low latency |
| **API** | Gemini Live API (WebSocket) | Streaming audio in/out |
| **Endpoint** | `generativelanguage.googleapis.com` | Required for Live API preview models |
| **Backend** | Python 3.13 + `http.server` | Minimal deps, no framework needed |
| **Frontend** | Vanilla HTML/CSS/JS | No build step, no framework |
| **Audio** | Web Audio API + AudioWorklets | Real-time PCM processing on dedicated threads |
| **Container** | Docker + Cloud Run | Serverless, auto-scaling, pay-per-use |
| **Auth** | IAP + OAuth2 + SA impersonation | Enterprise-grade, zero API keys |
| **Logging** | Structured JSON → Cloud Logging | Indexed, searchable, audit-ready |
| **TLS** | Google-managed certificate | Auto-renewed, zero maintenance |

---

## Production Considerations

| Topic | Current (PoC) | Production Recommendation |
|:--|:--|:--|
| **Domain** | IP-based | Custom domain with Google-managed cert |
| **Scaling** | Cloud Run default (0-100) | Configure min instances for cold start avoidance |
| **System instruction** | Env var | Consider Secret Manager for sensitive prompts |
| **Monitoring** | Cloud Logging only | Add Cloud Monitoring alerts for error rates |
| **CDN** | Disabled | Enable Cloud CDN for static assets |
| **Rate limiting** | None | Add Cloud Armor rate limiting policies |
| **Multi-region** | Single region | Deploy to multiple regions with global LB |

---

## License

Apache 2.0
