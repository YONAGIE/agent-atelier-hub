import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';
import { ensureKatexCss, prepareMarkdownMath } from '@/lib/mathDetect';
import { copyToClipboard } from '@/lib/utils';

type Pluggable = unknown;

// Cached dynamic plugin loaders — neither KaTeX (543 KB) nor highlight.js (170 KB)
// is ever downloaded until a rendered Markdown message actually contains math or fenced code.
let mathPluginsLoaded: { remarkMath: Pluggable; rehypeKatex: Pluggable } | null = null;
let mathPluginsPromise: Promise<{ remarkMath: Pluggable; rehypeKatex: Pluggable }> | null = null;

function loadMathPlugins() {
  if (mathPluginsLoaded) return Promise.resolve(mathPluginsLoaded);
  if (!mathPluginsPromise) {
    mathPluginsPromise = Promise.all([
      import('remark-math'),
      import('rehype-katex'),
      ensureKatexCss(),
    ]).then(([rm, rk]) => {
      mathPluginsLoaded = { remarkMath: rm.default, rehypeKatex: rk.default };
      return mathPluginsLoaded;
    });
  }
  return mathPluginsPromise;
}

let highlightPluginLoaded: Pluggable | null = null;
let highlightPluginPromise: Promise<Pluggable> | null = null;

function loadHighlightPlugin() {
  if (highlightPluginLoaded) return Promise.resolve(highlightPluginLoaded);
  if (!highlightPluginPromise) {
    highlightPluginPromise = import('rehype-highlight').then((mod) => {
      highlightPluginLoaded = mod.default;
      return highlightPluginLoaded;
    });
  }
  return highlightPluginPromise;
}

const REMARK_BASE: Pluggable[] = [remarkGfm];
const REHYPE_EMPTY: Pluggable[] = [];
const KATEX_PLUGIN_OPTS = { throwOnError: false, strict: 'ignore' as const };

function CodeBlock({
  className,
  children,
  onCopied,
}: {
  className?: string;
  children?: React.ReactNode;
  onCopied: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const langMatch = /language-([\w-]+)/.exec(className || '');
  const lang = langMatch?.[1] || '';

  const handleCopy = async () => {
    const raw = preRef.current?.innerText || '';
    if (await copyToClipboard(raw)) {
      setCopied(true);
      onCopied();
      setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="group/code relative my-2">
      <div className="flex items-center justify-between rounded-t-[13px] border border-b-0 border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1 text-[11px] text-[var(--text-tertiary)]">
        <span className="font-mono uppercase">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre ref={preRef} className="!mt-0 !rounded-t-none">
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
}

export interface RichMarkdownBodyProps {
  content: string;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

const RichMarkdownBody = React.memo(function RichMarkdownBody({
  content,
  onToast,
}: RichMarkdownBodyProps) {
  const { prepared, hasMath } = useMemo(() => prepareMarkdownMath(content), [content]);
  const hasCode = useMemo(() => content.includes('```') || content.includes('~~~'), [content]);

  const [mathPlugins, setMathPlugins] = useState(() => (hasMath ? mathPluginsLoaded : null));
  const [highlightPlugin, setHighlightPlugin] = useState(() => (hasCode ? highlightPluginLoaded : null));

  useEffect(() => {
    if (!hasMath) return;
    if (mathPluginsLoaded) {
      setMathPlugins(mathPluginsLoaded);
      return;
    }
    let alive = true;
    void loadMathPlugins().then((loaded) => {
      if (alive) setMathPlugins(loaded);
    });
    return () => {
      alive = false;
    };
  }, [hasMath]);

  useEffect(() => {
    if (!hasCode) return;
    if (highlightPluginLoaded) {
      setHighlightPlugin(() => highlightPluginLoaded);
      return;
    }
    let alive = true;
    void loadHighlightPlugin().then((loaded) => {
      if (alive) setHighlightPlugin(() => loaded);
    });
    return () => {
      alive = false;
    };
  }, [hasCode]);

  const remarkPlugins = useMemo(
    () => (hasMath && mathPlugins ? [remarkGfm, mathPlugins.remarkMath] : REMARK_BASE),
    [hasMath, mathPlugins],
  );

  const rehypePlugins = useMemo(() => {
    const list: Pluggable[] = [];
    if (hasMath && mathPlugins) {
      list.push([mathPlugins.rehypeKatex, KATEX_PLUGIN_OPTS]);
    }
    if (hasCode && highlightPlugin) {
      list.push(highlightPlugin);
    }
    return list.length > 0 ? list : REHYPE_EMPTY;
  }, [hasMath, mathPlugins, hasCode, highlightPlugin]);

  const components = useMemo(
    () => ({
      a: ({
        href,
        children,
        ...rest
      }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { children?: React.ReactNode }) => {
        const cleanHref = typeof href === 'string' ? href.trim() : '';
        const isSafe = /^(https?:|mailto:)/i.test(cleanHref);
        if (!isSafe) {
          return <span className="underline decoration-dotted">{children}</span>;
        }
        const isHttp = /^https?:/i.test(cleanHref);
        return (
          <a
            {...rest}
            href={cleanHref}
            target={isHttp ? '_blank' : undefined}
            rel={isHttp ? 'noopener noreferrer' : undefined}
          >
            {children}
          </a>
        );
      },
      pre: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
      code: ({
        className,
        children,
        ...rest
      }: React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }) => {
        const isMath = Boolean(className && /\blanguage-math\b|\bmath-/.test(className));
        const isBlock = !isMath && (Boolean(className) || String(children).includes('\n'));
        if (isBlock) {
          return (
            <CodeBlock className={className} onCopied={() => onToast('代码已复制', 'success')}>
              {children}
            </CodeBlock>
          );
        }
        return (
          <code className={className} {...rest}>
            {children}
          </code>
        );
      },
    }),
    [onToast],
  );

  return (
    <ReactMarkdown
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      remarkPlugins={remarkPlugins as any}
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rehypePlugins={rehypePlugins as any}
      components={components}
    >
      {prepared}
    </ReactMarkdown>
  );
});

export default RichMarkdownBody;
