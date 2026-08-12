import type { RemoteOperation } from './retry-policy.js';

const DIAGNOSTIC_PREFIX = '[agent-brains-mcp]';
const GENERIC_MESSAGES: ReadonlySet<string> = new Set(['error', 'fetch failed', 'request failed', 'unknown error']);
const MAX_CAUSE_DEPTH = 32;
const REMOTE_FAILURE_CAUSE = 'Remote request failed';
const REMOTE_TIMEOUT_CAUSE = 'Remote request timed out';
const SAFE_CAUSE_CHARACTERS = /^[A-Za-z0-9 .,:()_-]+$/;
const UNSAFE_CAUSE_LABEL = /\b(?:authorization|proxy-authorization|authentication|cookie|headers?|body|requestbody|responsebody|env|environment|process|api[_-]?key|apikey|access[_-]?(?:key|token)|token|secret|credential|password|bearer|x-[a-z0-9-]+)\b/i;
const SAFE_CODE = /^(?:E[A-Z0-9_]+|ERR_[A-Z0-9_]+|UND_ERR_[A-Z0-9_]+|ETIMEDOUT|UNKNOWN|INVALID_JSON|HTTP_\d{3})$/;
const SAFE_FIELD_TOKEN = /^[A-Za-z0-9._:/-]+$/;
const UNSAFE_FIELD_LABEL = /(?:^|[^A-Za-z0-9])(?:api[_-]?key|apikey|authorization|token|secret|cookie|env(?:ironment)?|password|credentials?|bearer|access[_-]?key|accesskey)(?:$|[^A-Za-z0-9])/i;
const REDACTED_FIELD = '[Redacted]';

/** Stable maximum diagnostic cause length, in UTF-16 code units. */
export const MAX_DIAGNOSTIC_CAUSE_LENGTH = 2_048;
/** Stable suffix used when a diagnostic cause exceeds its maximum length. */
export const DIAGNOSTIC_CAUSE_TRUNCATION = '…[Truncated]';
/** Stable maximum formatted field length, in UTF-16 code units. */
export const MAX_DIAGNOSTIC_FIELD_LENGTH = 256;

export interface ErrorDescription {
  code: string;
  cause: string;
}

export interface StartupDiagnostic {
  version: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  host: string;
  timeoutMs: number;
  maxAttempts: number;
}

export interface RequestFailureDiagnostic {
  operation: RemoteOperation;
  host: string;
  requestId: string;
  attempt: number;
  maxAttempts: number;
  durationMs: number;
  retry: boolean;
  status?: number;
  error: unknown;
  secrets: readonly string[];
}

function isObjectLike(value: unknown): value is object | Function {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function readProperty(value: unknown, key: string): unknown {
  if (!isObjectLike(value)) {
    return undefined;
  }

  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function textValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }

  return '';
}

function redactSecrets(value: string, secrets: readonly string[]): string {
  let redacted = value;

  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      redacted = redacted.split(secret).join('[Redacted]');
    }
  }

  return redacted;
}

function isWhitespace(value: string): boolean {
  return value === ' ' || value === '\t' || value === '\r' || value === '\n';
}

function isLabelCharacter(value: string): boolean {
  return /[A-Za-z0-9_-]/.test(value);
}

function skipWhitespace(value: string, start: number): number {
  let index = start;
  while (index < value.length && isWhitespace(value[index])) {
    index += 1;
  }
  return index;
}

function consumeQuoted(value: string, start: number): number {
  const quote = value[start];
  let index = start + 1;

  while (index < value.length) {
    if (value[index] === '\\') {
      index += 2;
    } else if (value[index] === quote) {
      return index + 1;
    } else {
      index += 1;
    }
  }

  return value.length;
}

