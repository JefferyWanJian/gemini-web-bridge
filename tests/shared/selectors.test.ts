import { describe, it, expect } from 'vitest';
import chatgptHtml from '../fixtures/chatgpt-dom.html?raw';
import geminiHtml from '../fixtures/gemini-dom.html?raw';
import geminiErrorHtml from '../fixtures/gemini-degraded-and-errors.html?raw';
import {
  CHATGPT_SELECTORS,
  GEMINI_SELECTORS,
  queryStrict,
  runDomHealthCheck
} from '../../src/shared/selectors';

function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

describe('2-tier fail-fast DOM selectors & health check', () => {
  it('hits L1 on standard ChatGPT and Gemini fixtures', () => {
    const gptDoc = parseHtml(chatgptHtml);
    const gptHit = queryStrict(gptDoc, CHATGPT_SELECTORS.input, { requireUnique: true });
    expect(gptHit?.level).toBe('L1');

    const gemDoc = parseHtml(geminiHtml);
    const gemHit = queryStrict(gemDoc, GEMINI_SELECTORS.input, { requireUnique: true });
    expect(gemHit?.level).toBe('L1');

    const report = runDomHealthCheck('gemini', gemDoc);
    expect(report.criticalMissing).toEqual([]);
    expect(report.degraded).toBe(false);
  });

  it('falls back to L2 when L1 disappears and marks report as degraded', () => {
    const doc = parseHtml(
      '<main><div contenteditable="true" role="textbox"></div><button type="submit">Go</button></main>'
    );
    const hit = queryStrict(doc, GEMINI_SELECTORS.input, { requireUnique: true });
    expect(hit?.level).toBe('L2');

    const report = runDomHealthCheck('gemini', doc);
    expect(report.degraded).toBe(true);
    expect(report.criticalMissing).toEqual([]);
  });

  it('fails fast on ambiguous L2 matches and ignores hidden elements', () => {
    const errDoc = parseHtml(geminiErrorHtml);
    const ambiguous = queryStrict(errDoc, GEMINI_SELECTORS.input, {
      requireVisible: true,
      requireUnique: true
    });
    expect(ambiguous).toBeNull();

    const alert = queryStrict(errDoc, GEMINI_SELECTORS.errorBanner);
    expect(alert?.level).toBe('L1');
    expect(alert?.element.textContent).toContain('rate limit');
  });
});
