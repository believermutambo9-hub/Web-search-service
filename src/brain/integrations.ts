import type {
  ActionToolDefinition,
  CapabilityDescriptor,
  IntegrationConnectorDescriptor,
} from './types.ts';

export interface ExternalIntegrationPlugin {
  descriptor: () => IntegrationConnectorDescriptor;
  executeAction: (input: {
    action: string;
    params: Record<string, unknown>;
    permissions: Set<string>;
    oauthToken?: string;
  }) => Promise<{
    status: 'executed' | 'missing_integration' | 'permission_denied' | 'failed';
    summary: string;
    data?: Record<string, unknown>;
    missingRequirement?: string;
  }>;
}

function buildBuiltinConnectors(): ExternalIntegrationPlugin[] {
  return [
    {
      descriptor: () => {
        const configured = Boolean(process.env.YOUTUBE_API_KEY?.trim());
        return {
          id: 'youtube',
          name: 'YouTube Data API',
          category: 'media',
          description:
            'Search public YouTube videos, channels, and metadata when YOUTUBE_API_KEY is configured.',
          configured,
          requiredEnvOrOAuth: ['YOUTUBE_API_KEY'],
          requiredPermissions: ['network:search'],
          supportedActions: ['search_videos', 'video_metadata'],
          missingRequirementNote: configured
            ? undefined
            : 'Requires server-side YOUTUBE_API_KEY in Settings > Secrets to query YouTube.',
        };
      },
      executeAction: async ({ action, params, permissions }) => {
        const apiKey = process.env.YOUTUBE_API_KEY?.trim();
        if (!permissions.has('*') && !permissions.has('network:search')) {
          return {
            status: 'permission_denied',
            summary: 'Permission "network:search" is required to query YouTube.',
            missingRequirement: 'Permission scope network:search',
          };
        }
        if (!apiKey) {
          return {
            status: 'missing_integration',
            summary:
              'YouTube integration is not configured (YOUTUBE_API_KEY missing). No YouTube query was executed.',
            missingRequirement: 'Server secret YOUTUBE_API_KEY',
          };
        }
        const query = typeof params.query === 'string' ? params.query.trim() : '';
        if (!query) {
          return {
            status: 'failed',
            summary: 'YouTube action requires a non-empty "query" parameter.',
          };
        }
        if (action !== 'search_videos' && action !== 'video_metadata') {
          return {
            status: 'failed',
            summary: `Unsupported YouTube action "${action}".`,
          };
        }
        try {
          const url = new URL('https://www.googleapis.com/youtube/v3/search');
          url.searchParams.set('part', 'snippet');
          url.searchParams.set('type', 'video');
          url.searchParams.set('maxResults', '5');
          url.searchParams.set('q', query.slice(0, 200));
          url.searchParams.set('key', apiKey);
          const res = await fetch(url.toString());
          if (!res.ok) {
            return {
              status: 'failed',
              summary: `YouTube API returned HTTP ${res.status}.`,
            };
          }
          const payload = (await res.json()) as {
            items?: Array<{
              id?: { videoId?: string };
              snippet?: { title?: string; channelTitle?: string; publishedAt?: string };
            }>;
          };
          const videos = (payload.items ?? []).map((item) => ({
            videoId: item.id?.videoId ?? '',
            title: item.snippet?.title ?? 'Untitled',
            channelTitle: item.snippet?.channelTitle ?? '',
            publishedAt: item.snippet?.publishedAt ?? '',
            url: item.id?.videoId ? `https://www.youtube.com/watch?v=${item.id.videoId}` : '',
          }));
          return {
            status: 'executed',
            summary: `Retrieved ${videos.length} real YouTube result(s) for "${query}".`,
            data: { videos },
          };
        } catch (err) {
          return {
            status: 'failed',
            summary: err instanceof Error ? err.message : 'YouTube API request failed.',
          };
        }
      },
    },
    {
      descriptor: () => {
        const configured = Boolean(process.env.GITHUB_TOKEN?.trim());
        return {
          id: 'github',
          name: 'GitHub REST API',
          category: 'developer',
          description:
            'Inspect authorized repositories, issues, and pull requests when GITHUB_TOKEN is configured.',
          configured,
          requiredEnvOrOAuth: ['GITHUB_TOKEN'],
          requiredPermissions: ['network:search'],
          supportedActions: ['repo_summary', 'list_issues'],
          missingRequirementNote: configured
            ? undefined
            : 'Requires server-side GITHUB_TOKEN (or OAuth grant) to access GitHub repositories.',
        };
      },
      executeAction: async ({ action, params, permissions }) => {
        const token = process.env.GITHUB_TOKEN?.trim();
        if (!permissions.has('*') && !permissions.has('network:search')) {
          return {
            status: 'permission_denied',
            summary: 'Permission "network:search" is required for GitHub access.',
            missingRequirement: 'Permission scope network:search',
          };
        }
        if (!token) {
          return {
            status: 'missing_integration',
            summary:
              'GitHub integration is not configured (GITHUB_TOKEN missing). No GitHub API request was executed.',
            missingRequirement: 'Server secret GITHUB_TOKEN',
          };
        }
        const repo = typeof params.repo === 'string' ? params.repo.trim() : '';
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
          return {
            status: 'failed',
            summary: 'GitHub action requires "repo" formatted as "owner/name".',
          };
        }
        const endpoint =
          action === 'list_issues'
            ? `https://api.github.com/repos/${repo}/issues?per_page=5&state=open`
            : `https://api.github.com/repos/${repo}`;
        try {
          const res = await fetch(endpoint, {
            headers: {
              Accept: 'application/vnd.github+json',
              Authorization: `Bearer ${token}`,
              'User-Agent': 'Genesis-Brain-Assistant',
            },
          });
          if (!res.ok) {
            return {
              status: 'failed',
              summary: `GitHub API returned HTTP ${res.status} for ${repo}.`,
            };
          }
          const data = (await res.json()) as Record<string, unknown>;
          return {
            status: 'executed',
            summary: `Fetched real GitHub data for ${repo} (${action}).`,
            data: Array.isArray(data) ? { items: data.slice(0, 5) } : data,
          };
        } catch (err) {
          return {
            status: 'failed',
            summary: err instanceof Error ? err.message : 'GitHub API call failed.',
          };
        }
      },
    },
    {
      descriptor: () => ({
        id: 'google_workspace',
        name: 'Google Workspace (Drive, Docs, Calendar, Gmail)',
        category: 'productivity',
        description:
          'Connect user Google Workspace accounts via client-side OAuth Bearer token when authorized.',
        configured: false,
        requiredEnvOrOAuth: ['Google Workspace OAuth 2.0 Bearer Token'],
        requiredPermissions: ['automation:execute'],
        supportedActions: ['read_docs', 'search_drive', 'list_calendar'],
        missingRequirementNote:
          'Requires Google Workspace OAuth authorization (no active OAuth token supplied for this user).',
      }),
      executeAction: async ({ oauthToken, permissions }) => {
        if (!permissions.has('*') && !permissions.has('automation:execute')) {
          return {
            status: 'permission_denied',
            summary: 'Permission "automation:execute" is required for Google Workspace.',
            missingRequirement: 'Permission scope automation:execute',
          };
        }
        if (!oauthToken) {
          return {
            status: 'missing_integration',
            summary:
              'Google Workspace OAuth token is not connected. Genesis did not access Drive, Docs, Gmail, or Calendar.',
            missingRequirement: 'Google Workspace OAuth authorization',
          };
        }
        return {
          status: 'missing_integration',
          summary:
            'Google Workspace action route requires OAuth scope provisioning in AI Studio before live execution.',
          missingRequirement: 'Google Workspace OAuth setup',
        };
      },
    },
    {
      descriptor: () => ({
        id: 'google_search_maps',
        name: 'Google Search & Maps External Connector Adapter',
        category: 'grounding',
        description:
          'Generic external-connector actions are not implemented for this entry. When available, use the separate native GENESIS Google Search and Maps Action tools instead.',
        configured: false,
        requiredEnvOrOAuth: ['Native GENESIS grounding tools'],
        requiredPermissions: ['network:search'],
        supportedActions: [],
        missingRequirementNote:
          'This generic connector adapter is intentionally unavailable; native GENESIS grounding tools are registered separately when GEMINI_API_KEY is configured.',
      }),
      executeAction: async () => ({
        status: 'missing_integration',
        summary:
          'This generic connector adapter is not executable. Use the native GENESIS Google Search or Maps grounding Action tool when registered.',
        missingRequirement: 'Native GENESIS grounding Action tool',
      }),
    },
  ];
}