function consumeContainer(value: string, start: number, opening: string, closing: string): number {
  let depth = 1;
  let index = start + 1;

  while (index < value.length) {
    const character = value[index];
    if (character === '"' || character === "'") {
      index = consumeQuoted(value, index);
    } else if (character === opening) {
      depth += 1;
      index += 1;
    } else if (character === closing) {
      depth -= 1;
      index += 1;
      if (depth === 0) {
        return index;
      }
    } else {
      index += 1;
    }
  }

  return value.length;
}

function consumeSensitiveValue(value: string, start: number): number {
  const valueStart = skipWhitespace(value, start);
  const firstCharacter = value[valueStart];

  if (firstCharacter === '"' || firstCharacter === "'") {
    return consumeQuoted(value, valueStart);
  }
  if (firstCharacter === '{') {
    return consumeContainer(value, valueStart, '{', '}');
  }
  if (firstCharacter === '[') {
    return consumeContainer(value, valueStart, '[', ']');
  }

  let index = valueStart;
  while (index < value.length && value[index] !== ';') {
    index += 1;
  }
  return index;
}

interface SensitiveValueMatch {
  valueStart: number;
}

function isSensitiveHeaderLabel(label: string): boolean {
  return (
    label === 'authorization' ||
    label === 'proxy-authorization' ||
    label === 'authentication' ||
    label === 'cookie' ||
    label === 'set-cookie' ||
    label === 'x-api-key' ||
    label === 'x-access-key' ||
    label === 'api-key' ||
    label === 'access-key' ||
    label === 'access-token' ||
    label.startsWith('x-')
  );
}

function isSensitiveValueLabel(label: string): boolean {
  return (
    label === 'headers' ||
    label === 'body' ||
    label === 'requestbody' ||
    label === 'responsebody' ||
    label === 'env' ||
    label === 'environment' ||
    isSensitiveHeaderLabel(label)
  );
}

function findLabelValue(value: string, start: number): SensitiveValueMatch | undefined {
  if (start > 0 && isLabelCharacter(value[start - 1])) {
    return undefined;
  }

  let label = '';
  let labelEnd = start;
  if (value[start] === '"' || value[start] === "'") {
    labelEnd = consumeQuoted(value, start);
    label = value.slice(start + 1, labelEnd - 1);
  } else {
    while (labelEnd < value.length && isLabelCharacter(value[labelEnd])) {
      labelEnd += 1;
    }
    label = value.slice(start, labelEnd);
  }
  if (label.length === 0 || !isSensitiveValueLabel(label.toLowerCase())) {
    return undefined;
  }

  const separatorIndex = skipWhitespace(value, labelEnd);
  if (value[separatorIndex] !== ':' && value[separatorIndex] !== '=') {
    return undefined;
  }

  return { valueStart: skipWhitespace(value, separatorIndex + 1) };
}

function findProcessEnvironmentValue(value: string, start: number): SensitiveValueMatch | undefined {
  const prefix = 'process.env';
  if (value.slice(start, start + prefix.length).toLowerCase() !== prefix) {
    return undefined;
  }

  let index = start + prefix.length;
  if (value[index] === '.') {
    index += 1;
    const nameStart = index;
    while (index < value.length && /[A-Za-z0-9_]/.test(value[index])) {
      index += 1;
    }
    if (index === nameStart) {
      return undefined;
    }
  } else if (value[index] === '[') {
    index = consumeContainer(value, index, '[', ']');
  }

  const separatorIndex = skipWhitespace(value, index);
  if (value[separatorIndex] !== '=' && value[separatorIndex] !== ':') {
    return undefined;
  }

  return { valueStart: skipWhitespace(value, separatorIndex + 1) };
}

function isUrlTerminator(value: string): boolean {
  return isWhitespace(value) || value === '<' || value === '>';
}

function consumeSlash(value: string, start: number): number | undefined {
  if (value[start] === '/') {
    return start + 1;
  }

  let index = start;
  while (value[index] === '\\') {
    index += 1;
  }
  return index > start && value[index] === '/' ? index + 1 : undefined;
}

