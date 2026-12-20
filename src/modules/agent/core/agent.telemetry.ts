import { trace, SpanStatusCode, type Span, type Tracer } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import {
  BatchSpanProcessor,
  NodeTracerProvider,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace-node';
import { env } from '@/config/env';
import { logger } from '@/config/logger';

let provider: NodeTracerProvider | null = null;
let initialized = false;

function parseOtlpHeaders(raw?: string): Record<string, string> | undefined {
  if (!raw) return undefined;
  const headers: Record<string, string> = {};
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && val) headers[key] = val;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Initializes non-blocking OpenTelemetry OTLP export when configured.
 * Falls back cleanly to the OpenTelemetry no-op tracer when unset.
 */
export function initAgentTelemetry(): void {
  if (initialized) return;
  initialized = true;

  if (env.LANGSMITH_TRACING && env.LANGSMITH_API_KEY) {
    logger.info(
      { project: env.LANGSMITH_PROJECT ?? 'default' },
      'LangSmith tracing enabled via environment',
    );
  }

  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT) return;

  try {
    const url = env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, '');
    const traceUrl = url.endsWith('/v1/traces') ? url : `${url}/v1/traces`;
    const exporter = new OTLPTraceExporter({
      url: traceUrl,
      headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    });

    provider = new NodeTracerProvider({
      sampler: new TraceIdRatioBasedSampler(env.OTEL_TRACES_SAMPLE_RATE),
      spanProcessors: [
        new BatchSpanProcessor(exporter, {
          maxQueueSize: 512,
          scheduledDelayMillis: 1_000,
        }),
      ],
    });
    provider.register();
    logger.info({ traceUrl, sampleRate: env.OTEL_TRACES_SAMPLE_RATE }, 'OTLP tracing enabled');
  } catch (err) {
    logger.warn({ err }, 'OTLP tracing initialization failed; continuing with no-op tracer');
    provider = null;
  }
}

export async function shutdownAgentTelemetry(): Promise<void> {
  if (!provider) return;
  try {
    await provider.shutdown();
  } catch (err) {
    logger.warn({ err }, 'OTLP tracing shutdown failed');
  } finally {
    provider = null;
  }
}

export function getAgentTracer(): Tracer {
  return trace.getTracer(env.OTEL_SERVICE_NAME || 'pyqdeck-gate-api');
}

export function startAgentSpan(
  name: string,
  attributes: Record<string, string | number | boolean>,
): Span {
  const span = getAgentTracer().startSpan(name, { attributes });
  return span;
}

export function getSpanTraceId(span: Span): string | null {
  const ctx = span.spanContext();
  if (!ctx?.traceId || ctx.traceId === '00000000000000000000000000000000') {
    return null;
  }
  return ctx.traceId;
}

export function finishAgentSpanOk(
  span: Span,
  attributes?: Record<string, string | number | boolean>,
): void {
  if (attributes) span.setAttributes(attributes);
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
}

export function finishAgentSpanError(
  span: Span,
  err: unknown,
  attributes?: Record<string, string | number | boolean>,
): void {
  if (attributes) span.setAttributes(attributes);
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: err instanceof Error ? err.message : String(err),
  });
  span.end();
}

/** Only capture raw text in traces when explicitly opted in. */
export function shouldTraceContent(): boolean {
  return env.AGENT_TRACE_CONTENT;
}
