import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { SearchServiceStatusResponse } from '../types/chat';

interface ContractDocsViewProps {
  status: SearchServiceStatusResponse | null;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={label}
      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
    >
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
          Copied
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          Copy
        </>
      )}
    </button>
  );
}

const CHAT_ENDPOINT_EXAMPLE = `POST /api/chat
Content-Type: application/json

{
  "message": "Compare Node.js 22 native TypeScript vs tsx",
  "history": [],
  "options": {
    "mode": "auto",
    "topic": "general",
    "timeRange": "month"
  }
}

# Direct Dual-Mode Search:
# POST /api/search/direct { "query": "...", "mode": "auto", "topic": "news", "timeRange": "day" }
# Dedicated Live News Feed (3m TTL cache + Google News RSS fallback):
# POST /api/news/live { "query": "", "category": "top", "timeRange": "day", "maxResults": 8 }
# Cortexis GENESIS Brain Module (15-engine orchestration + bound host search/news/football tools):
# POST /api/brain/dispatch { "intent": "...", "mode": "balanced", "includeLiveSearch": true, "verifyIndependently": true }
# POST /api/brain/assistant { "message": "...", "includeLiveSearch": true }`;

const ENV_SNIPPET = `GEMINI_API_KEY="your_gemini_api_key"

# Zero-Key Primary Fallback + Optional Self-Hosted SearXNG:
SEARXNG_URL=""

# Free-Tier Secondary Search Fallbacks:
TAVILY_API_KEY=""
SERPER_API_KEY=""

# Structured Global Football Data Feeds (fallback to web search if unset):
FOOTBALL_DATA_API_KEY=""
API_FOOTBALL_KEY=""`;

export function ContractDocsView({ status }: ContractDocsViewProps) {
  const toolsJson = JSON.stringify(status?.toolDeclarations ?? [], null, 2);
  const systemPrompt = status?.systemPrompt ?? '';

  return (
    <div className="mx-auto w-full max-w-5xl px-6 py-8 space-y-8">
      <div className="pb-6 border-b border-slate-200 dark:border-slate-800">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-white text-balance">
          Unified Web Search &amp; Football API Contract
        </h1>
        <p className="mt-1.5 max-w-2xl text-sm text-slate-600 dark:text-slate-400">
          Function declarations for <code>web_search</code> and specialized football tools, the
          dual-mode system prompt, Express routes, and fallback provider configuration.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">01. Express API Endpoints</h2>
            <CopyButton text={CHAT_ENDPOINT_EXAMPLE} label="Copy API request" />
          </div>
          <pre className="apex-glass-card overflow-x-auto rounded-xl border border-slate-200 bg-slate-950/90 p-4 font-mono text-xs leading-relaxed text-slate-100 dark:border-slate-800">
            {CHAT_ENDPOINT_EXAMPLE}
          </pre>
        </section>

        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">02. Environment Variables</h2>
            <CopyButton text={ENV_SNIPPET} label="Copy environment config" />
          </div>
          <pre className="apex-glass-card overflow-x-auto rounded-xl border border-slate-200 bg-slate-950/90 p-4 font-mono text-xs leading-relaxed text-slate-100 dark:border-slate-800">
            {ENV_SNIPPET}
          </pre>
        </section>
      </div>

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">
              03. Unified Tool Declarations
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              <code>web_search</code>, <code>get_football_match_data</code>,{' '}
              <code>search_football_intel</code>, and <code>generate_accumulator_slip</code>.
            </p>
          </div>
          <CopyButton text={toolsJson} label="Copy tool declarations" />
        </div>
        <pre className="overflow-x-auto rounded-xl border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
          {toolsJson}
        </pre>
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              04. Dual-Mode System Prompt
            </h2>
            <p className="text-xs text-slate-500">
              Routes general queries to direct cited answers and football queries to 6-dimension
              mismatch and multi-market analysis.
            </p>
          </div>
          <CopyButton text={systemPrompt} label="Copy system prompt" />
        </div>
        <pre className="overflow-x-auto whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
          {systemPrompt}
        </pre>
      </section>
    </div>
  );
}
