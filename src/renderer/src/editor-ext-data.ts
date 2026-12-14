// Pure data and helpers for the editor extensions (editor-extensions.ts): no Monaco import, so unit tests and the
// main-process typecheck can load it.
import { TAILWIND_COLORS } from './tailwind-colors';

// ---------------------------------------------------------------- ES7+ React/Redux snippets
export const REACT_SNIPPETS: readonly { prefix: string; label: string; body: string }[] = [
  { prefix: 'rafce', label: 'React arrow function component, export default', body: "const ${1:${TM_FILENAME_BASE}} = () => {\n  return <div>${0:$1}</div>;\n};\n\nexport default $1;\n" },
  { prefix: 'rfce', label: 'React function component, export default', body: "function ${1:${TM_FILENAME_BASE}}() {\n  return <div>${0:$1}</div>;\n}\n\nexport default $1;\n" },
  { prefix: 'rfc', label: 'React function component, exported', body: "export default function ${1:${TM_FILENAME_BASE}}() {\n  return <div>${0:$1}</div>;\n}\n" },
  { prefix: 'rafc', label: 'React arrow function component, named export', body: "export const ${1:${TM_FILENAME_BASE}} = () => {\n  return <div>${0:$1}</div>;\n};\n" },
  { prefix: 'rafcp', label: 'React arrow component with props type', body: "type ${1:${TM_FILENAME_BASE}}Props = {\n  $2\n};\n\nexport const $1 = ({ $3 }: $1Props) => {\n  return <div>$0</div>;\n};\n" },
  { prefix: 'imr', label: "import React from 'react'", body: "import React from 'react';\n" },
  { prefix: 'imrs', label: 'import React, { useState }', body: "import React, { useState } from 'react';\n" },
  { prefix: 'imrse', label: 'import React, { useState, useEffect }', body: "import React, { useState, useEffect } from 'react';\n" },
  { prefix: 'imp', label: 'import module', body: "import ${2:moduleName} from '${1:module}';\n" },
  { prefix: 'imd', label: 'import { destructured }', body: "import { $2 } from '${1:module}';\n" },
  { prefix: 'us', label: 'useState', body: 'const [${1:state}, set${1/(.*)/${1:/capitalize}/}] = useState(${2:initialState});' },
  { prefix: 'uef', label: 'useEffect', body: 'useEffect(() => {\n  $1\n}, [${2}]);' },
  { prefix: 'ucb', label: 'useCallback', body: 'const ${1:fn} = useCallback(($2) => {\n  $3\n}, [$4]);' },
  { prefix: 'umm', label: 'useMemo', body: 'const ${1:value} = useMemo(() => ${2}, [$3]);' },
  { prefix: 'urf', label: 'useRef', body: 'const ${1:ref} = useRef(${2:null});' },
  { prefix: 'uctx', label: 'useContext', body: 'const ${1:value} = useContext(${2:Context});' },
  { prefix: 'ured', label: 'useReducer', body: 'const [${1:state}, ${2:dispatch}] = useReducer(${3:reducer}, ${4:initialState});' },
  { prefix: 'rxslice', label: 'Redux Toolkit slice', body: "import { createSlice } from '@reduxjs/toolkit';\n\nconst initialState = {\n  $2\n};\n\nconst ${1:name}Slice = createSlice({\n  name: '$1',\n  initialState,\n  reducers: {\n    $0\n  },\n});\n\nexport const {} = $1Slice.actions;\nexport default $1Slice.reducer;\n" },
  { prefix: 'rxstore', label: 'Redux Toolkit store', body: "import { configureStore } from '@reduxjs/toolkit';\n\nexport const store = configureStore({\n  reducer: {\n    $0\n  },\n});\n" },
  { prefix: 'useSel', label: 'useSelector', body: 'const ${1:value} = useSelector((state) => state.${2});' },
  { prefix: 'useDis', label: 'useDispatch', body: 'const dispatch = useDispatch();' },
  { prefix: 'clg', label: 'console.log', body: 'console.log($1);' },
  { prefix: 'clo', label: 'console.log object', body: "console.log('${1:obj}', ${1:obj});" },
  { prefix: 'enf', label: 'export named arrow function', body: 'export const ${1:name} = (${2}) => {\n  $0\n};' },
  { prefix: 'edf', label: 'export default function', body: 'export default function ${1:name}(${2}) {\n  $0\n}' },
];