interface UrlMatch {
  end: number;
  host: string;
}

function findUrl(value: string, start: number): UrlMatch | undefined {
  const protocolEnd = value.indexOf(':', start);
  if (protocolEnd < start) {
    return undefined;
  }

  const scheme = value.slice(start, protocolEnd);
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) {
    return undefined;
  }

  const firstSlashEnd = consumeSlash(value, protocolEnd + 1);
  const secondSlashEnd = firstSlashEnd === undefined ? undefined : consumeSlash(value, firstSlashEnd);
  if (secondSlashEnd === undefined) {
    return undefined;
  }

  let end = secondSlashEnd;
  while (end < value.length && !isUrlTerminator(value[end])) {
    end += 1;
  }

  const normalizedUrl = value.slice(start, end).replace(/\\+\//g, '/');
  try {
    return { end, host: new URL(normalizedUrl).hostname || '[InvalidUrl]' };
  } catch {
    return { end, host: '[InvalidUrl]' };
  }
}

function redactSensitiveInput(value: string): string {
  let output = '';
  let index = 0;

  while (index < value.length) {
    const url =
      findUrl(value, index) ??
      (value[index] === '"' || value[index] === "'" ? findUrl(value, index + 1) : undefined);
    if (url !== undefined) {
      output += url.host;
      index = url.end;
      continue;
    }

    const sensitiveValue = findProcessEnvironmentValue(value, index) ?? findLabelValue(value, index);
    if (sensitiveValue !== undefined) {
      output += `${value.slice(index, sensitiveValue.valueStart)}[Redacted]`;
      index = consumeSensitiveValue(value, sensitiveValue.valueStart);
      continue;
    }

    output += value[index];
    index += 1;
  }

  return output;
}

function sanitizeDiagnosticText(value: string, secrets: readonly string[]): string {
  return redactSecrets(redactSensitiveInput(value), secrets).replace(/[\r\n]+/g, ' ').trim();
}

function isSafeCause(value: string): boolean {
  return SAFE_CAUSE_CHARACTERS.test(value) && !UNSAFE_CAUSE_LABEL.test(value);
}

function truncateSanitized(value: string, maximumLength: number): string {
  if (value.length <= maximumLength) {
    return value;
  }

  return `${value.slice(0, maximumLength - DIAGNOSTIC_CAUSE_TRUNCATION.length)}${DIAGNOSTIC_CAUSE_TRUNCATION}`;
}

function safeCause(value: string, secrets: readonly string[], fallback: string = REMOTE_FAILURE_CAUSE): string {
  const sanitized = sanitizeDiagnosticText(value, secrets) || 'Unknown error';
  return truncateSanitized(isSafeCause(sanitized) ? sanitized : fallback, MAX_DIAGNOSTIC_CAUSE_LENGTH);
}

function safeCode(value: string, secrets: readonly string[]): string {
  const sanitized = sanitizeDiagnosticText(value, secrets);
  return SAFE_CODE.test(sanitized) ? truncateSanitized(sanitized, MAX_DIAGNOSTIC_FIELD_LENGTH) : 'UNKNOWN';
}

function safeField(value: string | number | boolean, secrets: readonly string[] = []): string {
  const source = String(value);
  if (/[\u0000-\u001F\u007F\\]/.test(source) || /[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/|\\+\/)/.test(source)) {
    return REDACTED_FIELD;
  }

  const sanitized = sanitizeDiagnosticText(source, secrets);
  if (sanitized === REDACTED_FIELD) {
    return REDACTED_FIELD;
  }
  if (!SAFE_FIELD_TOKEN.test(sanitized) || UNSAFE_FIELD_LABEL.test(sanitized)) {
    return REDACTED_FIELD;
  }
  return truncateSanitized(sanitized, MAX_DIAGNOSTIC_FIELD_LENGTH);
}

