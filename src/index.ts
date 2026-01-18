import { WorkflowEntrypoint, WorkflowEvent, WorkflowStep } from 'cloudflare:workers';

// Types
export interface Env {
  DB: D1Database;
  AI: Ai;
  VECTORIZE: VectorizeIndex;
  FEEDBACK_WORKFLOW: Workflow;
}

export interface FeedbackInput {
  id: string;
  source: string;
  content: string;
  author?: string;
}

interface AnalysisResult {
  sentiment: 'positive' | 'negative' | 'neutral';
  sentiment_score: number;
  urgency: 'low' | 'medium' | 'high' | 'critical';
  themes: string[];
  summary: string;
}

// ============================================
// WORKFLOW: Feedback Processing Pipeline
// ============================================
export class FeedbackWorkflow extends WorkflowEntrypoint<Env, FeedbackInput> {
  async run(event: WorkflowEvent<FeedbackInput>, step: WorkflowStep) {
    const { id, source, content, author } = event.payload;

    // Step 1: Store raw feedback in D1
    await step.do('store-feedback', async () => {
      await this.env.DB.prepare(
        `INSERT INTO feedback (id, source, content, author, status, workflow_id) 
         VALUES (?, ?, ?, ?, 'processing', ?)`
      ).bind(id, source, content, author || 'anonymous', event.instanceId).run();
      
      return { stored: true };
    });

    // Step 2: Analyze with Workers AI
    const analysis = await step.do('analyze-feedback', async () => {
      const prompt = `Analyze this product feedback and respond in JSON format only:

Feedback: "${content}"
Source: ${source}

Respond with this exact JSON structure (no markdown, no explanation):
{
  "sentiment": "positive" | "negative" | "neutral",
  "sentiment_score": 0.0-1.0,
  "urgency": "low" | "medium" | "high" | "critical",
  "themes": ["theme1", "theme2"],
  "summary": "one sentence summary"
}

Guidelines:
- sentiment_score: 0=very negative, 0.5=neutral, 1=very positive
- urgency: critical=production down/losing money, high=blocking work/very frustrated, medium=annoying but working around it, low=suggestion/nice to have
- themes: extract 1-3 specific themes like: "API-performance", "D1-migrations", "billing-confusion", "docs-outdated", "Workers-AI-models", "dashboard-UX", "support-response", "cold-starts"
- summary: Be specific! Include the actual problem or praise. Bad: "User has performance issues". Good: "API latency increased from 50ms to 200ms after recent update"`;

      const response = await this.env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
        messages: [
          { role: 'system', content: 'You are a product feedback analyst. Respond only with valid JSON.' },
          { role: 'user', content: prompt }
        ],
        max_tokens: 300
      });

      // Parse AI response
      const text = (response as { response?: string }).response || '';
      try {
        // Extract JSON from response (handle potential markdown wrapping)
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          return JSON.parse(jsonMatch[0]) as AnalysisResult;
        }
      } catch (e) {
        console.error('Failed to parse AI response:', text);
      }

      // Fallback if parsing fails
      return {
        sentiment: 'neutral' as const,
        sentiment_score: 0.5,
        urgency: 'medium' as const,
        themes: ['uncategorized'],
        summary: content.slice(0, 100)
      };
    });

    // Step 3: Generate embedding and store in Vectorize for semantic search
    await step.do('generate-embedding', async () => {
      // Generate embedding using Workers AI
      const embeddingResponse: { data: number[][] } = await this.env.AI.run('@cf/baai/bge-base-en-v1.5', {
        text: [content]  // Must be an array
      });

      console.log('Embedding response:', JSON.stringify(embeddingResponse).slice(0, 200));

      if (!embeddingResponse.data || !embeddingResponse.data[0]) {
        console.error('No embedding data returned');
        return { embedded: false, error: 'No embedding data' };
      }

      const embedding = embeddingResponse.data[0];
      console.log('Embedding length:', embedding.length);

      // Store in Vectorize with metadata
      await this.env.VECTORIZE.upsert([{
        id: id,
        values: embedding,
        metadata: {
          source: source,
          sentiment: analysis.sentiment,
          urgency: analysis.urgency,
          themes: analysis.themes.join(','),
          summary: analysis.summary || '',
          content_preview: content.slice(0, 100)
        }
      }]);

      console.log('Vector upserted for id:', id);
      return { embedded: true };
    });

    // Step 4: Update database with enriched data
    await step.do('save-analysis', async () => {
      await this.env.DB.prepare(
        `UPDATE feedback 
         SET sentiment = ?, sentiment_score = ?, urgency = ?, themes = ?, summary = ?, 
             processed_at = datetime('now'), status = 'completed'
         WHERE id = ?`
      ).bind(
        analysis.sentiment,
        analysis.sentiment_score,
        analysis.urgency,
        JSON.stringify(analysis.themes),
        analysis.summary,
        id
      ).run();
      
      return { saved: true };
    });

    // Step 5: Generate alert for high-urgency items
    const alert = await step.do('check-alerts', async () => {
      if (analysis.urgency === 'critical' || analysis.urgency === 'high') {
        console.log(`🚨 HIGH PRIORITY FEEDBACK [${analysis.urgency.toUpperCase()}]`);
        console.log(`Source: ${source}`);
        console.log(`Summary: ${analysis.summary}`);
        console.log(`Themes: ${analysis.themes.join(', ')}`);
        
        return { 
          alerted: true, 
          urgency: analysis.urgency,
          message: `Alert triggered for ${analysis.urgency} urgency feedback from ${source}`
        };
      }
      return { alerted: false };
    });

    return {
      id,
      analysis,
      alert
    };
  }
}

