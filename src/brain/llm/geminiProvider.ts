import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  AudioTranscriptionResult,
  BrainModel,
  ChatTurnRequest,
  ChatTurnResponse,
  GroundedMapsResponse,
  GroundedSearchResponse,
  GroundingSource,
  ImageAspectRatio,
  ImageGenerationResult,
  ImageResolutionSize,
  LLMGenerateOptions,
  LLMProvider,
  MapsGroundingPlace,
  MultimodalAttachment,
  ThinkingMode,
  VideoAspectRatio,
  VideoGenerationResult,
} from '../types.ts';

export interface GeminiProviderConfig {
  apiKey?: string;
  defaultModel?: BrainModel;
  maxRetries?: number;
  requestTimeoutMs?: number;
}

const THINKING_MAP: Record<ThinkingMode, ThinkingLevel> = {
  fast: ThinkingLevel.LOW,
  balanced: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
  xhigh: ThinkingLevel.XHIGH,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return msg.includes('503') || msg.includes('500') || msg.includes('unavailable') || msg.includes('econnreset');
}

function buildContents(prompt: string, attachments?: MultimodalAttachment[]) {
  if (!attachments || attachments.length === 0) {
    return prompt;
  }

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

  for (const item of attachments) {
    if (item.dataBase64 && item.mimeType) {
      parts.push({
        inlineData: {
          mimeType: item.mimeType,
          data: item.dataBase64,
        },
      });
    } else if (item.text) {
      parts.push({
        text: `[Attachment: ${item.name} (${item.mimeType})]\n${item.text}`,
      });
    }
  }

  parts.push({ text: prompt });
  return { parts };
}

/**
 * Server-side @google/genai LLM adapter for the general-purpose AI Brain Module.
 * Supports ThinkingLevel.XHIGH on gemini-4-hydrogen/neon, multimodal inline parts,
 * semantic embeddings via gemini-embedding-2, Search & Maps grounding, audio transcription,
 * image generation/editing, Interactions API video generation, and multi-turn chat.
 */
export class GeminiProvider implements LLMProvider {
  readonly name = 'google-genai';
  private client: GoogleGenAI | null = null;
  private readonly explicitApiKey?: string;
  private readonly defaultModel: BrainModel;
  private readonly maxRetries: number;
  private readonly requestTimeoutMs: number;

  constructor(config: GeminiProviderConfig = {}) {
    this.explicitApiKey = config.apiKey;
    this.defaultModel = config.defaultModel ?? 'gemini-4-hydrogen';
    this.maxRetries = config.maxRetries ?? 0;
    const configuredTimeout = config.requestTimeoutMs ?? Number(process.env.GENESIS_GEMINI_REQUEST_TIMEOUT_MS || 18_000);
    this.requestTimeoutMs = Number.isFinite(configuredTimeout)
      ? Math.min(30_000, Math.max(3_000, configuredTimeout))
      : 12_000;
  }

