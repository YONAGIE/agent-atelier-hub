import React from 'react';

export {
  PLAIN_MATH_TOKEN_RE,
  escapeCurrencyPairs,
  hasRichMarkdownSyntax,
  prepareMarkdownMath,
  preparePlainTextMath,
  preprocessLatexDelimiters,
  promoteBareMathTokens,
} from '@/lib/mathPure';

const URL_SPLIT_RE = /(https?:\/\/[^\s<>()[\]"']+)/g;
const TRAILING_PUNCT_RE = /[.,;:!?。，、；：！？）》】」』]+$/;

export function renderLinksInPlainSegment(text: string, keyPrefix: string): React.ReactNode {
  if (!text || !text.includes('http')) return text;
  const parts = text.split(URL_SPLIT_RE);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) => {
    if (idx % 2 === 1 && /^https?:\/\//i.test(part)) {
      const cleanUrl = part.replace(TRAILING_PUNCT_RE, '');
      const trailing = part.slice(cleanUrl.length);
      return (
        <React.Fragment key={`${keyPrefix}_u${idx}`}>
          <a href={cleanUrl} target="_blank" rel="noopener noreferrer">
            {cleanUrl}
          </a>
          {trailing}
        </React.Fragment>
      );
    }
    return <React.Fragment key={`${keyPrefix}_t${idx}`}>{part}</React.Fragment>;
  });
}

// ===== Cached On-Demand Lazy Loaders for KaTeX & KaTeX CSS =====
type KatexDefault = typeof import('katex')['default'];

let katexInstance: KatexDefault | null = null;
let katexLoadPromise: Promise<KatexDefault> | null = null;
let katexCssPromise: Promise<unknown> | null = null;

export function ensureKatexCss(): Promise<unknown> {
  if (!katexCssPromise) {
    katexCssPromise = import('katex/dist/katex.min.css');
  }
  return katexCssPromise;
}

export function getLoadedKatex(): KatexDefault | null {
  return katexInstance;
}

export function loadKatex(): Promise<KatexDefault> {
  if (katexInstance) return Promise.resolve(katexInstance);
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([import('katex'), ensureKatexCss()]).then(([mod]) => {
      katexInstance = mod.default;
      return mod.default;
    });
  }
  return katexLoadPromise;
}
