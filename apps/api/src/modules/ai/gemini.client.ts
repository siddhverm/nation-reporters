import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenerativeAI, GenerativeModel } from '@google/generative-ai';
import { DEFAULT_TEXT_FALLBACKS, DEFAULT_TEXT_MODEL, ModelSelector, classifyAiError, isTransientGeminiMessage, parseModelList } from '../../common/gemini-models.util';

@Injectable()
export class GeminiClient {
  private genAI: GoogleGenerativeAI | null = null;
  private readonly models = new Map<string, GenerativeModel>();
  private readonly selector: ModelSelector;
  /** The model that actually answered last (stored on the story as its `model` label). */
  lastModelUsed: string | null = null;
  private readonly logger = new Logger(GeminiClient.name);
  private lastCallAt = 0;
  private readonly minIntervalMs = 4500; // 15 RPM free tier → 1 req per 4s

  constructor(private readonly config: ConfigService) {
    const candidates = parseModelList(
      config.get<string>('GEMINI_MODEL') || DEFAULT_TEXT_MODEL,
      config.get<string>('GEMINI_MODEL_FALLBACKS') ?? DEFAULT_TEXT_FALLBACKS,
    );
    this.selector = new ModelSelector(candidates, 'Gemini text', (m) => this.logger.log(m), 'GEMINI_MODEL');
  }

  /** Built lazily so a missing key / retired model never breaks app start-up. */
  private modelFor(name: string): GenerativeModel {
    let m = this.models.get(name);
    if (!m) {
      this.genAI ??= new GoogleGenerativeAI(this.config.get<string>('GEMINI_API_KEY')!);
      m = this.genAI.getGenerativeModel({ model: name });
      this.models.set(name, m);
    }
    return m;
  }

  /** Overridable in tests so 503 backoff does not wait. */
  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  private async throttle() {
    const now = Date.now();
    const wait = this.minIntervalMs - (now - this.lastCallAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastCallAt = Date.now();
  }

  async generate(prompt: string, retries = 3): Promise<{ text: string; tokensUsed: number }> {
    await this.throttle();
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const { result, model } = await this.selector.run((name) =>
          this.modelFor(name).generateContent({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: 8192, temperature: 0.4 },
          }),
        );
        this.lastModelUsed = model;
        const text = result.response.text();
        const tokensUsed = result.response.usageMetadata?.totalTokenCount ?? 0;
        return { text, tokensUsed };
      } catch (err) {
        const msg = (err as Error).message ?? '';
        if (classifyAiError(err) === 'model_not_found') throw err; // every candidate is gone — retrying cannot help
        const is429 = msg.includes('429') || msg.includes('quota') || msg.includes('Too Many');
        const quotaHardBlocked =
          msg.includes('limit: 0')
          || msg.includes('Quota exceeded for metric')
          || msg.includes('free_tier');
        if (is429 && quotaHardBlocked) {
          // Fail fast so ingestion can immediately switch to raw publishing path.
          throw err;
        }
        if (is429 && attempt < retries) {
          const backoff = Math.pow(2, attempt + 1) * 5000; // 10s, 20s, 40s
          this.logger.warn(`Rate limited — retrying in ${backoff / 1000}s (attempt ${attempt + 1}/${retries})`);
          await this.sleep(backoff);
          continue;
        }
        if (isTransientGeminiMessage(msg) && attempt < retries) {
          const backoff = 400 * Math.pow(2, attempt); // 400ms, 800ms, 1.6s
          this.logger.warn(`Gemini unavailable — retrying in ${backoff}ms (attempt ${attempt + 1}/${retries})`);
          await this.sleep(backoff);
          continue;
        }
        throw err;
      }
    }
    throw new Error('Gemini: exceeded retry attempts');
  }

  async generateJson<T>(prompt: string): Promise<{ data: T; tokensUsed: number }> {
    const { text, tokensUsed } = await this.generate(
      `${prompt}\n\nRespond ONLY with valid JSON, no markdown, no explanation.`,
    );
    const data = JSON.parse(this.extractJsonObject(text)) as T;
    return { data, tokensUsed };
  }

  /** Tolerate markdown fences or leading/trailing prose from the model. */
  private extractJsonObject(raw: string): string {
    const stripped = raw.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) {
      throw new Error('Gemini: response did not contain a JSON object');
    }
    return stripped.slice(start, end + 1);
  }
}