  private getApiKey(): string {
    const apiKey = this.explicitApiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        'GEMINI_API_KEY is not configured. Please set it in the Settings > Secrets panel.'
      );
    }
    return apiKey;
  }

  private getClient(): GoogleGenAI {
    if (this.client) return this.client;
    const apiKey = this.getApiKey();
    this.client = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: this.requestTimeoutMs,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    return this.client;
  }

  private resolveThinkingLevel(mode: ThinkingMode | undefined, model: BrainModel): ThinkingLevel {
    const selected = THINKING_MAP[mode ?? 'xhigh'] ?? ThinkingLevel.HIGH;
    // gemini-3.1-flash-lite supports MINIMAL/LOW cleanly; XHIGH is only valid on gemini-4-hydrogen and gemini-4-neon.
    if (model === 'gemini-3.1-flash-lite' && (selected === ThinkingLevel.HIGH || selected === ThinkingLevel.XHIGH)) {
      return ThinkingLevel.MEDIUM;
    }
    if (selected === ThinkingLevel.XHIGH && model !== 'gemini-4-hydrogen' && model !== 'gemini-4-neon') {
      return ThinkingLevel.HIGH;
    }
    return selected;
  }

  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error(`Gemini request timed out after ${this.requestTimeoutMs}ms.`)),
            this.requestTimeoutMs
          );
        });
        return await Promise.race([fn(), timeout]);
      } catch (err) {
        lastError = err;
        if (attempt < this.maxRetries && isRetryableError(err)) {
          await sleep(400 * Math.pow(2, attempt));
          continue;
        }
        throw err;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    }
    throw lastError;
  }

  async generateText(prompt: string, options: LLMGenerateOptions = {}): Promise<string> {
    const model = options.model ?? this.defaultModel;
    const thinkingLevel = this.resolveThinkingLevel(options.thinkingMode, model);
    const contents = buildContents(prompt, options.attachments);

    const response = await this.withRetry(() =>
      this.getClient().models.generateContent({
        model,
        contents,
        config: {
          systemInstruction: options.systemInstruction,
          thinkingConfig: {
            thinkingLevel,
          },
          ...(options.seed !== undefined ? { seed: options.seed } : {}),
        },
      })
    );

    const text = response.text?.trim();
    if (!text) {
      throw new Error(`Model "${model}" returned an empty response.`);
    }
    return text;
  }

  async generateJson<T extends Record<string, unknown>>(
    prompt: string,
    schema: Record<string, unknown>,
    options: LLMGenerateOptions = {}
  ): Promise<T> {
    const model = options.model ?? this.defaultModel;
    const thinkingLevel = this.resolveThinkingLevel(options.thinkingMode, model);
    const contents = buildContents(prompt, options.attachments);

    const response = await this.withRetry(() =>
      this.getClient().models.generateContent({
        model,
        contents,
        config: {
          systemInstruction: options.systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: schema,
          thinkingConfig: {
            thinkingLevel,
          },
          ...(options.seed !== undefined ? { seed: options.seed } : {}),
        },
      })
    );

    const raw = response.text?.trim();
    if (!raw) {
      throw new Error(`Model "${model}" returned an empty JSON response.`);
    }

    try {
      return JSON.parse(raw) as T;
    } catch {
      const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      return JSON.parse(cleaned) as T;
    }
  }

  async embed(text: string): Promise<number[] | undefined> {
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    try {
      const result = await this.getClient().models.embedContent({
        model: 'gemini-embedding-2',
        contents: trimmed,
      });
      const values = result.embeddings?.[0]?.values;
      return Array.isArray(values) && values.length > 0 ? values : undefined;
    } catch {
      return undefined;
    }
  }

  async searchGround(query: string, model?: BrainModel): Promise<GroundedSearchResponse> {
    const selectedModel = model ?? this.defaultModel;
    const response = await this.withRetry(() =>
      this.getClient().models.generateContent({
        model: selectedModel,
        contents: `Research current verified facts relevant to: ${query}`,
        config: {
          tools: [{ googleSearch: {} }],
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.LOW,
          },
        },
      })
    );

    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const sources: GroundingSource[] = [];
    const nowIso = new Date().toISOString();
    for (const chunk of chunks) {
      const web = chunk?.web;
      if (web?.uri) {
        sources.push({
          title: web.title || web.uri,
          uri: web.uri,
          retrievedAt: nowIso,
          reliabilityNote: 'Live Google Search grounding citation',
        });
      }
    }

    return {
      summary: response.text?.trim() ?? '',
      sources,
    };
  }

  async mapsGround(
    query: string,
    userLocation?: { latitude: number; longitude: number },
    model?: BrainModel
  ): Promise<GroundedMapsResponse> {
    const selectedModel = model ?? this.defaultModel;
    // Never combine googleMaps with googleSearch, and never pass responseMimeType/responseSchema.
    const response = await this.withRetry(() =>
      this.getClient().models.generateContent({
        model: selectedModel,
        contents: query,
        config: {
          tools: [{ googleMaps: {} }],
          ...(userLocation
            ? {
                toolConfig: {
                  retrievalConfig: {
                    latLng: {
                      latitude: userLocation.latitude,
                      longitude: userLocation.longitude,
                    },
                  },
                },
              }
            : {}),
        },
      })
    );

    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const places: MapsGroundingPlace[] = [];
    const sources: GroundingSource[] = [];
    const nowIso = new Date().toISOString();

    for (const chunk of chunks) {
      const mapsChunk = (chunk as {
        maps?: {
          uri?: string;
          title?: string;
          placeAnswerSources?: {
            reviewSnippets?: Array<{ reviewText?: string; authorAttribution?: string } | string>;
          };
        };
      })?.maps;

      if (mapsChunk?.uri) {
        const snippetsRaw = mapsChunk.placeAnswerSources?.reviewSnippets ?? [];
        const reviewSnippets = snippetsRaw
          .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item === 'object' && typeof item.reviewText === 'string') {
              return item.reviewText.trim();
            }
            return '';
          })
          .filter(Boolean)
          .slice(0, 3);

        const title = mapsChunk.title || mapsChunk.uri;
        places.push({
          title,
          uri: mapsChunk.uri,
          ...(reviewSnippets.length > 0 ? { reviewSnippets } : {}),
        });
        sources.push({
          title: `Google Maps · ${title}`,
          uri: mapsChunk.uri,
          retrievedAt: nowIso,
          reliabilityNote: 'Live Google Maps grounding place citation',
        });
      }
    }

    return {
      summary: response.text?.trim() ?? '',
      sources,
      places,
    };
  }

  async transcribeAudio(input: {
    dataBase64: string;
    mimeType: string;
    prompt?: string;
  }): Promise<AudioTranscriptionResult> {
    const model = 'gemini-3.5-transcribe';
    const response = await this.withRetry(() =>
      this.getClient().models.generateContent({
        model,
        contents: [
          {
            inlineData: {
              mimeType: input.mimeType,
              data: input.dataBase64,
            },
          },
          { text: input.prompt?.trim() || 'Transcribe this audio accurately.' },
        ],
      })
    );

    const transcript = response.text?.trim();
    if (!transcript) {
      throw new Error('Audio transcription returned empty text.');
    }
    return {
      transcript,
      model,
      mimeType: input.mimeType,
      transcribedAt: new Date().toISOString(),
    };
  }

  async generateOrEditImage(input: {
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
    aspectRatio?: ImageAspectRatio;
    imageSize?: ImageResolutionSize;
    useSearchGrounding?: boolean;
  }): Promise<ImageGenerationResult> {
    const model = 'gemini-nano-banana-2.1';
    const aspectRatio: ImageAspectRatio = input.aspectRatio ?? '1:1';
    const imageSize: ImageResolutionSize = input.imageSize ?? '1K';

    const contents: unknown = input.imageBase64
      ? [
          { text: input.prompt },
          {
            inlineData: {
              mimeType: input.imageMimeType || 'image/png',
              data: input.imageBase64,
            },
          },
        ]
      : input.prompt;

    const response = await this.withRetry(() =>
      this.getClient().models.generateContent({
        model,
        contents: contents as Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'],
        config: {
          imageConfig: {
            aspectRatio,
            imageSize,
          },
          ...(input.useSearchGrounding
            ? {
                tools: [
                  {
                    googleSearch: {
                      searchTypes: {
                        webSearch: {},
                        imageSearch: {},
                      },
                    },
                  },
                ],
              }
            : {}),
        },
      })
    );

    const parts = response.candidates?.[0]?.content?.parts ?? [];
    let imageBase64 = '';
    let mimeType = 'image/png';
    const textParts: string[] = [];

    for (const part of parts) {
      if (part.text) {
        textParts.push(part.text);
      } else if (part.inlineData?.data) {
        imageBase64 = part.inlineData.data;
        mimeType = part.inlineData.mimeType || 'image/png';
      }
    }

    if (!imageBase64) {
      throw new Error(
        textParts.join(' ').trim() ||
          'gemini-nano-banana-2.1 did not return an image. Ensure a billing-enabled GEMINI_API_KEY is configured.'
      );
    }

    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const nowIso = new Date().toISOString();
    const sources: GroundingSource[] = [];
    for (const chunk of chunks) {
      if (chunk?.web?.uri) {
        sources.push({
          title: chunk.web.title || chunk.web.uri,
          uri: chunk.web.uri,
          retrievedAt: nowIso,
          reliabilityNote: 'Image Studio Google Search grounding',
        });
      }
    }

    return {
      imageBase64,
      mimeType,
      dataUrl: `data:${mimeType};base64,${imageBase64}`,
      text: textParts.join('\n').trim() || undefined,
      sources,
      model,
      aspectRatio,
      imageSize,
      generatedAt: nowIso,
    };
  }

  async generateVideo(input: {
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
    aspectRatio: VideoAspectRatio;
  }): Promise<VideoGenerationResult> {
    const model = 'gemini-omni-1.2-flash';
    const hasImage = Boolean(input.imageBase64);
    const inputPayload = hasImage
      ? [
          { type: 'text' as const, text: input.prompt },
          {
            type: 'image' as const,
            data: input.imageBase64!,
            mime_type: input.imageMimeType || 'image/png',
          },
        ]
      : input.prompt;

    const interaction = await this.getClient().interactions.create(
      {
        model,
        input: inputPayload,
        background: false,
        store: false,
        stream: false,
        response_format: {
          type: 'video',
          aspect_ratio: input.aspectRatio,
        },
      },
      { timeout: 300000 }
    );

    const videoPart = interaction.output_video;
    if (!videoPart) {
      throw new Error('gemini-omni-1.2-flash did not return a generated video.');
    }

    const mimeType = videoPart.mime_type || 'video/mp4';
    let videoBase64 = typeof videoPart.data === 'string' && videoPart.data.length > 0 ? videoPart.data : undefined;
    const videoUri = typeof videoPart.uri === 'string' && videoPart.uri.length > 0 ? videoPart.uri : undefined;

    if (!videoBase64 && videoUri) {
      try {
        const fetched = await fetch(videoUri, {
          headers: {
            'x-goog-api-key': this.getApiKey(),
          },
        });
        if (fetched.ok) {
          const buf = Buffer.from(await fetched.arrayBuffer());
          videoBase64 = buf.toString('base64');
        }
      } catch {
        // Leave videoUri if server-side fetch wasn't reachable
      }
    }

    return {
      videoBase64,
      videoUri,
      dataUrl: videoBase64 ? `data:${mimeType};base64,${videoBase64}` : undefined,
      mimeType,
      model,
      aspectRatio: input.aspectRatio,
      mode: hasImage ? 'image_to_video' : 'text_to_video',
      generatedAt: new Date().toISOString(),
    };
  }

  async chatTurn(request: ChatTurnRequest): Promise<ChatTurnResponse> {
    const model: BrainModel = request.model ?? this.defaultModel;
    const thinkingMode: ThinkingMode = request.thinkingMode ?? 'balanced';
    const thinkingLevel = this.resolveThinkingLevel(thinkingMode, model);

    const history = (request.history ?? []).map((msg) => ({
      role: msg.role,
      parts: [{ text: msg.text }],
    }));

    const chat = this.getClient().chats.create({
      model,
      history,
      config: {
        ...(request.systemInstruction?.trim()
          ? { systemInstruction: request.systemInstruction.trim() }
          : {}),
        thinkingConfig: {
          thinkingLevel,
        },
      },
    });

    const response = await this.withRetry(() => chat.sendMessage({ message: request.message }));
    const reply = response.text?.trim();
    if (!reply) {
      throw new Error(`Chat model "${model}" returned an empty reply.`);
    }

    return {
      reply,
      model,
      thinkingMode,
      repliedAt: new Date().toISOString(),
    };
  }
}

