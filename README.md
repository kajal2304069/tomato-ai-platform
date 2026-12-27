# 🍅 Tomato AI — Intelligent LLM Gateway & AI Infrastructure Platform

**One Gateway. Multiple LLMs. Intelligent Routing. Reliable AI.**

Tomato AI is an OpenAI-compatible LLM gateway and AI infrastructure platform designed to simplify, optimize, secure, and monitor interactions with multiple Large Language Model providers.

The platform provides a unified interface for intelligent model routing, automatic fallback, semantic caching, cost governance, rate limiting, prompt management, automated evaluations, guardrails, and distributed tracing. It also includes an AI-powered refund agent demonstrating a practical business use case.

![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-316192?style=for-the-badge&logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-DC382D?style=for-the-badge&logo=redis&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![Generative AI](https://img.shields.io/badge/Generative_AI-8B5CF6?style=for-the-badge)

---

## 📌 Problem Statement

Organizations integrating Large Language Models into their applications face several challenges:

- Dependency on a single LLM provider.
- Unexpected provider failures and API downtime.
- Increasing token consumption and operational costs.
- Repeated requests leading to unnecessary API calls.
- Limited visibility into latency, errors, and model performance.
- Exposure of personally identifiable information (PII).
- Difficulty managing and evaluating prompts.
- Lack of centralized governance across multiple product teams.

Tomato AI addresses these challenges through a unified LLM infrastructure layer that sits between applications and AI providers.

---

## 💡 Proposed Solution

Tomato AI acts as an intelligent middleware between client applications and multiple LLM providers.

Instead of integrating every provider independently, applications communicate through a single OpenAI-compatible API. The gateway handles routing, reliability, security, caching, cost management, and observability.

### Core Objectives

- Improve LLM application reliability.
- Reduce unnecessary API consumption.
- Centralize AI infrastructure management.
- Provide controlled access for multiple teams.
- Enable measurable and observable AI workflows.
- Simplify the integration of multiple LLM providers.

---

## ✨ Key Features

### 1. Intelligent LLM Routing

- Unified OpenAI-compatible API.
- Integration with Groq and Google Gemini.
- Configurable routing policies.
- Named routes and A/B routing.
- Streaming responses and tool calling.
- Per-team API keys.

### 2. Fault Tolerance & Automatic Fallback

- Automatic provider fallback.
- Retry mechanisms with backoff.
- Configurable request timeouts.
- Circuit breaker pattern.
- Provider health monitoring.
- Failure simulation through controlled chaos-testing hooks.

### 3. Cost Governance & Rate Limiting

- Per-key requests-per-minute limits.
- Monthly token budgets.
- Monthly spending budgets in INR.
- Team-level usage tracking.
- Centralized consumption monitoring.
- Configurable model pricing.

### 4. Semantic Caching

- Embedding-based similarity matching.
- PostgreSQL and pgvector integration.
- Exact-match caching.
- Configurable similarity threshold.
- Reduced redundant LLM requests.
- Request-level cache controls.

### 5. AI Guardrails & Security

- Pattern-based PII detection and redaction.
- Hindi PII detection support.
- Blocked-topic filtering.
- Structured output schema repair.
- Redaction of sensitive information in logs.
- Team-specific access controls.

### 6. Prompt Registry & Evaluations

- Centralized prompt management.
- Reusable prompt templates.
- Dynamic variable substitution.
- Automated evaluation workflows.
- Shadow evaluation reports.
- Background evaluation processing.

### 7. Observability & Distributed Tracing

- Asynchronous trace processing.
- Redis Streams-based event ingestion.
- Dedicated trace worker.
- PostgreSQL trace persistence.
- Provider health monitoring.
- Latency, usage, and spending analytics.

### 8. AI-Powered Refund Agent

A practical AI agent built on top of the Tomato AI gateway to demonstrate how business workflows can leverage centralized LLM infrastructure.

The agent benefits from the gateway's routing, fallback, guardrails, budget controls, and observability capabilities.

### 9. Model Context Protocol (MCP)

An MCP server exposes operational tools for retrieving:

- Team-level spending.
- Usage summaries.
- Provider health information.

---

## 🏗️ System Architecture

```mermaid
flowchart TD
    A[Product Teams] --> G[LLM Gateway]
    B[AI Refund Agent] --> G

    G --> L[Rate Limits and Budgets]
    L --> R[(Redis)]

    G --> S[Semantic Cache]
    S --> P[(PostgreSQL + pgvector)]

    G --> H[Guardrails]
    G --> M[Intelligent Model Router]

    M --> GR[Groq API]
    M --> GE[Gemini API]

    G --> T[Redis Streams]
    T --> W[Trace Worker]
    W --> P

    C[Control Plane] --> P
    U[Admin Dashboard] --> C

    E[Evaluation Runner] --> R
    E --> P
```

The platform follows a multi-role architecture, allowing different components to run independently from a single codebase.

| Role | Responsibility |
|---|---|
| `gateway` | Request processing, routing, caching and provider communication |
| `control` | Administrative operations and configuration management |
| `worker` | Asynchronous trace processing |
| `evals` | Background evaluation execution |
| `all` | Runs all platform components in one process |

---

## ⚙️ Request Processing Workflow

```mermaid
flowchart TD
    A[Client Request] --> B[API Key Validation]
    B --> C[Rate Limit and Budget Checks]
    C --> D[Input Guardrails]
    D --> E[Semantic Cache Lookup]

    E -->|Cache Hit| F[Cached Response]
    E -->|Cache Miss| G[Model Selection]

    G --> H[Primary Provider]
    H -->|Success| I[Response Processing]
    H -->|Failure| J[Fallback Provider]
    J --> I

    I --> K[Return Response]
    I --> L[Asynchronous Trace Event]
    L --> M[Trace Worker]
    M --> N[(PostgreSQL)]
```

This diagram illustrates the conceptual request lifecycle.

---

## 🛠️ Technology Stack

| Category | Technology |
|---|---|
| Programming Language | JavaScript |
| Backend Runtime | Node.js |
| LLM Providers | Groq, Google Gemini |
| API Architecture | REST, OpenAI-compatible API |
| Relational Database | PostgreSQL |
| Vector Database Extension | pgvector |
| Caching and Rate Limiting | Redis |
| Event Streaming | Redis Streams |
| Background Processing | Dedicated Workers, Redis Queue |
| Frontend | Admin Web Dashboard |
| AI Integration | Tool Calling, Embeddings, MCP |
| Containerization | Docker, Docker Compose |
| Deployment | Render |
| Testing | Integration Testing, Load Testing |

---

## 📂 Project Structure

```text
tomato-ai-platform/
│
├── src/
│   ├── gateway.js       # LLM gateway and request handling
│   ├── router.js        # Routing, fallback and circuit breaker
│   ├── limits.js        # Rate limiting and budget management
│   ├── cache.js         # Semantic caching
│   ├── guardrails.js    # PII detection and content filtering
│   ├── evals.js         # Automated evaluations
│   ├── control.js       # Control plane
│   ├── trace.js         # Asynchronous tracing
│   ├── agent.js         # AI refund agent
│   ├── providers.js     # LLM provider configuration
│   └── mcp.js           # Model Context Protocol server
│
├── public/              # Admin dashboard
├── .env.example         # Environment configuration template
├── README.md            # Project documentation
└── package.json         # Dependencies and scripts
```

---

## 🚀 Getting Started

### Prerequisites

Make sure you have the following installed:

- Node.js and npm
- Git
- Docker and Docker Compose (recommended)
- PostgreSQL with pgvector
- Redis
- Groq API key
- Google Gemini API key

### Step 1: Clone the Repository

```bash
git clone https://github.com/YOUR_USERNAME/tomato-ai-platform.git

cd tomato-ai-platform
```

### Step 2: Configure Environment Variables

Create your environment file:

```bash
cp .env.example .env
```

For Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Configure the required credentials in `.env`:

```env
ADMIN_TOKEN=your_secure_admin_token

GROQ_API_KEY=your_groq_api_key

GEMINI_API_KEY=your_gemini_api_key
```

Refer to `.env.example` for additional configuration options.

**API Key Resources**

- Groq: https://console.groq.com/keys
- Gemini: https://aistudio.google.com/apikey

Never commit your `.env` file or actual API credentials to GitHub.

### Step 3: Run with Docker

```bash
docker compose up --build
```

| Service | URL |
|---|---|
| Admin Dashboard | http://localhost:3000 |
| LLM Gateway | http://localhost:8080 |

### Alternative: Run Without Docker

Start PostgreSQL with pgvector and Redis locally, configure the environment variables, and execute:

```bash
npm install
npm start
```

The gateway and admin dashboard will be available on port `8080`.

---

## 🔌 API Usage

### OpenAI-Compatible Chat Completion

**Endpoint**

```http
POST /v1/chat/completions
```

**Example Request**

```bash
curl -X POST http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer YOUR_TEAM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [
      {
        "role": "user",
        "content": "Explain semantic caching."
      }
    ]
  }'
```

### Custom Request Headers

| Header | Purpose |
|---|---|
| `x-tomato-route` | Select a named routing policy |
| `x-tomato-cache: off` | Disable caching for a request |
| `x-tomato-no-fallback: 1` | Disable automatic fallback |
| `x-tomato-session` | Associate requests with a session |

### Prompt Registry

Use registered prompts by including the following object in the request body:

```json
{
  "tomato_prompt": {
    "name": "your_prompt_name",
    "variables": {
      "customer": "Example Customer"
    }
  }
}
```

### MCP Server

```http
POST /mcp
Authorization: Bearer YOUR_ADMIN_TOKEN
```

Available tools:

- `spend_by_team`
- `usage_summary`
- `provider_health`

---

## 🧠 Engineering Concepts Implemented

This project demonstrates practical applications of several backend engineering and AI infrastructure concepts.

| Concept | Implementation |
|---|---|
| API Gateway | Unified interface for multiple LLM providers |
| Circuit Breaker | Prevents repeated calls to failing providers |
| Retry and Backoff | Handles transient provider failures |
| Failover | Redirects requests to alternative providers |
| Semantic Search | Embedding-based similarity matching |
| Rate Limiting | Controls API consumption per team key |
| Budget Management | Tracks token and monetary usage |
| Event-Driven Architecture | Redis Streams for asynchronous tracing |
| Separation of Concerns | Independent gateway, worker and control roles |
| Observability | Centralized request traces and analytics |
| Prompt Engineering | Reusable templates and evaluations |
| AI Safety | PII redaction and content guardrails |
| A/B Testing | Alternative routing configurations |

---

## 📊 Admin Dashboard

The administrative dashboard provides centralized visibility into platform operations.

Key capabilities include:

- Team-level usage monitoring.
- Token consumption tracking.
- Spending and budget analysis.
- Provider health monitoring.
- Request latency and tracing.
- Cache performance monitoring.
- Prompt management.
- Evaluation and shadow reports.

---

## 🧪 Testing & Reliability

### Integration Testing

```bash
npm test
```

The project includes 12 integration tests using a simulated LLM provider.

**Warning:** The test suite drops the public schema of the `tomato_test` PostgreSQL database and flushes Redis database 5. Always use isolated test infrastructure.

### Chaos Testing

Controlled failure simulation can be enabled using:

```env
EVAL_HOOKS=1
```

Example failure simulation header:

```http
X-Tomato-Chaos: fail-provider=groq
```

This allows testing automatic provider fallback under simulated failure conditions.

**Security Warning:** The evaluation team-creation endpoint is unauthenticated when evaluation hooks are enabled. Disable these hooks outside controlled testing environments to prevent unauthorized provider quota consumption.

---

## 📈 Performance Benchmark

The gateway was evaluated using a concurrent streaming load test.

```bash
npm run loadtest
```

### Test Configuration

| Parameter | Configuration |
|---|---|
| Concurrent Streams | 50 |
| Requests per Path | 500 |
| Simulated Provider Delay | 200 ms |
| Machine | 2 vCPU |
| Semantic Cache | Disabled |
| Gateway and Worker | Separate Processes |

### Benchmark Results

| Run | p50 Gateway Overhead | p95 Gateway Overhead | Failures |
|---|---:|---:|---:|
| Run 1 | 27.8 ms | 35.7 ms | 0 |
| Run 2 | 28.1 ms | 43.2 ms | 0 |
| Run 3 | 28.3 ms | 39.6 ms | 0 |

The gateway achieved **p95 overhead below 50 ms across all three benchmark runs**, with zero observed failures under the specified test configuration.

Gateway overhead is measured as the difference between gateway and direct-provider time to first token.

These results use a simulated provider and exclude embedding-call latency. When all roles run in a single process, observed p95 overhead increases to 62–130 ms.

---

## ☁️ Deployment

The platform supports deployment using Render Blueprints.

1. Log in to https://render.com.
2. Create a new Blueprint.
3. Connect the GitHub repository.
4. Configure Groq and Gemini API credentials.
5. Deploy the configured services.
6. Retrieve the admin token from the service's Environment settings.

Free-tier hosting may introduce cold starts, database expiration, non-persistent Redis storage, and reduced performance compared with separately deployed services.

---

## ⚠️ Current Limitations

- Circuit breaker state and latency history are maintained per gateway instance.
- Blocked-topic filtering is keyword-based.
- PII detection is pattern-based and does not cover all sensitive information.
- Model output redaction applies to logs rather than client responses.
- Semantic caching requires Gemini embeddings; otherwise, only exact-match caching is available.
- Semantic cache misses introduce additional embedding latency.
- Model pricing and currency conversion require periodic updates.
- The single-service deployment does not meet the 50 ms p95 overhead target under the documented load test.

---

## 🔮 Future Enhancements

- Distributed circuit breaker state across gateway instances.
- Additional LLM provider integrations.
- Adaptive routing based on latency, quality and cost.
- OpenTelemetry integration.
- Advanced semantic content moderation.
- Improved PII detection using Named Entity Recognition.
- Kubernetes-based horizontal scaling.
- Advanced authentication and role-based access control.
- Automated prompt optimization.
- More comprehensive evaluation datasets.

---

## 🎯 Project Applications

Tomato AI can serve as a foundation for:

- Enterprise AI assistants.
- Customer support automation.
- Multi-provider AI applications.
- RAG-based knowledge assistants.
- AI-powered business workflow automation.
- LLM cost management platforms.
- Centralized AI infrastructure.
- Multi-team GenAI development environments.

---

## 📚 Learning Outcomes

Through this project, I explored the intersection of Generative AI, backend engineering, distributed systems, and AI infrastructure.

The project demonstrates how LLM-powered applications can be designed with reliability, cost efficiency, fault tolerance, security, and observability in mind, rather than focusing only on generating AI responses.

---

## 👩‍💻 Author

**Kajal Kumari Singh**

B.Tech | Electronics and Communication Engineering  
National Institute of Technology, Patna

Interests: Generative AI, Backend Engineering, Machine Learning, System Design and AI Infrastructure.

GitHub: https://github.com/kajal2304069

---

## ⭐ Support

If you find this project useful, consider giving the repository a star.

**Built with a focus on intelligent, reliable, and observable AI infrastructure.**