function safeHost(value: string, secrets: readonly string[] = []): string {
  const candidate = sanitizeDiagnosticText(value, secrets).split(/\s+/, 1)[0] ?? '';

  try {
    const parsed = new URL(`http://${candidate}`);
    if (parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0) {
      return REDACTED_FIELD;
    }
    const host = parsed.port.length > 0 ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return safeField(host, secrets);
  } catch {
    return REDACTED_FIELD;
  }
}

function quoted(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function errorMessage(value: unknown): string {
  const message = textValue(readProperty(value, 'message'));
  if (message.length > 0) {
    return message;
  }

  return textValue(value);
}

function errorCode(value: unknown): string {
  const code = textValue(readProperty(value, 'code'));
  if (code.length > 0) {
    return code;
  }

  const name = textValue(readProperty(value, 'name'));
  return name === 'TimeoutError' || name === 'AbortError' ? 'ETIMEDOUT' : '';
}

function isTimeoutError(value: unknown): boolean {
  const name = textValue(readProperty(value, 'name'));
  return name === 'TimeoutError' || name === 'AbortError';
}

function isActionable(message: string): boolean {
  return message.length > 0 && !GENERIC_MESSAGES.has(message.toLowerCase());
}

export function describeError(error: unknown, secrets: readonly string[]): ErrorDescription {
  const visited = new Set<object | Function>();
  let current: unknown = error;
  let code = '';
  let cause = '';
  let fallbackCause = '';
  let timeout = false;

  for (let depth = 0; current !== undefined && depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (isObjectLike(current)) {
      if (visited.has(current)) {
        break;
      }
      visited.add(current);
    }

    if (code.length === 0) {
      code = errorCode(current);
    }
    timeout ||= isTimeoutError(current);

    const message = errorMessage(current);
    if (message.length > 0) {
      fallbackCause = message;
      if (isActionable(message)) {
        cause = message;
      }
    }

    const next = readProperty(current, 'cause');
    if (next === undefined) {
      break;
    }
    current = next;
  }

  const resolvedCode = timeout ? 'ETIMEDOUT' : code || 'UNKNOWN';

  return {
    code: safeCode(resolvedCode, secrets),
    cause: safeCause(
      cause || fallbackCause || 'Unknown error',
      secrets,
      resolvedCode === 'ETIMEDOUT' ? REMOTE_TIMEOUT_CAUSE : REMOTE_FAILURE_CAUSE,
    ),
  };
}

export function formatStartupDiagnostic({
  version,
  nodeVersion,
  platform,
  arch,
  host,
  timeoutMs,
  maxAttempts,
}: StartupDiagnostic): string {
  return `${DIAGNOSTIC_PREFIX} event=startup version=${safeField(version)} node=${safeField(nodeVersion)} platform=${safeField(platform)} arch=${safeField(arch)} host=${safeHost(host)} timeoutMs=${safeField(timeoutMs)} maxAttempts=${safeField(maxAttempts)}`;
}

export function formatRequestFailure({
  operation,
  host,
  requestId,
  attempt,
  maxAttempts,
  durationMs,
  retry,
  status,
  error,
  secrets,
}: RequestFailureDiagnostic): string {
  const description = describeError(error, secrets);
  const statusField = status === undefined ? '' : ` status=${safeField(status, secrets)}`;

  return `${DIAGNOSTIC_PREFIX} event=request_failed operation=${safeField(operation, secrets)} host=${safeHost(host, secrets)} requestId=${safeField(requestId, secrets)} attempt=${safeField(attempt, secrets)}/${safeField(maxAttempts, secrets)} durationMs=${safeField(durationMs, secrets)} code=${description.code}${statusField} retry=${safeField(retry, secrets)} cause=${quoted(description.cause)}`;
}

export function formatFatalDiagnostic(error: unknown, secrets: readonly string[]): string {
  const description = describeError(error, secrets);
  return `${DIAGNOSTIC_PREFIX} event=startup_failed code=${description.code} cause=${quoted(description.cause)}`;
}
