const CODE_SPLIT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\r\n]+`)/g;
const CURRENCY_PAIR_RE = /(?<![\\$])\$(\d[\d,.]*)(\s+[^$\r\n]{1,64}?\s+)\$(\d[\d,.]*)/g;
export const escapeCurrencyPairs = (s: string) =>
  s.replace(CURRENCY_PAIR_RE, (_m, a: string, mid: string, b: string) => `\\$${a}${mid}\\$${b}`);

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

function normalizeInnerBareMath(expr: string): string {
  return expr.replace(
    /(?<![A-Za-z0-9_])([A-Za-zα-ωΑ-Ω])_([A-Za-z0-9]{1,4})(?![A-Za-z0-9_])/g,
    (_m, b: string, s: string) => `${toLatexBase(b)}_{${s}}`,
  );
}

const BARE_SUP_RE =
  /(?<![A-Za-z0-9_@/.\\])([A-Za-zα-ωΑ-Ω]|\d{1,3})\^(?:\{([^{}\r\n]{1,24})\}|\(([^()\r\n]{1,24})\)|(-?(?:\d{1,3}|[A-Za-z])|\*))(?:_(?:\{([^{}\r\n]{1,24})\}|([A-Za-z0-9]{1,4})))?(?![A-Za-z0-9_/.\\])/g;

const BARE_SUB_RE =
  /(?<![A-Za-z0-9_@/.\\*])([A-Za-zα-ωΑ-Ω])_(?:\{([^{}\r\n]{1,24})\}|([A-Za-z0-9]{1,4}))(?:\^(?:\{([^{}\r\n]{1,16})\}|\(([^()\r\n]{1,16})\)|(-?(?:\d{1,3}|[A-Za-z])|\*))|(\*)(?!\*))?(?![A-Za-z0-9_/.\\])/g;

const BARE_LOG_BASE_RE = /(?<![A-Za-z0-9_@/.\\])log(2|10)(?=\s*\()/g;

export const PLAIN_MATH_TOKEN_RE =
  /(`[^`\r\n]+`|(?<!\\)\$\$[\s\S]+?(?<!\\)\$\$|(?<!\\)\\\[[\s\S]+?(?<!\\)\\\]|(?<!\\)\\\([^\r\n]+?(?<!\\)\\\)|(?<![\\$])\$(?!\s)[^$\r\n]+?(?<!\s)\$(?!\d))/g;

const RICH_MARKDOWN_SYNTAX_RE =
  /(^|\n)\s{0,3}(#{1,6}\s|[-*+]\s|\d+\.\s|>\s?|```|~~~|([-*_])\s*\3\s*\3)|(\*\*|__|~~|`|\[[^\]\r\n]+\]\([^)\r\n]+\)|\|[^\r\n]+\||<https?:|<\/?[a-zA-Z])/;

export function hasRichMarkdownSyntax(content: string): boolean {
  if (!content) return false;
  return RICH_MARKDOWN_SYNTAX_RE.test(content);
}

export function promoteBareMathTokens(segment: string): string {
  if (!segment || (!segment.includes('_') && !segment.includes('^') && !segment.includes('log'))) {
    return segment;
  }

  const parts = segment.split(PROTECTED_PROSE_RE);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1 || !part) return part;
      let out = part;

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

function hasMathTriggerChars(text: string): boolean {
  return (
    text.includes('$') ||
    text.includes('\\(') ||
    text.includes('\\[') ||
    text.includes('\\begin{') ||
    text.includes('_') ||
    text.includes('^') ||
    text.includes('log')
  );
}

export function preprocessLatexDelimiters(markdown: string): string {
  if (!markdown || !hasMathTriggerChars(markdown)) return markdown;

  const segments = markdown.split(CODE_SPLIT_RE);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      let out = escapeCurrencyPairs(seg);
      out = out.replace(/(?<!\\)\\\[([\s\S]+?)(?<!\\)\\\]/g, (_m, body: string) => {
        const trimmed = body.trim();
        return trimmed ? `\n$$\n${trimmed}\n$$\n` : _m;
      });
      out = out.replace(/(?<!\\)\\\(([^\r\n]+?)(?<!\\)\\\)/g, (_m, body: string) => {
        const trimmed = body.trim();
        return trimmed ? `$${trimmed}$` : _m;
      });
      out = promoteBareMathTokens(out);
      return out;
    })
    .join('');
}

const ACTUAL_DOLLAR_MATH_RE =
  /(?<!\\)\$\$[\s\S]+?(?<!\\)\$\$|(?<![\\$])\$(?!\s)[^$\r\n]+?(?<!\s)\$(?!\d)|\\begin\{/;

export function prepareMarkdownMath(markdown: string): { prepared: string; hasMath: boolean } {
  if (!markdown || !hasMathTriggerChars(markdown)) {
    return { prepared: markdown, hasMath: false };
  }
  const prepared = preprocessLatexDelimiters(markdown);
  const segs = prepared.split(CODE_SPLIT_RE);
  let hasMath = false;
  for (let i = 0; i < segs.length; i += 2) {
    if (ACTUAL_DOLLAR_MATH_RE.test(segs[i])) {
      hasMath = true;
      break;
    }
  }
  return { prepared: hasMath ? prepared : markdown, hasMath };
}

export function preparePlainTextMath(text: string): { protectedText: string; hasMath: boolean } {
  if (!text || !hasMathTriggerChars(text)) {
    return { protectedText: text, hasMath: false };
  }
  const protectedText = text
    .split(/(`[^`\r\n]+`)/g)
    .map((seg, idx) => (idx % 2 === 1 ? seg : promoteBareMathTokens(escapeCurrencyPairs(seg))))
    .join('');

  if (
    !protectedText.includes('$') &&
    !protectedText.includes('\\(') &&
    !protectedText.includes('\\[')
  ) {
    return { protectedText: text, hasMath: false };
  }

  let hasMath = false;
  PLAIN_MATH_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAIN_MATH_TOKEN_RE.exec(protectedText)) !== null) {
    const raw = match[0];
    if (!(raw.startsWith('`') && raw.endsWith('`'))) {
      hasMath = true;
      break;
    }
  }
  return { protectedText: hasMath ? protectedText : text, hasMath };
}
