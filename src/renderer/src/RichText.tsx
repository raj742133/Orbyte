// An agent's reply: Markdown as React elements (see MarkdownPreview, no HTML is injected), code blocks with syntax
// colours and Copy, and file names that open in the editor when the project really has that file.
import { memo, useEffect, useState } from 'react';
import { GO_PANE_EVENT } from './app-shortcuts';
import { fileIndex, matchFile, type FileIndex } from './chat-links';
import { tokenizeCode } from './code-highlight';
import type { CodeToken } from './code-tokens';
import { CopyButton } from './CopyButton';
import { MarkdownPreview } from './MarkdownPreview';
import { useApi, useProjectId } from './project-api';
import { OPEN_PATH_EVENT, type OpenPathDetail } from './term-links';

type Api = ReturnType<typeof useApi>;
const TTL = 15_000;
const cache = new Map<string, { at: number; index: Promise<FileIndex | null> }>();

/** The project's file names, shared by all replies on screen and read again at most every 15 s. */
function projectFiles(projectId: string, api: Api): Promise<FileIndex | null> {
  const c = cache.get(projectId);
  if (c && Date.now() - c.at < TTL) return c.index;
  const index = api.workspace.files().then((r) => (r.ok ? fileIndex(r.data.files) : null)).catch(() => null);
  cache.set(projectId, { at: Date.now(), index });
  return index;
}

const ChatCode = memo(function ChatCode({ lang, code }: { lang: string; code: string }) {
  const [done, setDone] = useState<{ code: string; tokens: CodeToken[] } | null>(null);
  useEffect(() => {
    let live = true;
    // Wait until the text stops growing, so a streaming reply is not tokenized on every chunk.
    const t = setTimeout(() => {
      tokenizeCode(code, lang).then((tokens) => live && tokens && setDone({ code, tokens }), () => undefined);
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [code, lang]);
  return (
    <div className="msg-code">
      <div className="code-head">
        <span>{lang || 'code'}</span>
        <CopyButton text={code} />
      </div>
      <pre className="msg-code-pre" tabIndex={0} aria-label={`${lang || 'Code'} block`}>
        {done?.code === code ? done.tokens.map((t, i) => (t.kind ? <span key={i} className={`tok-${t.kind}`}>{t.text}</span> : t.text)) : code}
      </pre>
    </div>
  );
});

export const renderCode = (lang: string, code: string) => <ChatCode lang={lang} code={code} />;

export const RichText = memo(function RichText({ text }: { text: string }) {
  const api = useApi();
  const projectId = useProjectId();
  const [index, setIndex] = useState<FileIndex | null>(null);
  const mentions = /[`\]]/.test(text); // only inline code and links can name a file
  useEffect(() => {
    if (!mentions) return;
    let live = true;
    void projectFiles(projectId, api).then((i) => live && setIndex(i));
    return () => {
      live = false;
    };
  }, [mentions, projectId, api, text]);

  return (
    <MarkdownPreview
      chat
      source={text}
      path=""
      renderCode={renderCode}
      matchFile={index ? (ref) => matchFile(ref, index) : undefined}
      onOpenFile={(path, line) => {
        const detail: OpenPathDetail = { projectId, path, ...(line ? { line } : {}) };
        window.dispatchEvent(new CustomEvent(OPEN_PATH_EVENT, { detail }));
      }}
      onOpenUrl={(url) => {
        void api.web?.go({ input: url });
        window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { projectId, area: 'browser' } }));
      }}
    />
  );
});
