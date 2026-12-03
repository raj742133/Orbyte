// Diagram requests go to the Excalidraw drawing board: the agent writes a `.excalidraw` file in the workspace and Orbyte opens it on the board.
// This is plain context for the agent (a hint, not a permission): it only asks for a file inside the folder the user already opened.
export const DIAGRAM_REQUEST = /\b(diagram|flow ?chart|whiteboard|mind ?map|wire ?frame|sketch|architecture (?:drawing|chart|map)|sequence chart|er diagram|excalidraw)\b/i;

export const DIAGRAM_NAME = 'Excalidraw diagrams';

const HINT = [
  'The user asked for a diagram. Orbyte has an Excalidraw drawing board built in: draw it as an Excalidraw file, not as Mermaid, ASCII art or an image.',
  'Write one file with the extension .excalidraw inside the project folder (for example docs/<topic>.excalidraw). Orbyte opens it on the board, where the user can edit it with every Excalidraw tool.',
  'File format: JSON {"type":"excalidraw","version":2,"source":"orbyte","elements":[...],"appState":{"viewBackgroundColor":"#ffffff"},"files":{}}.',
  'Each element needs: id, type (rectangle, ellipse, diamond, text, arrow, line), x, y, width, height, angle 0, strokeColor, backgroundColor, fillStyle "solid", strokeWidth 2, strokeStyle "solid", roughness 1, opacity 100, groupIds [], frameId null, roundness null, seed, version 1, versionNonce, isDeleted false, boundElements null, updated 1, link null, locked false.',
  'Text elements also need: text, originalText, fontSize 20, fontFamily 5, textAlign, verticalAlign, containerId null, autoResize true, lineHeight 1.25. To label a shape, add a text element whose containerId is the shape id and list it in the shape boundElements as {"id":"<text id>","type":"text"}.',
  'Arrows need points (relative to x,y, starting [0,0]), startBinding and endBinding ({"elementId","focus":0,"gap":4} or null) and endArrowhead "arrow"; list each bound arrow in boundElements of the shapes it joins. Lay shapes out on a grid with at least 60px between them so arrows stay readable.',
].join('\n');

/** Context lines for a prompt that asks for a diagram; none otherwise. */
export function diagramContext(prompt: string): { lines: string[]; names: string[] } {
  return DIAGRAM_REQUEST.test(prompt) ? { lines: [HINT], names: [DIAGRAM_NAME] } : { lines: [], names: [] };
}