// ---------------------------------------------------------------- Auto Rename Tag (linked editing)
interface TagRef {
  name: string;
  start: number; // offset of the tag name
  end: number;
  closing: boolean;
  selfClosing: boolean;
}
const TAG_RE = /<(\/?)([A-Za-z][\w.:-]*)(?=[\s/>])(?:[^<>"'{}]|"[^"]*"|'[^']*'|\{[^{}]*\})*?(\/?)>/g;
const MAX_TAG_TEXT = 300_000;

export function scanTags(text: string): TagRef[] {
  const out: TagRef[] = [];
  if (text.length > MAX_TAG_TEXT) return out;
  TAG_RE.lastIndex = 0;
  for (let m = TAG_RE.exec(text); m; m = TAG_RE.exec(text)) {
    const start = m.index + 1 + m[1]!.length;
    out.push({ name: m[2]!, start, end: start + m[2]!.length, closing: m[1] === '/', selfClosing: m[3] === '/' });
  }
  return out;
}

/** The tag name under `offset` and its partner's name, as [start, end) offset pairs; null when there is no pair. */
export function matchingTag(text: string, offset: number): [[number, number], [number, number]] | null {
  const tags = scanTags(text);
  const i = tags.findIndex((t) => offset >= t.start && offset <= t.end);
  if (i < 0) return null;
  const t = tags[i]!;
  if (t.selfClosing) return null;
  let depth = 0;
  if (!t.closing) {
    for (let j = i + 1; j < tags.length; j++) {
      const u = tags[j]!;
      if (u.name !== t.name || u.selfClosing) continue;
      if (!u.closing) depth++;
      else if (depth === 0) return [[t.start, t.end], [u.start, u.end]];
      else depth--;
    }
  } else {
    for (let j = i - 1; j >= 0; j--) {
      const u = tags[j]!;
      if (u.name !== t.name || u.selfClosing) continue;
      if (u.closing) depth++;
      else if (depth === 0) return [[u.start, u.end], [t.start, t.end]];
      else depth--;
    }
  }
  return null;
}

// ---------------------------------------------------------------- Path IntelliSense
export const PATH_RE = /(['"`])((?:\.{1,2}\/|\/)[^'"`\n]*)$/;

/** Folder to list for a typed path in a file: workspace-relative, or null when it leaves the workspace. Pure. */
export function resolveTypedDir(filePath: string, typed: string): string | null {
  const dirOfTyped = typed.slice(0, typed.lastIndexOf('/') + 1);
  const base = typed.startsWith('/') ? [] : filePath.split('/').slice(0, -1);
  const parts = [...base];
  for (const seg of dirOfTyped.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join('/');
}

// ---------------------------------------------------------------- Tailwind classes
const SPACING = ['0', 'px', '0.5', '1', '1.5', '2', '2.5', '3', '3.5', '4', '5', '6', '7', '8', '9', '10', '11', '12', '14', '16', '20', '24', '28', '32', '36', '40', '44', '48', '52', '56', '60', '64', '72', '80', '96'];
const SIZES = [...SPACING, 'auto', 'full', 'screen', 'min', 'max', 'fit', '1/2', '1/3', '2/3', '1/4', '3/4'];
const SHADES = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'];
const COLOR_PREFIXES = ['text', 'bg', 'border', 'ring', 'outline', 'from', 'via', 'to', 'fill', 'stroke', 'divide', 'placeholder', 'accent', 'caret', 'decoration', 'shadow'];
const STATIC = (
  'block inline-block inline flex inline-flex grid inline-grid hidden contents table flow-root ' +
  'flex-row flex-col flex-row-reverse flex-col-reverse flex-wrap flex-nowrap flex-1 flex-auto flex-initial flex-none grow grow-0 shrink shrink-0 ' +
  'items-start items-center items-end items-stretch items-baseline justify-start justify-center justify-end justify-between justify-around justify-evenly ' +
  'self-auto self-start self-center self-end self-stretch content-center content-between place-items-center place-content-center ' +
  'static fixed absolute relative sticky inset-0 top-0 right-0 bottom-0 left-0 z-0 z-10 z-20 z-30 z-40 z-50 ' +
  'overflow-auto overflow-hidden overflow-scroll overflow-visible overflow-x-auto overflow-y-auto truncate text-ellipsis whitespace-nowrap break-words ' +
  'text-xs text-sm text-base text-lg text-xl text-2xl text-3xl text-4xl text-5xl text-6xl font-thin font-light font-normal font-medium font-semibold font-bold font-extrabold font-black ' +
  'text-left text-center text-right text-justify uppercase lowercase capitalize italic underline line-through no-underline leading-none leading-tight leading-snug leading-normal leading-relaxed leading-loose tracking-tight tracking-normal tracking-wide ' +
  'rounded-none rounded-sm rounded rounded-md rounded-lg rounded-xl rounded-2xl rounded-3xl rounded-full border border-0 border-2 border-4 border-t border-b border-l border-r border-dashed border-dotted border-none ' +
  'shadow-sm shadow shadow-md shadow-lg shadow-xl shadow-2xl shadow-inner shadow-none ring ring-0 ring-1 ring-2 ring-4 ring-inset ' +
  'opacity-0 opacity-25 opacity-50 opacity-75 opacity-100 cursor-pointer cursor-default cursor-not-allowed pointer-events-none select-none ' +
  'transition transition-all transition-colors transition-opacity transition-transform duration-75 duration-150 duration-200 duration-300 duration-500 ease-in ease-out ease-in-out ' +
  'transform scale-95 scale-100 scale-105 rotate-45 rotate-90 rotate-180 translate-x-0 -translate-x-1/2 -translate-y-1/2 animate-spin animate-ping animate-pulse animate-bounce ' +
  'grid-cols-1 grid-cols-2 grid-cols-3 grid-cols-4 grid-cols-5 grid-cols-6 grid-cols-12 col-span-1 col-span-2 col-span-3 col-span-full grid-rows-1 grid-rows-2 grid-rows-3 ' +
  'object-cover object-contain aspect-square aspect-video container mx-auto sr-only not-sr-only backdrop-blur blur-sm blur list-none list-disc list-decimal'
).split(' ');
const SPACING_PREFIXES = ['p', 'px', 'py', 'pt', 'pr', 'pb', 'pl', 'm', 'mx', 'my', 'mt', 'mr', 'mb', 'ml', 'gap', 'gap-x', 'gap-y', 'space-x', 'space-y', 'inset', 'top', 'right', 'bottom', 'left'];
const SIZE_PREFIXES = ['w', 'h', 'min-w', 'min-h', 'max-w', 'max-h', 'size', 'basis'];

let tailwindItems: { label: string; color?: string }[] | null = null;
export function tailwindClasses(): { label: string; color?: string }[] {
  if (tailwindItems) return tailwindItems;
  const out: { label: string; color?: string }[] = STATIC.map((label) => ({ label }));
  for (const p of SPACING_PREFIXES) for (const v of SPACING) out.push({ label: `${p}-${v}` });
  for (const p of SIZE_PREFIXES) for (const v of SIZES) out.push({ label: `${p}-${v}` });
  for (const p of COLOR_PREFIXES) {
    for (const c of ['white', 'black', 'transparent', 'current', 'inherit']) out.push({ label: `${p}-${c}`, ...(c === 'white' ? { color: '#ffffff' } : c === 'black' ? { color: '#000000' } : {}) });
    for (const [name, shades] of Object.entries(TAILWIND_COLORS)) for (const s of SHADES) if (shades[s]) out.push({ label: `${p}-${name}-${s}`, color: shades[s] });
  }
  return (tailwindItems = out);
}
export const CLASS_CONTEXT = /(?:class(?:Name)?\s*=\s*(?:["'`]|\{\s*["'`])|@apply\s|(?:clsx|cn|classNames|tw|cva)\([^)]*["'`])([^"'`]*)$/;

