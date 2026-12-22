import React, { useEffect, useMemo, useState } from 'react';
import {
  PLAIN_MATH_TOKEN_RE,
  getLoadedKatex,
  loadKatex,
  preparePlainTextMath,
  renderLinksInPlainSegment,
} from '@/lib/mathDetect';

export {
  hasRichMarkdownSyntax,
  prepareMarkdownMath,
  preprocessLatexDelimiters,
  promoteBareMathTokens,
  renderLinksInPlainSegment,
} from '@/lib/mathDetect';

const KATEX_OPTS = {
  throwOnError: false,
  strict: 'ignore' as const,
  trust: false,
};

function renderWithKatex(
  protectedText: string,
  katexMod: NonNullable<ReturnType<typeof getLoadedKatex>>,
): React.ReactNode {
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
      const html = katexMod.renderToString(expr, { ...KATEX_OPTS, displayMode: true });
      nodes.push(
        <div
          key={`dm_${tokenIndex++}`}
          className="hub-katex-block"
          dangerouslySetInnerHTML={{ __html: html }}
        />,
      );
    } else if (raw.startsWith('\\(') && raw.endsWith('\\)')) {
      const expr = raw.slice(2, -2).trim();
      const html = katexMod.renderToString(expr, { ...KATEX_OPTS, displayMode: false });
      nodes.push(
        <span
          key={`im_${tokenIndex++}`}
          className="hub-katex-inline"
          dangerouslySetInnerHTML={{ __html: html }}
        />,
      );
    } else if (raw.startsWith('$') && raw.endsWith('$')) {
      const expr = raw.slice(1, -1).trim();
      const html = katexMod.renderToString(expr, { ...KATEX_OPTS, displayMode: false });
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

/**
 * Renders plain-text messages with clickable new-tab URLs and true on-demand KaTeX math compilation.
 * Messages without math tokens NEVER trigger downloading the 540 KB KaTeX chunk or its CSS/fonts.
 */
export const PlainTextWithMath = React.memo(function PlainTextWithMath({ text }: { text: string }) {
  const prepared = useMemo(() => preparePlainTextMath(text), [text]);
  const [katexMod, setKatexMod] = useState(() => (prepared.hasMath ? getLoadedKatex() : null));

  useEffect(() => {
    if (!prepared.hasMath) return;
    const loaded = getLoadedKatex();
    if (loaded) {
      setKatexMod(loaded);
      return;
    }
    let alive = true;
    void loadKatex().then((mod) => {
      if (alive) setKatexMod(mod);
    });
    return () => {
      alive = false;
    };
  }, [prepared.hasMath]);

  if (!prepared.hasMath || !katexMod) {
    return <>{renderLinksInPlainSegment(text, 'p')}</>;
  }
  return <>{renderWithKatex(prepared.protectedText, katexMod)}</>;
});
