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

// Segments inside non-code text that must NEVER be touched by bare-math promotion:
// existing math blocks/inlines, Markdown links, raw URLs, and Windows/Unix paths.
const PROTECTED_PROSE_RE =
  /((?<!\\)\$\$[\s\S]+?(?<!\\)\$\$|(?<!\\)\\\[[\s\S]+?(?<!\\)\\\]|(?<!\\)\\\([^\r\n]+?(?<!\\)\\\)|(?<![\\$])\$(?!\s)[^$\r\n]+?(?<!\s)\$(?!\d)|\[[^\]\r\n]+\]\([^)\r\n]+\)|https?:\/\/[^\s<>()[\]"']+|[A-Za-z]:\\[^\s"'`]+|[\w\u4e00-\u9fa5.-]+(?:\\[\w\u4e00-\u9fa5.-]+)+)/g;

const GREEK_LATEX_MAP: Record<string, string> = {
  α: '\\alpha',
  β: '\\beta',
  γ: '\\gamma',
  δ: '\\delta',
  ε: '\\epsilon',
  ζ: '\\zeta',
  η: '\\eta',
  θ: '\\theta',
  λ: '\\lambda',
  μ: '\\mu',
  ν: '\\nu',
  ξ: '\\xi',
  π: '\\pi',
  ρ: '\\rho',
  σ: '\\sigma',
  τ: '\\tau',
  φ: '\\phi',
  χ: '\\chi',
  ψ: '\\psi',
  ω: '\\omega',
  Γ: '\\Gamma',
  Δ: '\\Delta',
  Θ: '\\Theta',
  Λ: '\\Lambda',
  Ξ: '\\Xi',
  Π: '\\Pi',
  Σ: '\\Sigma',
  Φ: '\\Phi',
  Ψ: '\\Psi',
  Ω: '\\Omega',
};

function toLatexBase(ch: string): string {
  return GREEK_LATEX_MAP[ch] || ch;
}

/**
 * Formats bare sub/superscript tokens inside an already-identified math exponent like `2^(i_cut)` -> `i_{cut}`.
 */
function normalizeInnerBareMath(expr: string): string {
  return expr.replace(
    /(?<![A-Za-z0-9_])([A-Za-zα-ωΑ-Ω])_([A-Za-z0-9]{1,4})(?![A-Za-z0-9_])/g,
    (_m, b: string, s: string) => `${toLatexBase(b)}_{${s}}`,
  );
}

// 1. Base with parenthesized/braced/simple superscript (and optional subscript):
//    e.g. `2^(i_cut)`, `P^2`, `2^-d`, `10^{-6}`, `10^-6`, `x^n`, `u^*`
const BARE_SUP_RE =
  /(?<![A-Za-z0-9_@/.\\])([A-Za-zα-ωΑ-Ω]|\d{1,3})\^(?:\{([^{}\r\n]{1,24})\}|\(([^()\r\n]{1,24})\)|(-?(?:\d{1,3}|[A-Za-z])|\*))(?:_(?:\{([^{}\r\n]{1,24})\}|([A-Za-z0-9]{1,4})))?(?![A-Za-z0-9_/.\\])/g;

// 2. Single-letter base with subscript + optional superscript (`^*`, `^{2}`, or bare trailing `*` as in `i_cut*`):
//    e.g. `i_cut*`, `i_cut^*`, `i_cut`, `P_e`, `u_c`, `u_c2`, `λ_k`
const BARE_SUB_RE =
  /(?<![A-Za-z0-9_@/.\\*])([A-Za-zα-ωΑ-Ω])_(?:\{([^{}\r\n]{1,24})\}|([A-Za-z0-9]{1,4}))(?:\^(?:\{([^{}\r\n]{1,16})\}|\(([^()\r\n]{1,16})\)|(-?(?:\d{1,3}|[A-Za-z])|\*))|(\*)(?!\*))?(?![A-Za-z0-9_/.\\])/g;

// 3. Common bare base-subscript log functions: `log2(...)`, `log10(...)`
const BARE_LOG_BASE_RE = /(?<![A-Za-z0-9_@/.\\])log(2|10)(?=\s*\()/g;

/**
 * Promotes bare academic math shorthand written without `$...$`
 * (such as `i_cut*`, `2^(i_cut)`, `2^-d`, `P^2`, `P_e`, `u_c`, `u_c2`, `log2(...)`, `λ_k`)
 * into `$...$` while strictly leaving multi-letter snake_case (`hub_update_status`, `user_id`),
 * member IDs (`m_mx5wve1i_5cb5`), filenames (`a_1.png`), `@mentions`, URLs,
 * paths (`一轮调研\新起点`), bold/italic `**...**`, and code spans completely untouched.
 */
export function promoteBareMathTokens(segment: string): string {
  if (!segment || (!segment.includes('_') && !segment.includes('^') && !segment.includes('log'))) {
    return segment;
  }

  const parts = segment.split(PROTECTED_PROSE_RE);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1 || !part) return part;
      let out = part;

      // Run BARE_SUP_RE FIRST so `2^(i_cut)` is captured as a whole `$2^{i_{cut}}$`
      // instead of promoting `i_cut` inside parentheses first!
      out = out.replace(
        BARE_SUP_RE,
        (
          _m,
          rawBase: string,
          bracedSup?: string,
          parenSup?: string,
          plainSup?: string,
          bracedSub?: string,
          plainSub?: string,
        ) => {
          const base = toLatexBase(rawBase);
          const rawSup = bracedSup ?? (parenSup ? normalizeInnerBareMath(parenSup) : plainSup) ?? '';
          const sub = bracedSub ?? plainSub ?? '';
          return `$${base}^{${rawSup}}${sub ? `_{${sub}}` : ''}$`;
        },
      );

      // Next split out newly created `$...$` before running BARE_SUB_RE & BARE_LOG_BASE_RE
      const subParts = out.split(/((?<![\\$])\$(?!\s)[^$\r\n]+?(?<!\s)\$(?!\d))/g);
      out = subParts
        .map((sp, sIdx) => {
          if (sIdx % 2 === 1 || !sp) return sp;
          let sOut = sp;
          sOut = sOut.replace(
            BARE_SUB_RE,
            (
              _m,
              rawBase: string,
              bracedSub?: string,
              plainSub?: string,
              bracedSup?: string,
              parenSup?: string,
              plainSup?: string,
              bareStar?: string,
            ) => {
              const base = toLatexBase(rawBase);
              const sub = bracedSub ?? plainSub ?? '';
              const sup =
                bracedSup ??
                (parenSup ? normalizeInnerBareMath(parenSup) : plainSup) ??
                (bareStar ? '*' : '');
              return `$${base}_{${sub}}${sup ? `^{${sup}}` : ''}$`;
            },
          );
          sOut = sOut.replace(BARE_LOG_BASE_RE, (_m, logBase: string) => `$\\log_{${logBase}}$`);
          return sOut;
        })
        .join('');

      return out;
    })
    .join('');
}