/**
 * Modular, extensible registry for external third-party service integrations.
 * New connectors can be registered at runtime without modifying core Brain modules.
 */
export class IntegrationRegistry {
  private readonly plugins = new Map<string, ExternalIntegrationPlugin>();

  constructor(initialPlugins: ExternalIntegrationPlugin[] = buildBuiltinConnectors()) {
    for (const plugin of initialPlugins) {
      this.register(plugin);
    }
  }

  register(plugin: ExternalIntegrationPlugin): this {
    const desc = plugin.descriptor();
    this.plugins.set(desc.id, plugin);
    return this;
  }

  listDescriptors(): IntegrationConnectorDescriptor[] {
    return Array.from(this.plugins.values()).map((p) => p.descriptor());
  }

  getDescriptor(id: string): IntegrationConnectorDescriptor | undefined {
    return this.plugins.get(id)?.descriptor();
  }

  async execute(input: {
    connectorId: string;
    action: string;
    params?: Record<string, unknown>;
    permissions: Set<string>;
    oauthToken?: string;
  }) {
    const plugin = this.plugins.get(input.connectorId);
    if (!plugin) {
      return {
        status: 'missing_integration' as const,
        summary: `Integration connector "${input.connectorId}" is not registered.`,
        missingRequirement: `Register "${input.connectorId}" connector plugin`,
      };
    }
    return plugin.executeAction({
      action: input.action,
      params: input.params ?? {},
      permissions: input.permissions,
      oauthToken: input.oauthToken,
    });
  }