// ============================================
// WORKER: HTTP API Endpoints
// ============================================
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // POST /api/feedback - Submit new feedback
      if (path === '/api/feedback' && request.method === 'POST') {
        const body = await request.json() as { source?: string; content?: string; author?: string };
        
        if (!body.content || !body.source) {
          return Response.json(
            { error: 'Missing required fields: content, source' },
            { status: 400, headers: corsHeaders }
          );
        }

        const id = crypto.randomUUID();
        const instance = await env.FEEDBACK_WORKFLOW.create({
          id,
          params: {
            id,
            source: body.source,
            content: body.content,
            author: body.author
          }
        });

        return Response.json(
          { 
            success: true, 
            id, 
            workflowId: instance.id,
            message: 'Feedback submitted and processing started'
          },
          { headers: corsHeaders }
        );
      }

      // GET /api/feedback - List all feedback
      if (path === '/api/feedback' && request.method === 'GET') {
        const status = url.searchParams.get('status');
        const sentiment = url.searchParams.get('sentiment');
        const urgency = url.searchParams.get('urgency');
        const source = url.searchParams.get('source');
        const limit = parseInt(url.searchParams.get('limit') || '50');

        let query = 'SELECT * FROM feedback WHERE 1=1';
        const params: string[] = [];

        if (status) {
          query += ' AND status = ?';
          params.push(status);
        }
        if (sentiment) {
          query += ' AND sentiment = ?';
          params.push(sentiment);
        }
        if (urgency) {
          query += ' AND urgency = ?';
          params.push(urgency);
        }
        if (source) {
          query += ' AND source = ?';
          params.push(source);
        }

        query += ' ORDER BY created_at DESC LIMIT ?';
        params.push(limit.toString());

        const result = await env.DB.prepare(query).bind(...params).all();
        
        return Response.json(
          { feedback: result.results },
          { headers: corsHeaders }
        );
      }

      // GET /api/feedback/:id - Get single feedback
      if (path.match(/^\/api\/feedback\/[^/]+$/) && request.method === 'GET' && !path.includes('similar')) {
        const id = path.split('/')[3];
        const result = await env.DB.prepare(
          'SELECT * FROM feedback WHERE id = ?'
        ).bind(id).first();

        if (!result) {
          return Response.json(
            { error: 'Feedback not found' },
            { status: 404, headers: corsHeaders }
          );
        }

        return Response.json(result, { headers: corsHeaders });
      }

      // GET /api/similar/:id - Find semantically similar feedback
      if (path.match(/^\/api\/similar\/[^/]+$/) && request.method === 'GET') {
        const id = path.split('/')[3];
        const limit = parseInt(url.searchParams.get('limit') || '5');

        // Get the original feedback
        const original = await env.DB.prepare(
          'SELECT * FROM feedback WHERE id = ?'
        ).bind(id).first() as { content: string; id: string } | null;

        if (!original) {
          return Response.json(
            { error: 'Feedback not found' },
            { status: 404, headers: corsHeaders }
          );
        }

        // Generate embedding for the query
        const embeddingResponse: { data: number[][] } = await env.AI.run('@cf/baai/bge-base-en-v1.5', {
          text: [original.content]
        });

        const queryVector = embeddingResponse.data[0];

        // Query Vectorize for similar items
        const similarResults = await env.VECTORIZE.query(queryVector, {
          topK: limit + 1, // +1 because it will include itself
          returnMetadata: 'all'
        });

        // Filter out the original and get full details from D1
        const similarIds = similarResults.matches
          .filter(m => m.id !== id)
          .slice(0, limit)
          .map(m => m.id);

        if (similarIds.length === 0) {
          return Response.json({
            original: original,
            similar: [],
            message: 'No similar feedback found'
          }, { headers: corsHeaders });
        }

        // Get full feedback details from D1
        const placeholders = similarIds.map(() => '?').join(',');
        const similarFeedback = await env.DB.prepare(
          `SELECT * FROM feedback WHERE id IN (${placeholders})`
        ).bind(...similarIds).all();

        // Add similarity scores
        const resultsWithScores = similarFeedback.results.map(fb => {
          const match = similarResults.matches.find(m => m.id === (fb as { id: string }).id);
          return {
            ...fb,
            similarity_score: match?.score || 0
          };
        }).sort((a, b) => b.similarity_score - a.similarity_score);

        return Response.json({
          original: original,
          similar: resultsWithScores,
          count: resultsWithScores.length
        }, { headers: corsHeaders });
      }

      // POST /api/search - Semantic search across all feedback
      if (path === '/api/search' && request.method === 'POST') {
        const body = await request.json() as { query?: string; limit?: number };
        
        if (!body.query) {
          return Response.json(
            { error: 'Missing required field: query' },
            { status: 400, headers: corsHeaders }
          );
        }

        const limit = body.limit || 10;

        // Generate embedding for the search query
        const embeddingResponse: { data: number[][] } = await env.AI.run('@cf/baai/bge-base-en-v1.5', {
          text: [body.query]
        });

        const queryVector = embeddingResponse.data[0];

        // Query Vectorize
        const searchResults = await env.VECTORIZE.query(queryVector, {
          topK: limit,
          returnMetadata: 'all'
        });

        if (searchResults.matches.length === 0) {
          return Response.json({
            query: body.query,
            results: [],
            message: 'No matching feedback found'
          }, { headers: corsHeaders });
        }

        // Get full feedback details from D1
        const ids = searchResults.matches.map(m => m.id);
        const placeholders = ids.map(() => '?').join(',');
        const feedback = await env.DB.prepare(
          `SELECT * FROM feedback WHERE id IN (${placeholders})`
        ).bind(...ids).all();

        // Add similarity scores and sort
        const resultsWithScores = feedback.results.map(fb => {
          const match = searchResults.matches.find(m => m.id === (fb as { id: string }).id);
          return {
            ...fb,
            similarity_score: match?.score || 0
          };
        }).sort((a, b) => b.similarity_score - a.similarity_score);

        return Response.json({
          query: body.query,
          results: resultsWithScores,
          count: resultsWithScores.length
        }, { headers: corsHeaders });
      }

      // GET /api/stats - Dashboard statistics
      if (path === '/api/stats' && request.method === 'GET') {
        const [
          totalResult,
          sentimentResult,
          urgencyResult,
          sourceResult,
          recentResult
        ] = await Promise.all([
          env.DB.prepare('SELECT COUNT(*) as total FROM feedback').first(),
          env.DB.prepare(`
            SELECT sentiment, COUNT(*) as count 
            FROM feedback 
            WHERE sentiment IS NOT NULL 
            GROUP BY sentiment
          `).all(),
          env.DB.prepare(`
            SELECT urgency, COUNT(*) as count 
            FROM feedback 
            WHERE urgency IS NOT NULL 
            GROUP BY urgency
          `).all(),
          env.DB.prepare(`
            SELECT source, COUNT(*) as count 
            FROM feedback 
            GROUP BY source
          `).all(),
          env.DB.prepare(`
            SELECT * FROM feedback 
            WHERE urgency IN ('high', 'critical') 
            ORDER BY created_at DESC 
            LIMIT 5
          `).all()
        ]);

        return Response.json({
          total: (totalResult as { total: number })?.total || 0,
          bySentiment: sentimentResult.results,
          byUrgency: urgencyResult.results,
          bySource: sourceResult.results,
          recentHighPriority: recentResult.results
        }, { headers: corsHeaders });
      }

      // GET /api/digest - Generate AI summary of recent feedback
      if (path === '/api/digest' && request.method === 'GET') {
        // Get critical/high urgency first, then recent
        const feedback = await env.DB.prepare(`
          SELECT content, sentiment, urgency, themes, source, summary
          FROM feedback 
          WHERE status = 'completed' 
          ORDER BY 
            CASE urgency 
              WHEN 'critical' THEN 1 
              WHEN 'high' THEN 2 
              WHEN 'medium' THEN 3 
              ELSE 4 
            END,
            created_at DESC 
          LIMIT 12
        `).all();

        if (feedback.results.length === 0) {
          return Response.json(
            { digest: 'No processed feedback available yet.' },
            { headers: corsHeaders }
          );
        }

        const feedbackSummary = feedback.results.map((f: Record<string, unknown>, i: number) => 
          `FEEDBACK #${i + 1}:\n- Source: ${f.source}\n- Urgency: ${f.urgency?.toString().toUpperCase()}\n- Sentiment: ${f.sentiment}\n- Exact quote: "${(f.content as string)?.slice(0, 200)}"\n- Themes: ${f.themes}`
        ).join('\n\n');

        const response = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
          messages: [{
            role: 'system',
            content: 'You are a product manager writing a weekly feedback report. You MUST quote exact words from the feedback provided. Never make up generic statements. Be specific and cite sources.'
          }, {
            role: 'user',
            content: `Here are ${feedback.results.length} prioritized customer feedback items (sorted by urgency):\n\n${feedbackSummary}\n\n---\nWrite a brief report with these EXACT sections:\n\n🚨 FIRES TO PUT OUT (critical/high urgency):\n- List each critical issue with EXACT quote from customer\n- Include which source (github/discord/support/etc)\n\n📈 PATTERNS I'M SEEING:\n- What themes appear multiple times? Be specific.\n\n💡 WINS TO CELEBRATE:\n- Any positive feedback? Quote them!\n\n✅ MY TOP 3 ACTIONS FOR THIS WEEK:\n- Specific, actionable items based on the feedback above\n\nKEEP IT SHORT. Use bullet points. Quote customers directly using "...".`
          }],
          max_tokens: 800
        });

        return Response.json({
          digest: (response as { response?: string }).response,
          feedbackCount: feedback.results.length,
          note: 'Showing top 12 feedback items prioritized by urgency'
        }, { headers: corsHeaders });
      }

      // POST /api/seed - Seed mock data for testing
      if (path === '/api/seed' && request.method === 'POST') {
        const mockFeedback = [
          { source: 'github', content: 'The API response times have gotten much slower after the last update. P95 latency went from 50ms to 200ms.', author: 'dev_user_1' },
          { source: 'discord', content: 'Love the new dashboard! The analytics are super helpful for understanding my traffic patterns.', author: 'community_member' },
          { source: 'support', content: 'URGENT: Our production site is down. Getting 502 errors on all requests. Please help ASAP!', author: 'enterprise_customer' },
          { source: 'twitter', content: 'Just tried @cloudflare workers for the first time. Mind blown by how easy it was to deploy! 🚀', author: '@happy_dev' },
          { source: 'github', content: 'Documentation for D1 migrations is confusing. Spent 2 hours figuring out the wrangler commands.', author: 'new_user' },
          { source: 'support', content: 'Billing question: why was I charged twice this month? Need clarification on the invoice.', author: 'paying_customer' },
          { source: 'discord', content: 'Would be great if Workers AI supported more vision models. Current selection is limited.', author: 'ai_enthusiast' },
          { source: 'email', content: 'Your product has transformed how we handle edge computing. Renewed for another year!', author: 'enterprise_lead' },
          { source: 'github', content: 'Bug report: Workflows sometimes timeout without clear error messages. Hard to debug.', author: 'workflow_user' },
          { source: 'twitter', content: 'Confused about the difference between Workers and Pages. Documentation could be clearer.', author: '@newbie_dev' }
        ];

        const results = [];
        for (const feedback of mockFeedback) {
          const id = crypto.randomUUID();
          try {
            const instance = await env.FEEDBACK_WORKFLOW.create({
              id,
              params: { id, ...feedback }
            });
            results.push({ id, workflowId: instance.id, status: 'started' });
          } catch (e) {
            results.push({ id, error: String(e) });
          }
        }

        return Response.json({
          message: `Seeded ${mockFeedback.length} feedback items`,
          results
        }, { headers: corsHeaders });
      }

      // Serve dashboard HTML for root path
      if (path === '/' || path === '/dashboard') {
        return new Response(getDashboardHTML(), {
          headers: { 'Content-Type': 'text/html', ...corsHeaders }
        });
      }

      return Response.json(
        { error: 'Not found', availableEndpoints: [
          'GET /',
          'POST /api/feedback',
          'GET /api/feedback',
          'GET /api/feedback/:id',
          'GET /api/similar/:id',
          'POST /api/search',
          'GET /api/stats',
          'GET /api/digest',
          'POST /api/seed'
        ]},
        { status: 404, headers: corsHeaders }
      );

    } catch (error) {
      console.error('Error:', error);
      return Response.json(
        { error: 'Internal server error', details: String(error) },
        { status: 500, headers: corsHeaders }
      );
    }
  }
};