/**
 * Normalizes LaTeX math delimiters (`\(...\)` -> `$...$`, `\[...\]` -> `$$...$$`)
 * and promotes bare sub/superscript math tokens (`i_cut*`, `2^(i_cut)`, `P_e`, `u_c`, `u_c2`)
 * outside fenced/inline code blocks so `remark-math` + `rehype-katex` compiles all
 * math written by humans or AIs, while protecting literal dollar prices and code.
 */
export function preprocessLatexDelimiters(markdown: string): string {
  if (!markdown) return markdown;
  if (
    !markdown.includes('$') &&
    !markdown.includes('\\(') &&
    !markdown.includes('\\[') &&
    !markdown.includes('_') &&
    !markdown.includes('^') &&
    !markdown.includes('log')
  ) {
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
      // Promote bare academic math tokens (e.g. i_cut*, 2^(i_cut), 2^-d, P_e, u_c, u_c2, log2)
      out = promoteBareMathTokens(out);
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
 * and historical stored messages) with full KaTeX math compilation (including bare `u_c` / `i_cut*`)
 * and clickable new-tab URLs, while preserving exact plain-text whitespace.
 */
export function renderPlainTextWithMathAndLinks(text: string): React.ReactNode {
  if (!text) return text;
  const maybeMath =
    text.includes('$') ||
    text.includes('\\(') ||
    text.includes('\\[') ||
    text.includes('_') ||
    text.includes('^') ||
    text.includes('log');
  if (!maybeMath) {
    return renderLinksInPlainSegment(text, 'p');
  }

  // Protect inline code spans before currency protection & bare-math promotion
  const protectedText = text
    .split(/(`[^`\r\n]+`)/g)
    .map((seg, idx) => (idx % 2 === 1 ? seg : promoteBareMathTokens(escapeCurrencyPairs(seg))))
    .join('');

  if (
    !protectedText.includes('$') &&
    !protectedText.includes('\\(') &&
    !protectedText.includes('\\[')
  ) {
    return renderLinksInPlainSegment(text, 'p');
  }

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
