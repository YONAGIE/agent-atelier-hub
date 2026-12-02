import React from 'react';
import katex from 'katex';

const KATEX_OPTS = {
  throwOnError: false,
  strict: 'ignore' as const,
  trust: false,
};

const CODE_SPLIT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\r\n]+`)/g;
const CURRENCY_PAIR_RE = /(?<![\\$])\$(\d[\d,.]*)(\s+[^$\r\n]{1,64}?\s+)\$(\d[\d,.]*)/g;
const escapeCurrencyPairs = (s: string) =>
  s.replace(CURRENCY_PAIR_RE, (_m, a: string, mid: string, b: string) => `\\$${a}${mid}\\$${b}`);
const URL_SPLIT_RE = /(https?:\/\/[^\s<>()[\]"']+)/g;
const TRAILING_PUNCT_RE = /[.,;:!?。，、；：！？）》】」』]+$/;

/**
 * Normalizes LaTeX math delimiters (`\(...\)` -> `$...$`, `\[...\]` -> `$$...$$`)
 * outside fenced/inline code blocks so `remark-math` + `rehype-katex` compiles all
 * standard LaTeX math written by humans or AIs, while protecting literal dollar prices.
 */
export function preprocessLatexDelimiters(markdown: string): string {
  if (!markdown) return markdown;
  if (!markdown.includes('$') && !markdown.includes('\\(') && !markdown.includes('\\[')) {
    return markdown;
  }

  const segments = markdown.split(CODE_SPLIT_RE);
  return segments
    .map((seg, idx) => {
      // Odd indices are fenced code blocks or inline code spans — never touch them
      if (idx % 2 === 1) return seg;

      let out = seg;
      // Protect obvious currency spans like "$50 到 $100" from being parsed as inline math
      out = escapeCurrencyPairs(out);
      // Convert display math \[ ... \] -> block $$ ... $$
      out = out.replace(/(?<!\\)\\\[([\s\S]+?)(?<!\\)\\\]/g, (_m, body: string) => {
        const trimmed = body.trim();
        return trimmed ? `\n$$\n${trimmed}\n$$\n` : _m;
      });
      // Convert inline math \( ... \) -> $...$
      out = out.replace(/(?<!\\)\\\(([^\r\n]+?)(?<!\\)\\\)/g, (_m, body: string) => {
        const trimmed = body.trim();
        return trimmed ? `$${trimmed}$` : _m;
      });
      return out;
    })
    .join('');
}

function renderLinksInPlainSegment(text: string, keyPrefix: string): React.ReactNode {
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

// Linear tokenizer for plain-text messages: code spans, display math, inline math
const PLAIN_MATH_TOKEN_RE =
  /(`[^`\r\n]+`|(?<!\\)\$\$[\s\S]+?(?<!\\)\$\$|(?<!\\)\\\[[\s\S]+?(?<!\\)\\\]|(?<!\\)\\\([^\r\n]+?(?<!\\)\\\)|(?<![\\$])\$(?!\s)[^$\r\n]+?(?<!\s)\$(?!\d))/g;

/**
 * Renders plain-text messages (`contentFormat === 'text'`, including both human messages
 * and historical stored messages) with full KaTeX math compilation and clickable new-tab URLs,
 * while preserving exact plain-text whitespace and never turning `#` or `*` into Markdown.
 */
export function renderPlainTextWithMathAndLinks(text: string): React.ReactNode {
  if (!text) return text;
  const hasMath = text.includes('$') || text.includes('\\(') || text.includes('\\[');
  if (!hasMath) {
    return renderLinksInPlainSegment(text, 'p');
  }

  const protectedText = escapeCurrencyPairs(text);
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let tokenIndex = 0;

  PLAIN_MATH_TOKEN_RE.lastIndex = 0;
  while ((match = PLAIN_MATH_TOKEN_RE.exec(protectedText)) !== null) {
    const start = match.index;
    const raw = match[0];

    if (start > lastIdx) {
      const before = protectedText.slice(lastIdx, start).replace(/\\\$/g, '$');
      nodes.push(
        <React.Fragment key={`txt_${tokenIndex++}`}>
          {renderLinksInPlainSegment(before, `s${tokenIndex}`)}
        </React.Fragment>,
      );
    }

    if (raw.startsWith('`') && raw.endsWith('`')) {
      nodes.push(
        <React.Fragment key={`code_${tokenIndex++}`}>{raw.replace(/\\\$/g, '$')}</React.Fragment>,
      );
    } else if (
      (raw.startsWith('$$') && raw.endsWith('$$')) ||
      (raw.startsWith('\\[') && raw.endsWith('\\]'))
    ) {
      const expr = raw.slice(2, -2).trim();
      const html = katex.renderToString(expr, { ...KATEX_OPTS, displayMode: true });
      nodes.push(
        <div
          key={`dm_${tokenIndex++}`}
          className="hub-katex-block"
          dangerouslySetInnerHTML={{ __html: html }}
        />,
      );
    } else if (raw.startsWith('\\(') && raw.endsWith('\\)')) {
      const expr = raw.slice(2, -2).trim();
      const html = katex.renderToString(expr, { ...KATEX_OPTS, displayMode: false });
      nodes.push(
        <span
          key={`im_${tokenIndex++}`}
          className="hub-katex-inline"
          dangerouslySetInnerHTML={{ __html: html }}
        />,
      );
    } else if (raw.startsWith('$') && raw.endsWith('$')) {
      const expr = raw.slice(1, -1).trim();
      const html = katex.renderToString(expr, { ...KATEX_OPTS, displayMode: false });
      nodes.push(
        <span
          key={`im_${tokenIndex++}`}
          className="hub-katex-inline"
          dangerouslySetInnerHTML={{ __html: html }}
        />,
      );
    } else {
      nodes.push(<React.Fragment key={`raw_${tokenIndex++}`}>{raw}</React.Fragment>);
    }

    lastIdx = start + raw.length;
  }

  if (lastIdx < protectedText.length) {
    const rest = protectedText.slice(lastIdx).replace(/\\\$/g, '$');
    nodes.push(
      <React.Fragment key={`tail_${tokenIndex++}`}>
        {renderLinksInPlainSegment(rest, `e${tokenIndex}`)}
      </React.Fragment>,
    );
  }

  return nodes;
}
