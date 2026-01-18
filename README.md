# Feedback Orchestrator

An AI-powered feedback aggregation and analysis tool built on Cloudflare's Developer Platform.

## 🏗️ Architecture

```
┌─────────────────┐     ┌──────────────────────────────────────────────────┐
│  POST /feedback │────▶│              Cloudflare Workflow                 │
│  (API Endpoint) │     │  ┌─────────┐  ┌─────────┐  ┌─────────┐  ┌──────┐│
└─────────────────┘     │  │ Store   │─▶│ Analyze │─▶│ Enrich  │─▶│Alert ││
                        │  │ in D1   │  │ w/ AI   │  │ Data    │  │      ││
┌─────────────────┐     │  └─────────┘  └─────────┘  └─────────┘  └──────┘│
│  GET /dashboard │     └──────────────────────────────────────────────────┘
│  (View Results) │────▶ Query D1 for processed feedback
└─────────────────┘
```

## 🛠️ Cloudflare Products Used

| Product | Purpose |
|---------|---------|
| **Workers** | API endpoints, serves dashboard, triggers workflows |
| **Workflows** | Durable execution pipeline with automatic retries |
| **D1** | SQLite database for storing feedback & analysis results |
| **Workers AI** | Sentiment analysis, theme extraction, summarization |

## 📋 Prerequisites

- Node.js 18+
- Cloudflare account (free tier works!)
- Wrangler CLI

## 🚀 Quick Start

### 1. Install dependencies

```bash
cd feedback-orchestrator
npm install
```

### 2. Create D1 Database

```bash
npx wrangler d1 create feedback-db
```

Copy the `database_id` from the output and paste it into `wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "feedback-db"
database_id = "YOUR_DATABASE_ID_HERE"  # <-- Paste here
```

### 3. Run database migrations

For local development:
```bash
npm run db:migrate
```

For production:
```bash
npm run db:migrate:remote
```

### 4. Start local development

```bash
npm run dev
```

Visit `http://localhost:8787` to see the dashboard.

### 5. Deploy to Cloudflare

```bash
npm run deploy
```

## 📡 API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/` | Dashboard UI |
| `POST` | `/api/feedback` | Submit new feedback |
| `GET` | `/api/feedback` | List all feedback (supports filters) |
| `GET` | `/api/feedback/:id` | Get single feedback item |
| `GET` | `/api/stats` | Dashboard statistics |
| `GET` | `/api/digest` | AI-generated summary of recent feedback |
| `POST` | `/api/seed` | Seed mock data for testing |

### Submit Feedback Example

```bash
curl -X POST http://localhost:8787/api/feedback \
  -H "Content-Type: application/json" \
  -d '{
    "source": "github",
    "content": "The API documentation is confusing and needs more examples.",
    "author": "developer123"
  }'
```

### Query Feedback with Filters

```bash
# Get high-urgency feedback
curl "http://localhost:8787/api/feedback?urgency=high"

# Get negative sentiment feedback from GitHub
curl "http://localhost:8787/api/feedback?sentiment=negative&source=github"
```

## 🔄 Workflow Pipeline

Each submitted feedback goes through a 4-step durable workflow:

1. **Store**: Save raw feedback to D1 database
2. **Analyze**: Use Workers AI to extract sentiment, urgency, themes
3. **Enrich**: Update database with AI analysis results
4. **Alert**: Log/notify for high-priority items

The workflow is durable - if any step fails, it automatically retries without re-running successful steps.

## 🧪 Testing

1. Start the dev server: `npm run dev`
2. Open the dashboard: `http://localhost:8787`
3. Click "Seed Mock Data" to populate test feedback
4. Watch as items get processed (auto-refreshes every 10s)
5. Click "Generate Summary" for AI insights

## 📁 Project Structure

```
feedback-orchestrator/
├── src/
│   └── index.ts      # Main worker + workflow code
├── schema.sql        # D1 database schema
├── wrangler.toml     # Cloudflare configuration
├── package.json
├── tsconfig.json
└── README.md
```

## 🔮 Future Improvements

- [ ] Add real Slack/Discord webhook integration
- [ ] Implement semantic search with Vectorize
- [ ] Add email notifications for critical feedback
- [ ] Create trend analysis over time
- [ ] Add authentication for dashboard

## 📄 License

MIT