  toCapabilityDescriptors(): CapabilityDescriptor[] {
    return this.listDescriptors().map((d) => ({
      id: `ext_${d.id}`,
      name: d.name,
      domain: 'external',
      pack: 'integrations',
      description: d.description,
      boundary: d.configured ? 'permission_required' : 'external_tool_required',
      recommendedModel: 'external-connector',
      requiredPermissions: d.requiredPermissions,
      tags: [d.id, d.category, ...d.supportedActions],
      available: d.configured,
    }));
  }
}

/**
 * Internal general-purpose assistant tools registered directly into ActionModule
 * so documents, structured notes, and dataset analyses execute genuinely.
 */
export function createAssistantActionTools(): ActionToolDefinition[] {
  return [
    {
      name: 'generate_document',
      description:
        'Composes and formats a structured Markdown/text document or report with sections and metadata.',
      domain: 'communication',
      tags: ['document', 'report', 'write', 'draft', 'markdown', 'summary'],
      requiredPermissions: ['automation:execute'],
      parameters: {
        title: { type: 'string', description: 'Document or report title', required: true },
        sections: {
          type: 'array',
          description: 'Array of { heading, body } section objects or strings',
          required: true,
        },
        audience: { type: 'string', description: 'Intended reader audience', required: false },
      },
      execute: (args) => {
        const title = String(args.title ?? 'Genesis Report').trim();
        const audience = typeof args.audience === 'string' && args.audience.trim()
          ? args.audience.trim()
          : 'General';
        const rawSections = Array.isArray(args.sections) ? args.sections : [];
        const formattedSections = rawSections.map((sec, idx) => {
          if (sec && typeof sec === 'object') {
            const obj = sec as Record<string, unknown>;
            const heading = String(obj.heading ?? `Section ${idx + 1}`).trim();
            const body = String(obj.body ?? '').trim();
            return `## ${heading}\n\n${body}`;
          }
          return `## Section ${idx + 1}\n\n${String(sec)}`;
        });
        const markdown = [
          `# ${title}`,
          `_Audience: ${audience} · Generated: ${new Date().toISOString()}_`,
          '',
          ...formattedSections,
        ].join('\n\n');
        return {
          artifactType: 'document',
          title,
          mimeType: 'text/markdown',
          sectionCount: formattedSections.length,
          wordCount: markdown.split(/\s+/).filter(Boolean).length,
          content: markdown,
        };
      },
    },
    {
      name: 'organize_information',
      description:
        'Organizes unstructured notes, bullet points, or tasks into categorized, prioritized structured groups.',
      domain: 'automation',
      tags: ['organize', 'notes', 'categorize', 'sort', 'tasks', 'outline'],
      requiredPermissions: ['automation:execute'],
      parameters: {
        topic: { type: 'string', description: 'Topic or workspace heading', required: true },
        items: { type: 'array', description: 'List of text items to organize', required: true },
      },
      execute: (args) => {
        const topic = String(args.topic ?? 'Organized Information').trim();
        const items = (Array.isArray(args.items) ? args.items : [])
          .map((x) => String(x).trim())
          .filter(Boolean);

        const buckets: Record<'urgent_actions' | 'questions_to_verify' | 'notes_and_facts', string[]> = {
          urgent_actions: [],
          questions_to_verify: [],
          notes_and_facts: [],
        };

        for (const item of items) {
          if (/\?$/.test(item) || /\b(verify|check|confirm|unclear|unknown)\b/i.test(item)) {
            buckets.questions_to_verify.push(item);
          } else if (
            /\b(todo|must|need to|action|fix|build|deploy|send|update|schedule|deadline|urgent)\b/i.test(
              item
            )
          ) {
            buckets.urgent_actions.push(item);
          } else {
            buckets.notes_and_facts.push(item);
          }
        }

        const formatted = [
          `# ${topic}`,
          '',
          `## Action Items (${buckets.urgent_actions.length})`,
          ...(buckets.urgent_actions.length > 0
            ? buckets.urgent_actions.map((i) => `- [ ] ${i}`)
            : ['- (None detected)']),
          '',
          `## Questions / Items to Verify (${buckets.questions_to_verify.length})`,
          ...(buckets.questions_to_verify.length > 0
            ? buckets.questions_to_verify.map((i) => `- ${i}`)
            : ['- (None detected)']),
          '',
          `## Notes & Facts (${buckets.notes_and_facts.length})`,
          ...(buckets.notes_and_facts.length > 0
            ? buckets.notes_and_facts.map((i) => `- ${i}`)
            : ['- (None detected)']),
        ].join('\n');

        return {
          artifactType: 'organized_notes',
          topic,
          totalItems: items.length,
          buckets,
          content: formatted,
        };
      },
    },
  ];
}
