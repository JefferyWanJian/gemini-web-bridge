const SECRET_PATTERNS = [
  { reason: 'OpenAI / API key (sk-...)', regex: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { reason: 'Google API key (AIza...)', regex: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { reason: 'AWS Access Key (AKIA...)', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { reason: 'Slack Token (xox...)', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { reason: 'Private key block (PEM)', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { reason: 'JWT token', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  {
    reason: 'GitHub PAT',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/
  },
  { reason: 'Bearer token', regex: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*\b/i }
];

export function detectSensitiveSecret(text) {
  for (const rule of SECRET_PATTERNS) {
    if (rule.regex.test(text)) {
      return { matched: true, reason: rule.reason };
    }
  }
  return { matched: false };
}

function extractMessageText(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function formatOpenAIMessagesToPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return '';
  }

  const normalized = messages
    .map((m) => ({
      role: typeof m?.role === 'string' ? m.role : 'user',
      text: extractMessageText(m?.content).trim()
    }))
    .filter((m) => m.text.length > 0);

  if (normalized.length === 0) {
    return '';
  }

  if (normalized.length === 1 && normalized[0].role === 'user') {
    return normalized[0].text;
  }

  return normalized
    .map((m) => {
      const label =
        m.role === 'system' || m.role === 'developer'
          ? 'System'
          : m.role === 'assistant'
            ? 'Assistant'
            : 'User';
      return `[${label}]\n${m.text}`;
    })
    .join('\n\n');
}

export function buildChatCompletionResponse({
  id,
  model,
  content,
  created = Math.floor(Date.now() / 1000),
  attachments,
  attachmentStatus,
  attachmentError
}) {
  const message = {
    role: 'assistant',
    content
  };
  const response = {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: 'stop'
      }
    ],
    usage: {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0
    }
  };
  if (Array.isArray(attachments) && attachments.length > 0) {
    // Explicit, non-standard extension so OpenAI-compatible clients keep
    // reading message.content unchanged while callers can discover files.
    message.attachments = attachments;
    response.attachments = attachments;
  }
  if (typeof attachmentStatus === 'string' && attachmentStatus.trim()) {
    message.attachmentStatus = attachmentStatus;
    response.attachmentStatus = attachmentStatus;
  }
  if (typeof attachmentError === 'string' && attachmentError.trim()) {
    message.attachmentError = attachmentError;
    response.attachmentError = attachmentError;
  }
  return response;
}

export function buildChatCompletionChunk({
  id,
  model,
  delta,
  finishReason = null,
  created = Math.floor(Date.now() / 1000),
  attachments,
  attachmentStatus,
  attachmentError
}) {
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason
      }
    ]
  };
  if (Array.isArray(attachments) && attachments.length > 0) {
    chunk.attachments = attachments;
  }
  if (typeof attachmentStatus === 'string' && attachmentStatus.trim()) {
    chunk.attachmentStatus = attachmentStatus;
  }
  if (typeof attachmentError === 'string' && attachmentError.trim()) {
    chunk.attachmentError = attachmentError;
  }
  return chunk;
}

export function computeIncrementalDelta(previousText, nextText) {
  if (!nextText) return '';
  if (!previousText) return nextText;
  if (nextText.startsWith(previousText)) {
    return nextText.slice(previousText.length);
  }
  // If Gemini revised earlier markdown mid-stream, find longest common prefix
  let i = 0;
  const max = Math.min(previousText.length, nextText.length);
  while (i < max && previousText[i] === nextText[i]) {
    i++;
  }
  return nextText.slice(i);
}
