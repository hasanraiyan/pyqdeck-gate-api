import { AppError } from '@/common/errors/app-error';
import { env } from '@/config/env';

export interface TranscribeInput {
  audio: Buffer;
  mimeType: string;
  language?: string;
  prompt?: string;
}

export interface TranscribeResult {
  text: string;
  provider: 'openai' | 'google_genai';
  model: string;
}

export type TranscribeFn = (input: TranscribeInput) => Promise<TranscribeResult>;

const EXT_BY_MIME: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'mp4',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/flac': 'flac',
};

function cleanMime(raw?: string): string {
  const base = (raw ?? 'audio/webm').split(';')[0]?.trim().toLowerCase() ?? 'audio/webm';
  return base || 'audio/webm';
}

/**
 * Default configurable Speech-to-Text adapter:
 * - `openai`: OpenAI `/audio/transcriptions` (also works with Groq Whisper & any OpenAI-compatible gateway via `AGENT_STT_BASE_URL`)
 * - `google_genai`: Gemini native multimodal audio transcription
 */
export const defaultTranscribe: TranscribeFn = async (input) => {
  const provider = env.AGENT_STT_PROVIDER;
  const model = env.AGENT_STT_MODEL;
  const apiKey = env.AGENT_STT_API_KEY || env.AGENT_API_KEY;

  if (!apiKey) {
    throw new AppError(503, 'Speech-to-text is not configured', 'STT_NOT_CONFIGURED');
  }

  const mimeType = cleanMime(input.mimeType);
  const ext = EXT_BY_MIME[mimeType] ?? 'webm';

  if (provider === 'google_genai') {
    const baseUrl = (env.AGENT_STT_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(
      /\/+$/,
      '',
    );
    const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const instruction = input.prompt
      ? `Transcribe this audio verbatim. Context hint: ${input.prompt}. Return only the transcript text.`
      : input.language
        ? `Transcribe this audio verbatim (language hint: ${input.language}). Return only the transcript text.`
        : 'Transcribe this audio verbatim. Preserve math/technical terms accurately. Return only the transcript text.';

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: instruction },
              {
                inlineData: {
                  mimeType,
                  data: input.audio.toString('base64'),
                },
              },
            ],
          },
        ],
      }),
    });

    if (!res.ok) {
      throw new AppError(502, `STT provider returned ${res.status}`, 'STT_PROVIDER_ERROR');
    }

    const body = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text =
      body.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? '')
        .join('')
        .trim() ?? '';
    return { text, provider, model };
  }

  // OpenAI / Groq / OpenAI-compatible multipart transcription
  const baseUrl = (env.AGENT_STT_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const form = new FormData();
  const blob = new Blob([new Uint8Array(input.audio)], { type: mimeType });
  form.append('file', blob, `audio.${ext}`);
  form.append('model', model);
  if (input.language) form.append('language', input.language);
  if (input.prompt) form.append('prompt', input.prompt);

  const res = await fetch(`${baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });

  if (!res.ok) {
    throw new AppError(502, `STT provider returned ${res.status}`, 'STT_PROVIDER_ERROR');
  }

  const body = (await res.json()) as { text?: string };
  return {
    text: (body.text ?? '').trim(),
    provider,
    model,
  };
};