// ============================================
// DASHBOARD HTML
// ============================================
function getDashboardHTML(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Feedback Orchestrator | Cloudflare</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-gray-900 text-gray-100 min-h-screen">
  <div class="container mx-auto px-4 py-8 max-w-7xl">
    <!-- Header -->
    <header class="mb-8">
      <div class="flex items-center justify-between">
        <div>
          <h1 class="text-3xl font-bold text-orange-500">📊 Feedback Orchestrator</h1>
          <p class="text-gray-400 mt-1">AI-powered feedback analysis with semantic search</p>
        </div>
        <div class="flex gap-3">
          <button onclick="seedData()" class="px-4 py-2 bg-purple-600 hover:bg-purple-700 rounded-lg font-medium transition">
            🌱 Seed Mock Data
          </button>
          <button onclick="refreshAll()" class="px-4 py-2 bg-orange-600 hover:bg-orange-700 rounded-lg font-medium transition">
            🔄 Refresh
          </button>
        </div>
      </div>
    </header>

    <!-- Stats Cards -->
    <div id="stats-cards" class="grid grid-cols-1 md:grid-cols-4 gap-4 mb-8">
      <div class="bg-gray-800 rounded-xl p-6 border border-gray-700">
        <div class="text-gray-400 text-sm">Total Feedback</div>
        <div id="stat-total" class="text-3xl font-bold text-white mt-1">-</div>
      </div>
      <div class="bg-gray-800 rounded-xl p-6 border border-gray-700">
        <div class="text-gray-400 text-sm">Positive</div>
        <div id="stat-positive" class="text-3xl font-bold text-green-400 mt-1">-</div>
      </div>
      <div class="bg-gray-800 rounded-xl p-6 border border-gray-700">
        <div class="text-gray-400 text-sm">Negative</div>
        <div id="stat-negative" class="text-3xl font-bold text-red-400 mt-1">-</div>
      </div>
      <div class="bg-gray-800 rounded-xl p-6 border border-gray-700">
        <div class="text-gray-400 text-sm">High Priority</div>
        <div id="stat-urgent" class="text-3xl font-bold text-yellow-400 mt-1">-</div>
      </div>
    </div>

    <!-- Semantic Search Section -->
    <div class="mb-6 bg-gradient-to-r from-purple-900/50 to-blue-900/50 rounded-xl p-6 border border-purple-700">
      <h2 class="text-xl font-semibold mb-4">🔍 Semantic Search <span class="text-sm font-normal text-purple-400">(powered by Vectorize)</span></h2>
      <div class="flex gap-3">
        <input type="text" id="search-query" placeholder="Search feedback semantically... (e.g., 'performance issues', 'billing problems')"
          class="flex-1 bg-gray-800 border border-gray-600 rounded-lg px-4 py-2 text-white placeholder-gray-500">
        <button onclick="semanticSearch()" class="px-6 py-2 bg-purple-600 hover:bg-purple-700 rounded-lg font-medium transition">
          Search
        </button>
      </div>
      <div id="search-results" class="mt-4 hidden">
        <h3 class="text-sm text-gray-400 mb-2">Search Results:</h3>
        <div id="search-results-list" class="space-y-2"></div>
      </div>
    </div>

    <!-- Main Content Grid -->
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <!-- Submit Feedback -->
      <div class="bg-gray-800 rounded-xl p-6 border border-gray-700">
        <h2 class="text-xl font-semibold mb-4">➕ Submit Feedback</h2>
        <form id="feedback-form" class="space-y-4">
          <div>
            <label class="block text-sm text-gray-400 mb-1">Source</label>
            <select id="source" class="w-full bg-gray-700 border border-gray-600 rounded-lg px-3 py-2 text-white">
              <option value="github">GitHub</option>
              <option value="discord">Discord</option>
              <option value="twitter">Twitter/X</option>
              <option value="support">Support Ticket</option>
              <option value="email">Email</option>
            </select>
          </div>
          <div>
            <label class="block text-sm text-gray-400 mb-1">Author (optional)</label>
            <input type="text" id="author" placeholder="username" 
              class="w-full bg-gray-700 border border-gray-600 rounded-lg px-3 py-2 text-white">
          </div>
          <div>
            <label class="block text-sm text-gray-400 mb-1">Feedback Content</label>
            <textarea id="content" rows="4" placeholder="Enter feedback..."
              class="w-full bg-gray-700 border border-gray-600 rounded-lg px-3 py-2 text-white"></textarea>
          </div>
          <button type="submit" 
            class="w-full bg-orange-600 hover:bg-orange-700 py-2 rounded-lg font-medium transition">
            Submit & Analyze
          </button>
        </form>
        <div id="submit-result" class="mt-4 text-sm"></div>
      </div>

      <!-- Recent Feedback -->
      <div class="lg:col-span-2 bg-gray-800 rounded-xl p-6 border border-gray-700">
        <div class="flex justify-between items-center mb-4">
          <h2 class="text-xl font-semibold">📋 Recent Feedback</h2>
          <select id="filter-urgency" onchange="loadFeedback()" 
            class="bg-gray-700 border border-gray-600 rounded-lg px-3 py-1 text-sm">
            <option value="">All Urgency</option>
            <option value="critical">🔴 Critical</option>
            <option value="high">🟠 High</option>
            <option value="medium">🟡 Medium</option>
            <option value="low">🟢 Low</option>
          </select>
        </div>
        <div id="feedback-list" class="space-y-3 max-h-96 overflow-y-auto">
          <p class="text-gray-500">Loading...</p>
        </div>
      </div>
    </div>

    <!-- Similar Feedback Modal -->
    <div id="similar-modal" class="fixed inset-0 bg-black/70 hidden items-center justify-center z-50">
      <div class="bg-gray-800 rounded-xl p-6 max-w-2xl w-full mx-4 max-h-[80vh] overflow-y-auto border border-gray-700">
        <div class="flex justify-between items-center mb-4">
          <h3 class="text-xl font-semibold">🔗 Similar Feedback</h3>
          <button onclick="closeSimilarModal()" class="text-gray-400 hover:text-white text-2xl">&times;</button>
        </div>
        <div id="similar-original" class="mb-4 p-4 bg-gray-700/50 rounded-lg border border-orange-500/50">
          <div class="text-xs text-orange-400 mb-1">Original Feedback:</div>
          <div id="similar-original-content"></div>
        </div>
        <div class="text-sm text-gray-400 mb-2">Semantically Similar:</div>
        <div id="similar-list" class="space-y-3"></div>
      </div>
    </div>

    <!-- AI Digest Section -->
    <div class="mt-6 bg-gray-800 rounded-xl p-6 border border-gray-700">
      <div class="flex justify-between items-center mb-4">
        <h2 class="text-xl font-semibold">🤖 AI Digest</h2>
        <button onclick="loadDigest()" class="px-3 py-1 bg-blue-600 hover:bg-blue-700 rounded-lg text-sm transition">
          Generate Summary
        </button>
      </div>
      <div id="digest-content" class="text-gray-300 whitespace-pre-wrap">
        Click "Generate Summary" to get AI-powered insights from your recent feedback.
      </div>
    </div>

    <!-- Architecture Info -->
    <div class="mt-6 bg-gray-800/50 rounded-xl p-6 border border-gray-700">
      <h2 class="text-xl font-semibold mb-3">🏗️ Architecture</h2>
      <div class="flex flex-wrap gap-3">
        <span class="px-3 py-1 bg-orange-600/20 text-orange-400 rounded-full text-sm">Workers (API)</span>
        <span class="px-3 py-1 bg-purple-600/20 text-purple-400 rounded-full text-sm">Workflows (Pipeline)</span>
        <span class="px-3 py-1 bg-blue-600/20 text-blue-400 rounded-full text-sm">D1 (Database)</span>
        <span class="px-3 py-1 bg-green-600/20 text-green-400 rounded-full text-sm">Workers AI (Analysis)</span>
        <span class="px-3 py-1 bg-pink-600/20 text-pink-400 rounded-full text-sm">Vectorize (Semantic Search)</span>
      </div>
      <p class="text-gray-400 text-sm mt-3">
        Each feedback submission triggers a durable Workflow that stores → analyzes → generates embeddings → enriches → alerts.
        Vectorize enables semantic similarity search to find related feedback using AI embeddings.
      </p>
    </div>
  </div>

  <script>
    const API_BASE = '';
    
    // Load stats
    async function loadStats() {
      try {
        const res = await fetch(API_BASE + '/api/stats');
        const data = await res.json();
        
        document.getElementById('stat-total').textContent = data.total || 0;
        
        const pos = data.bySentiment?.find(s => s.sentiment === 'positive')?.count || 0;
        const neg = data.bySentiment?.find(s => s.sentiment === 'negative')?.count || 0;
        document.getElementById('stat-positive').textContent = pos;
        document.getElementById('stat-negative').textContent = neg;
        
        const high = (data.byUrgency?.find(u => u.urgency === 'high')?.count || 0) +
                     (data.byUrgency?.find(u => u.urgency === 'critical')?.count || 0);
        document.getElementById('stat-urgent').textContent = high;
      } catch (e) {
        console.error('Failed to load stats:', e);
      }
    }

    // Semantic search
    async function semanticSearch() {
      const query = document.getElementById('search-query').value.trim();
      if (!query) return;

      const resultsDiv = document.getElementById('search-results');
      const listDiv = document.getElementById('search-results-list');
      resultsDiv.classList.remove('hidden');
      listDiv.innerHTML = '<p class="text-gray-500">Searching...</p>';

      try {
        const res = await fetch(API_BASE + '/api/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, limit: 5 })
        });
        const data = await res.json();

        if (!data.results?.length) {
          listDiv.innerHTML = '<p class="text-gray-500">No matching feedback found.</p>';
          return;
        }

        listDiv.innerHTML = data.results.map(f => \`
          <div class="bg-gray-800 rounded-lg p-3 border border-gray-700">
            <div class="flex justify-between items-start mb-1">
              <div class="flex items-center gap-2">
                <span class="text-xs px-2 py-0.5 bg-gray-600 rounded">\${f.source}</span>
                <span class="text-xs text-purple-400">\${(f.similarity_score * 100).toFixed(1)}% match</span>
              </div>
            </div>
            <p class="text-sm text-gray-300">\${f.content?.slice(0, 150)}...</p>
            \${f.summary ? \`<p class="text-xs text-blue-400 mt-1">💡 \${f.summary}</p>\` : ''}
          </div>
        \`).join('');
      } catch (e) {
        listDiv.innerHTML = '<p class="text-red-400">Search failed: ' + e.message + '</p>';
      }
    }

    // Find similar feedback
    async function findSimilar(id) {
      const modal = document.getElementById('similar-modal');
      const originalDiv = document.getElementById('similar-original-content');
      const listDiv = document.getElementById('similar-list');
      
      modal.classList.remove('hidden');
      modal.classList.add('flex');
      originalDiv.innerHTML = 'Loading...';
      listDiv.innerHTML = '<p class="text-gray-500">Finding similar feedback...</p>';

      try {
        const res = await fetch(API_BASE + '/api/similar/' + id);
        const data = await res.json();

        originalDiv.innerHTML = \`
          <p class="text-gray-300">\${data.original.content}</p>
          <div class="flex gap-2 mt-2">
            <span class="text-xs px-2 py-0.5 bg-gray-600 rounded">\${data.original.source}</span>
            \${data.original.sentiment ? \`<span class="text-xs px-2 py-0.5 bg-gray-600 rounded">\${data.original.sentiment}</span>\` : ''}
          </div>
        \`;

        if (!data.similar?.length) {
          listDiv.innerHTML = '<p class="text-gray-500">No similar feedback found.</p>';
          return;
        }

        listDiv.innerHTML = data.similar.map(f => \`
          <div class="bg-gray-700/50 rounded-lg p-3 border border-gray-600">
            <div class="flex justify-between items-start mb-1">
              <div class="flex items-center gap-2">
                <span class="text-xs px-2 py-0.5 bg-gray-600 rounded">\${f.source}</span>
                <span class="text-xs px-2 py-0.5 bg-purple-600 rounded">\${(f.similarity_score * 100).toFixed(1)}% similar</span>
              </div>
            </div>
            <p class="text-sm text-gray-300">\${f.content?.slice(0, 200)}...</p>
            \${f.summary ? \`<p class="text-xs text-blue-400 mt-1">💡 \${f.summary}</p>\` : ''}
          </div>
        \`).join('');
      } catch (e) {
        listDiv.innerHTML = '<p class="text-red-400">Failed: ' + e.message + '</p>';
      }
    }

    function closeSimilarModal() {
      const modal = document.getElementById('similar-modal');
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }

    // Load feedback list
    async function loadFeedback() {
      const urgency = document.getElementById('filter-urgency').value;
      const url = urgency ? API_BASE + '/api/feedback?urgency=' + urgency : API_BASE + '/api/feedback';
      
      try {
        const res = await fetch(url);
        const data = await res.json();
        const container = document.getElementById('feedback-list');
        
        if (!data.feedback?.length) {
          container.innerHTML = '<p class="text-gray-500">No feedback yet. Submit some or click "Seed Mock Data"!</p>';
          return;
        }
        
        container.innerHTML = data.feedback.map(f => {
          const urgencyColors = {
            critical: 'bg-red-600',
            high: 'bg-orange-500',
            medium: 'bg-yellow-500',
            low: 'bg-green-500'
          };
          const sentimentEmoji = {
            positive: '😊',
            negative: '😞',
            neutral: '😐'
          };
          
          return \`
            <div class="bg-gray-700/50 rounded-lg p-4 border border-gray-600">
              <div class="flex justify-between items-start mb-2">
                <div class="flex items-center gap-2">
                  <span class="text-xs px-2 py-0.5 bg-gray-600 rounded">\${f.source}</span>
                  \${f.urgency ? \`<span class="text-xs px-2 py-0.5 \${urgencyColors[f.urgency] || 'bg-gray-500'} rounded">\${f.urgency}</span>\` : ''}
                  \${f.sentiment ? \`<span>\${sentimentEmoji[f.sentiment] || '❓'}</span>\` : ''}
                </div>
                <div class="flex items-center gap-2">
                  <button onclick="findSimilar('\${f.id}')" class="text-xs px-2 py-1 bg-purple-600/50 hover:bg-purple-600 rounded transition" title="Find similar feedback">
                    🔗 Similar
                  </button>
                  <span class="text-xs text-gray-500">\${f.status}</span>
                </div>
              </div>
              <p class="text-sm text-gray-300 mb-2">\${f.content?.slice(0, 200)}\${f.content?.length > 200 ? '...' : ''}</p>
              \${f.summary ? \`<p class="text-xs text-blue-400 italic">💡 \${f.summary}</p>\` : ''}
              \${f.themes ? \`<div class="flex gap-1 mt-2">\${JSON.parse(f.themes).map(t => \`<span class="text-xs px-2 py-0.5 bg-gray-600 rounded">\${t}</span>\`).join('')}</div>\` : ''}
            </div>
          \`;
        }).join('');
      } catch (e) {
        console.error('Failed to load feedback:', e);
      }
    }

    // Load AI digest
    async function loadDigest() {
      const container = document.getElementById('digest-content');
      container.innerHTML = '<p class="text-gray-500">Generating AI summary...</p>';
      
      try {
        const res = await fetch(API_BASE + '/api/digest');
        const data = await res.json();
        container.textContent = data.digest || 'No digest available.';
      } catch (e) {
        container.textContent = 'Failed to generate digest: ' + e.message;
      }
    }

    // Submit feedback
    document.getElementById('feedback-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const result = document.getElementById('submit-result');
      result.innerHTML = '<span class="text-yellow-400">Submitting...</span>';
      
      try {
        const res = await fetch(API_BASE + '/api/feedback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: document.getElementById('source').value,
            author: document.getElementById('author').value,
            content: document.getElementById('content').value
          })
        });
        const data = await res.json();
        
        if (data.success) {
          result.innerHTML = '<span class="text-green-400">✓ Submitted! Processing...</span>';
          document.getElementById('content').value = '';
          setTimeout(refreshAll, 2000);
        } else {
          result.innerHTML = '<span class="text-red-400">Error: ' + data.error + '</span>';
        }
      } catch (e) {
        result.innerHTML = '<span class="text-red-400">Failed: ' + e.message + '</span>';
      }
    });

    // Seed mock data
    async function seedData() {
      try {
        const res = await fetch(API_BASE + '/api/seed', { method: 'POST' });
        const data = await res.json();
        alert(data.message);
        setTimeout(refreshAll, 3000);
      } catch (e) {
        alert('Failed to seed: ' + e.message);
      }
    }

    // Refresh all data
    function refreshAll() {
      loadStats();
      loadFeedback();
    }

    // Handle Enter key in search
    document.getElementById('search-query').addEventListener('keypress', (e) => {
      if (e.key === 'Enter') semanticSearch();
    });

    // Initial load
    refreshAll();
    // Auto-refresh every 10 seconds
    setInterval(refreshAll, 10000);
  </script>
</body>
</html>`;
}
